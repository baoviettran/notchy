//! Available cash A = B − C − R − E from one consistent snapshot. Each scenario
//! is also written to `src/tests/fixtures/forecast-calculation.json` (snapshot →
//! result) so the TS twin is checked against the same numbers; run with
//! `FORECAST_BLESS=1` to regenerate after an intended change.
use notchy_lib::database::domains::forecast::*;
use notchy_lib::database::types::IsoDate;
use notchy_lib::database::{run_migrations, ErrorCode, FailurePoint, OperationId};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::sync::Mutex;

const FIXTURE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../src/tests/fixtures/forecast-calculation.json");
static BLESSED: Mutex<Vec<(String, Value)>> = Mutex::new(Vec::new());

const SRC: &str = "01JB000000000000000000SRC1";
const BILL: &str = "01JB000000000000000000B111";
const BILL2: &str = "01JB000000000000000000B222";
const RESERVE: &str = "01JB000000000000000000RES1";

fn date(value: &str) -> IsoDate { IsoDate::parse(value).unwrap() }
fn db() -> Connection {
    let mut conn = Connection::open_in_memory().unwrap();
    run_migrations(&mut conn, 10, FailurePoint::None).unwrap();
    for (id, kind) in [("bank", "checking"), ("cash", "cash"), ("saving", "savings")] {
        conn.execute("INSERT INTO accounts (id,name,type,archived,created_at,updated_at) VALUES (?1,?1,?2,0,'x','x')", [id, kind]).unwrap();
    }
    conn
}
fn tx(conn: &Connection, id: &str, kind: &str, account: &str, amount: i64, on: &str) {
    conn.execute(
        "INSERT INTO transactions (id,kind,date,amount,account_id,created_at,updated_at) VALUES (?1,?2,?3,?4,?5,'x','x')",
        rusqlite::params![id, kind, on, amount, account],
    ).unwrap();
}
fn transfer(conn: &Connection, id: &str, from: &str, to: &str, amount: i64, on: &str) {
    conn.execute(
        "INSERT INTO transactions (id,kind,date,amount,account_id,transfer_account_id,transfer_pair_id,created_at,updated_at) VALUES (?1,'transfer',?2,?3,?4,?5,?1,'x','x')",
        rusqlite::params![id, on, amount, from, to],
    ).unwrap();
}
fn apply(conn: &mut Connection, kind: &str, payload: Value) {
    let revision = load_forecast_state(conn, &date("2026-10-12")).unwrap().content_revision;
    let input: ForecastMutation = serde_json::from_value(json!({ "expectedRevision": revision, "kind": kind, "payload": payload })).unwrap();
    mutate_forecast(conn, OperationId::generate(), &date("2026-10-12"), input).unwrap();
}
/// Selected bank+cash, monthly salary anchored on the 25th (horizon 10-25 from 10-12).
fn ready(buffer: i64) -> Connection {
    let mut conn = db();
    apply(&mut conn, "save-settings", json!({ "selectedAccountIds": ["bank", "cash"], "buffer": buffer }));
    apply(&mut conn, "save-source", json!({ "id": SRC, "name": "Salary", "amount": 9_000_000, "accountId": "bank",
        "frequency": "monthly", "anchorDate": "2026-10-25", "endDate": null, "enabled": true, "fundsSpending": true }));
    conn
}
fn bill(conn: &mut Connection, id: &str, amount: i64, due: &str) {
    apply(conn, "save-obligation", json!({ "id": id, "name": "Rent", "kind": "expense", "accountId": "bank", "transferAccountId": null,
        "amount": amount, "dueDate": due, "bucketId": "bucket_essentials", "treatment": "ordinary" }));
}
fn evaluate(name: &str, conn: &Connection, as_of: &str) -> ForecastResult {
    let snapshot = load_forecast_snapshot(conn, &date(as_of)).unwrap();
    let result = evaluate_snapshot(&snapshot).unwrap();
    BLESSED.lock().unwrap().push((name.to_owned(), json!({ "name": name, "snapshot": snapshot, "result": result })));
    result
}
fn deduction(result: &ForecastResult, id: &str) -> Option<i64> {
    result.obligations.iter().find(|d| d.id == id).map(|d| d.amount)
}

#[test]
fn calculates_available_cash_without_counting_protection_twice() {
    let mut conn = ready(1_000_000);
    tx(&conn, "pay", "income", "bank", 8_000_000, "2026-10-01");
    tx(&conn, "nest", "income", "saving", 5_000_000, "2026-10-01");
    bill(&mut conn, BILL, 3_000_000, "2026-10-20");
    apply(&mut conn, "save-reserve", json!({ "id": RESERVE, "name": "Repairs", "accountId": "bank", "bucketId": null, "amount": 2_000_000 }));
    let result = evaluate("B=8m C=3m R=2m E=1m", &conn, "2026-10-12");
    assert_eq!(result.balances.iter().map(|b| b.amount).sum::<i64>(), 8_000_000);
    assert_eq!(result.protected_reserves, 2_000_000);
    assert_eq!(result.available, Some(2_000_000));
}

#[test]
fn preserves_negative_balances_as_a_shortfall() {
    let conn = ready(0);
    tx(&conn, "spend", "expense", "bank", 700_000, "2026-10-05");
    let result = evaluate("negative balance shortfall", &conn, "2026-10-12");
    assert_eq!(result.available, Some(-700_000));
}

#[test]
fn reserves_due_on_horizon_bills_but_never_adds_future_income() {
    let mut conn = ready(0);
    tx(&conn, "pay", "income", "bank", 5_000_000, "2026-10-01");
    tx(&conn, "later-pay", "income", "bank", 9_000_000, "2026-10-20");
    bill(&mut conn, BILL, 400_000, "2026-10-25");
    bill(&mut conn, BILL2, 600_000, "2026-10-26");
    let result = evaluate("horizon-day bill and future income", &conn, "2026-10-12");
    assert_eq!(deduction(&result, &format!("bill:{BILL}")), Some(400_000));
    assert_eq!(deduction(&result, &format!("bill:{BILL2}")), None);
    assert_eq!(result.available, Some(4_600_000));
}

#[test]
fn deducts_standalone_future_expenses_once_across_the_date_transition() {
    let conn = ready(0);
    tx(&conn, "pay", "income", "bank", 5_000_000, "2026-10-01");
    tx(&conn, "laptop", "expense", "bank", 3_000_000, "2026-10-13");
    let before = evaluate("standalone future expense", &conn, "2026-10-12");
    assert_eq!(deduction(&before, "transaction:laptop"), Some(3_000_000));
    assert_eq!(before.available, Some(2_000_000));
    let after = evaluate("standalone expense after its date", &conn, "2026-10-13");
    assert_eq!(deduction(&after, "transaction:laptop"), None);
    assert_eq!(after.available, before.available);
}

#[test]
fn reserves_linked_bill_payments_once() {
    let mut conn = ready(0);
    tx(&conn, "pay", "income", "bank", 5_000_000, "2026-10-01");
    bill(&mut conn, BILL, 1_000_000, "2026-10-20");
    for (id, on) in [("part1", "2026-10-14"), ("part2", "2026-10-16")] {
        tx(&conn, id, "expense", "bank", 300_000, on);
        apply(&mut conn, "settle-obligation", json!({ "obligationId": BILL, "transactionId": id, "transaction": null, "amount": 300_000 }));
    }
    bill(&mut conn, BILL2, 2_000_000, "2026-11-05");
    tx(&conn, "early", "expense", "bank", 500_000, "2026-10-18");
    apply(&mut conn, "settle-obligation", json!({ "obligationId": BILL2, "transactionId": "early", "transaction": null, "amount": 500_000 }));
    let result = evaluate("linked bill payments reserve once", &conn, "2026-10-12");
    assert_eq!(deduction(&result, &format!("bill:{BILL}")), Some(1_000_000));
    assert_eq!(deduction(&result, &format!("bill:{BILL2}")), Some(500_000));
    assert_eq!(deduction(&result, "transaction:part1"), None);
    assert_eq!(deduction(&result, "transaction:early"), None);
    assert_eq!(result.available, Some(3_500_000));
    let later = evaluate("linked bill payments after one posts", &conn, "2026-10-14");
    assert_eq!(later.available, result.available);
}

#[test]
fn deducts_the_surplus_of_a_payment_larger_than_its_bill_share() {
    let mut conn = ready(0);
    tx(&conn, "pay", "income", "bank", 5_000_000, "2026-10-01");
    bill(&mut conn, BILL, 300_000, "2026-10-20");
    tx(&conn, "rent-and-fee", "expense", "bank", 1_000_000, "2026-10-15");
    apply(&mut conn, "settle-obligation", json!({ "obligationId": BILL, "transactionId": "rent-and-fee", "transaction": null, "amount": 300_000 }));
    bill(&mut conn, BILL2, 2_000_000, "2026-11-05");
    tx(&conn, "early-plus", "expense", "bank", 800_000, "2026-10-18");
    apply(&mut conn, "settle-obligation", json!({ "obligationId": BILL2, "transactionId": "early-plus", "transaction": null, "amount": 500_000 }));
    let result = evaluate("bill payments larger than their share", &conn, "2026-10-12");
    assert_eq!(deduction(&result, &format!("bill:{BILL}")), Some(300_000));
    assert_eq!(deduction(&result, "transaction:rent-and-fee"), Some(700_000));
    assert_eq!(deduction(&result, &format!("bill:{BILL2}")), Some(500_000));
    assert_eq!(deduction(&result, "transaction:early-plus"), Some(300_000));
    assert_eq!(result.available, Some(3_200_000));
}

#[test]
fn only_transfers_leaving_selected_cash_are_outflows() {
    let conn = ready(0);
    tx(&conn, "pay", "income", "bank", 5_000_000, "2026-10-01");
    tx(&conn, "nest", "income", "saving", 1_000_000, "2026-10-01");
    transfer(&conn, "to-saving", "bank", "saving", 400_000, "2026-10-15");
    transfer(&conn, "to-cash", "bank", "cash", 300_000, "2026-10-15");
    transfer(&conn, "from-saving", "saving", "bank", 200_000, "2026-10-15");
    let result = evaluate("future transfers", &conn, "2026-10-12");
    assert_eq!(deduction(&result, "transaction:to-saving"), Some(400_000));
    assert_eq!(deduction(&result, "transaction:to-cash"), None);
    assert_eq!(deduction(&result, "transaction:from-saving"), None);
    assert_eq!(result.available, Some(4_600_000));
}

#[test]
fn deducts_unposted_schedule_occurrences_through_the_horizon() {
    let conn = ready(0);
    tx(&conn, "pay", "income", "bank", 5_000_000, "2026-10-01");
    conn.execute("INSERT INTO schedules (id,name,kind,amount,account_id,frequency,start_date,next_due_date,created_at,updated_at) VALUES ('gym','Gym','expense',100000,'bank','weekly','2026-10-01','2026-10-15','x','x')", []).unwrap();
    let result = evaluate("weekly schedule occurrences", &conn, "2026-10-12");
    assert_eq!(deduction(&result, "schedule:gym:2026-10-15"), Some(100_000));
    assert_eq!(deduction(&result, "schedule:gym:2026-10-22"), Some(100_000));
    assert_eq!(deduction(&result, "schedule:gym:2026-10-29"), None);
    assert_eq!(result.available, Some(4_800_000));
}

#[test]
fn a_future_reserve_allocation_is_not_protected_twice() {
    let mut conn = ready(0);
    tx(&conn, "pay", "income", "bank", 5_000_000, "2026-10-01");
    apply(&mut conn, "save-reserve", json!({ "id": RESERVE, "name": "Repairs", "accountId": "bank", "bucketId": null, "amount": 1_000_000 }));
    tx(&conn, "plumber", "expense", "bank", 400_000, "2026-10-14");
    apply(&mut conn, "allocate-reserve", json!({ "transactionId": "plumber", "reserveId": RESERVE, "amount": 400_000 }));
    let result = evaluate("future reserve allocation", &conn, "2026-10-12");
    assert_eq!(result.protected_reserves, 600_000);
    assert_eq!(result.available, Some(4_000_000));
    assert_eq!(evaluate("future reserve allocation posted", &conn, "2026-10-14").available, result.available);
}

#[test]
fn paused_contexts_show_inputs_without_available() {
    let mut conn = db();
    apply(&mut conn, "save-settings", json!({ "selectedAccountIds": ["bank"], "buffer": 0 }));
    tx(&conn, "pay", "income", "bank", 1_000_000, "2026-10-01");
    bill(&mut conn, BILL, 200_000, "2026-10-01");
    let no_source = evaluate("no source", &conn, "2026-10-12");
    assert_eq!((no_source.context.reason, no_source.available, no_source.timeline.is_none()), (ForecastReason::NoSource, None, true));
    assert_eq!(deduction(&no_source, &format!("bill:{BILL}")), Some(200_000));
    apply(&mut conn, "save-source", json!({ "id": SRC, "name": "Salary", "amount": 1, "accountId": "bank",
        "frequency": "monthly", "anchorDate": "2026-10-10", "endDate": null, "enabled": true, "fundsSpending": true }));
    let due = evaluate("receipt due", &conn, "2026-10-12");
    assert_eq!((due.context.reason, due.available), (ForecastReason::ReceiptDue, None));
    assert_eq!(due.balances[0].amount, 1_000_000);
}

#[test]
fn unbacked_reserves_are_a_conflict() {
    let mut conn = ready(0);
    apply(&mut conn, "save-reserve", json!({ "id": RESERVE, "name": "Repairs", "accountId": "cash", "bucketId": null, "amount": 1 }));
    conn.execute("UPDATE accounts SET archived = 1 WHERE id = 'cash'", []).unwrap();
    let result = evaluate("unbacked reserve conflict", &conn, "2026-10-12");
    assert_eq!((result.context.reason, result.available), (ForecastReason::Conflict, None));
}

#[test]
fn interval_spend_plus_available_is_the_reference() {
    let mut conn = ready(0);
    apply(&mut conn, "save-source", json!({ "id": SRC, "name": "Salary", "amount": 9_000_000, "accountId": "bank",
        "frequency": "monthly", "anchorDate": "2026-09-25", "endDate": null, "enabled": true, "fundsSpending": true }));
    tx(&conn, "old", "expense", "bank", 50_000, "2026-09-20");
    tx(&conn, "sal", "income", "bank", 9_000_000, "2026-09-27");
    let occurrence = load_forecast_state(&conn, &date("2026-10-12")).unwrap().occurrences[0].id.clone();
    apply(&mut conn, "resolve-income", json!({ "occurrenceId": occurrence, "action": "received-link", "actualTransaction": null, "transactionId": "sal", "expectedDate": null }));
    tx(&conn, "food", "expense", "bank", 200_000, "2026-09-28");
    tx(&conn, "shoes", "expense", "bank", 300_000, "2026-10-02");
    conn.execute("INSERT INTO transactions (id,kind,date,amount,account_id,refund_of_id,created_at,updated_at) VALUES ('back','refund','2026-10-05',100000,'bank','shoes','x','x')", []).unwrap();
    conn.execute("INSERT INTO transactions (id,kind,date,amount,account_id,refund_of_id,created_at,updated_at) VALUES ('oldback','refund','2026-10-06',50000,'bank','old','x','x')", []).unwrap();
    transfer(&conn, "move", "bank", "saving", 1, "2026-10-03");
    let result = evaluate("interval identity with refunds", &conn, "2026-10-12");
    let timeline = result.timeline.clone().unwrap();
    assert_eq!(timeline.interval_start, "2026-09-27");
    assert_eq!(timeline.daily_cumulative.len(), 16);
    assert_eq!(timeline.daily_cumulative[1], DailyCumulative { date: "2026-09-28".into(), cumulative: 200_000 });
    assert_eq!(timeline.daily_cumulative[8].cumulative, 400_000);
    assert_eq!(timeline.interval_spend_to_date, 400_000);
    assert_eq!(timeline.reference, timeline.interval_spend_to_date + result.available.unwrap());
    assert_eq!((timeline.predicted_additional, timeline.projected_endpoint), (None, None));
}

#[test]
fn provisional_interval_falls_back_to_the_earlier_of_first_expense_and_thirty_days() {
    let conn = ready(0);
    let empty = evaluate("provisional interval without expenses", &conn, "2026-10-12");
    assert_eq!(empty.timeline.unwrap().interval_start, "2026-09-12");
    tx(&conn, "first", "expense", "bank", 10, "2026-08-01");
    let early = evaluate("provisional interval from first expense", &conn, "2026-10-12");
    assert_eq!(early.timeline.unwrap().interval_start, "2026-08-01");
}

#[test]
fn rejects_aggregate_overflow_beyond_safe_integers() {
    let conn = ready(0);
    for i in 0..10 {
        tx(&conn, &format!("big{i}"), "income", "bank", 999_999_999_999, "2026-10-01");
    }
    let mut snapshot = load_forecast_snapshot(&conn, &date("2026-10-12")).unwrap();
    snapshot.balances[0].amount = 9_007_199_254_740_991;
    snapshot.state.settings.buffer = -1;
    assert_eq!(calculate_available(&snapshot).unwrap_err().code, ErrorCode::AmountOutOfRange);
}

#[test]
fn zz_shared_fixture_matches_native() {
    // Runs after the scenarios above in the default alphabetical order within one thread pool;
    // re-evaluates every committed snapshot so the TS twin and native agree.
    if std::env::var("FORECAST_BLESS").is_ok() { return; }
    let fixture: Value = serde_json::from_str(&std::fs::read_to_string(FIXTURE).unwrap_or_else(|_| "{\"cases\":[]}".into())).unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        let snapshot: ForecastSnapshot = serde_json::from_value(case["snapshot"].clone()).unwrap();
        let result = serde_json::to_value(evaluate_snapshot(&snapshot).unwrap()).unwrap();
        assert_eq!(result, case["result"], "{}", case["name"]);
    }
}

#[test]
#[ignore = "run with FORECAST_BLESS=1 cargo test --test forecast_calculation -- --include-ignored --test-threads=1"]
fn zzz_bless_shared_fixture() {
    if std::env::var("FORECAST_BLESS").is_err() { return; }
    let mut cases = BLESSED.lock().unwrap().clone();
    cases.sort_by(|a, b| a.0.cmp(&b.0));
    let fixture = json!({ "version": 1, "cases": cases.into_iter().map(|(_, case)| case).collect::<Vec<_>>() });
    std::fs::write(FIXTURE, serde_json::to_string_pretty(&fixture).unwrap() + "\n").unwrap();
}

// ---------------------------------------------------------------------------
// Task 8: weekly-median prediction
// ---------------------------------------------------------------------------

/// Mondays before the current week of 2026-10-12 (itself a Monday): week 1 is the newest.
fn monday(weeks_back: i64) -> String {
    use notchy_lib::database::domains::civil_date::{days_to_iso, iso_to_days};
    days_to_iso(iso_to_days(&date("2026-10-12")) - weeks_back * 7)
}
/// `weeks[i]` lists (tag, amount) for week `weeks.len() - i` back, oldest first;
/// the newest `covered` weeks are confirmed complete. Pay keeps B at `balance`.
fn history_db(horizon: &str, balance: i64, weeks: &[Vec<(&str, i64)>], covered: i64) -> Connection {
    let mut conn = db();
    for (tag, bucket) in [("food", "bucket_essentials"), ("fun", "bucket_learning"), ("save", "bucket_saving")] {
        conn.execute("INSERT INTO category_tags (id,type_id,name,created_at,updated_at) VALUES (?1,?2,?1,'x','x')", [tag, bucket]).unwrap();
    }
    apply(&mut conn, "save-settings", json!({ "selectedAccountIds": ["bank", "cash"], "buffer": 0 }));
    apply(&mut conn, "save-source", json!({ "id": SRC, "name": "Salary", "amount": 9_000_000, "accountId": "bank",
        "frequency": "monthly", "anchorDate": horizon, "endDate": null, "enabled": true, "fundsSpending": true }));
    let mut spent = 0;
    for (index, week) in weeks.iter().enumerate() {
        let on = monday(weeks.len() as i64 - index as i64);
        for (n, (tag, amount)) in week.iter().enumerate() {
            conn.execute(
                "INSERT INTO transactions (id,kind,date,amount,account_id,tag_id,created_at,updated_at) VALUES (?1,'expense',?2,?3,'bank',?4,'x','x')",
                rusqlite::params![format!("w{index}-{n}"), on, amount, tag],
            ).unwrap();
            spent += amount;
        }
    }
    tx(&conn, "pay", "income", "bank", balance + spent, "2026-07-01");
    if covered > 0 {
        apply(&mut conn, "save-coverage", json!({ "ranges": [{ "from": monday(covered), "through": "2026-10-11", "complete": true }] }));
    }
    conn
}
fn flat(weeks: usize, tag: &'static str, amount: i64) -> Vec<Vec<(&'static str, i64)>> {
    (0..weeks).map(|_| vec![(tag, amount)]).collect()
}

#[test]
fn predicts_ten_days_from_weekly_median() {
    let conn = history_db("2026-10-22", 2_000_000, &flat(12, "food", 700_000), 12);
    let result = evaluate("median 700k D=10", &conn, "2026-10-12");
    assert_eq!(result.context.reason, ForecastReason::Ready);
    assert_eq!((result.sample_weeks, result.median_weekly_twice.as_deref()), (12, Some("1400000")));
    assert_eq!(result.available, Some(2_000_000));
    assert_eq!(result.baseline_interval, Some(1_000_000));
    assert_eq!(result.predicted_remainder, Some(1_000_000));
    let timeline = result.timeline.unwrap();
    assert_eq!(timeline.predicted_additional, Some(1_000_000));
    assert_eq!(timeline.projected_endpoint, Some(timeline.interval_spend_to_date + 1_000_000));
}

#[test]
fn seven_covered_weeks_are_history_incomplete_but_keep_available() {
    let conn = history_db("2026-10-22", 2_000_000, &flat(12, "food", 700_000), 7);
    let result = evaluate("seven covered weeks", &conn, "2026-10-12");
    assert_eq!((result.context.reason, result.available, result.predicted_remainder), (ForecastReason::HistoryIncomplete, Some(2_000_000), None));
    assert_eq!(result.sample_weeks, 7);
    assert!(result.timeline.unwrap().predicted_additional.is_none());
}

#[test]
fn eight_covered_zero_weeks_predict_a_true_zero() {
    let conn = history_db("2026-10-22", 2_000_000, &[], 8);
    let result = evaluate("eight zero weeks", &conn, "2026-10-12");
    assert_eq!((result.sample_weeks, result.predicted_additional, result.predicted_remainder), (8, Some(0), Some(2_000_000)));
    assert!(result.notices.is_empty());
}

#[test]
fn only_the_last_twelve_calendar_weeks_count() {
    let mut weeks = flat(14, "food", 700_000);
    weeks[0] = vec![("food", 9_000_000)];
    weeks[1] = vec![("food", 9_000_000)];
    let conn = history_db("2026-10-22", 2_000_000, &weeks, 14);
    let result = evaluate("window ignores older weeks", &conn, "2026-10-12");
    assert_eq!((result.sample_weeks, result.median_weekly_twice.as_deref()), (12, Some("1400000")));
}

#[test]
fn reserve_and_ordinary_bill_offsets_match_the_spec_example() {
    let mut conn = history_db("2026-10-19", 2_000_000, &flat(12, "food", 700_000), 12);
    apply(&mut conn, "save-reserve", json!({ "id": RESERVE, "name": "Groceries", "accountId": "bank", "bucketId": "bucket_essentials", "amount": 400_000 }));
    let reserved = evaluate("D=7 reserve offset", &conn, "2026-10-12");
    assert_eq!((reserved.available, reserved.predicted_remainder), (Some(1_600_000), Some(1_300_000)));

    let mut conn = history_db("2026-10-19", 2_000_000, &flat(12, "food", 700_000), 12);
    apply(&mut conn, "save-obligation", json!({ "id": BILL, "name": "Market", "kind": "expense", "accountId": "bank", "transferAccountId": null,
        "amount": 400_000, "dueDate": "2026-10-15", "bucketId": "bucket_essentials", "treatment": "ordinary" }));
    let billed = evaluate("D=7 ordinary bill offset", &conn, "2026-10-12");
    assert_eq!((billed.available, billed.predicted_remainder), (Some(1_600_000), Some(1_300_000)));

    let mut conn = history_db("2026-10-19", 2_000_000, &flat(12, "food", 700_000), 12);
    apply(&mut conn, "save-obligation", json!({ "id": BILL, "name": "Market", "kind": "expense", "accountId": "bank", "transferAccountId": null,
        "amount": 400_000, "dueDate": "2026-10-19", "bucketId": "bucket_essentials", "treatment": "ordinary" }));
    let receipt_day = evaluate("D=7 receipt-day bill is additional", &conn, "2026-10-12");
    assert_eq!((receipt_day.available, receipt_day.predicted_remainder), (Some(1_600_000), Some(900_000)));
}

#[test]
fn rotating_buckets_use_the_aggregate_median() {
    let tags = ["food", "fun", "save"];
    let weeks: Vec<Vec<(&str, i64)>> = (0..12).map(|i| vec![(tags[i % 3], 700_000)]).collect();
    let result = evaluate("rotating buckets", &history_db("2026-10-22", 2_000_000, &weeks, 12), "2026-10-12");
    assert_eq!(result.baseline_interval, Some(1_000_000));
    assert_eq!(result.bucket_breakdown.len(), 3);
    assert_eq!(result.bucket_breakdown.iter().map(|b| b.additional).sum::<i64>(), 1_000_000);
    assert!(result.bucket_breakdown.iter().all(|b| b.additional > 0));
}

#[test]
fn rounds_once_after_summing_exact_numerators() {
    // Totals 100 (x4) and 101 (x4): M2 = 201, so V = ceil(2010 / 14) = 144.
    let weeks: Vec<Vec<(&str, i64)>> = (0..8).map(|i| if i < 4 { vec![("food", 67), ("fun", 33)] } else { vec![("food", 34), ("fun", 33), ("save", 34)] }).collect();
    let result = evaluate("half-unit median and fractional weights", &history_db("2026-10-22", 1_000, &weeks, 8), "2026-10-12");
    assert_eq!((result.median_weekly_twice.as_deref(), result.baseline_interval, result.predicted_additional), (Some("201"), Some(144), Some(144)));
    assert_eq!(result.bucket_breakdown.iter().map(|b| b.additional).sum::<i64>(), 144);
    assert_eq!(result.predicted_remainder, Some(1_000 - 144));
}

#[test]
fn sparse_spending_with_a_zero_median_gets_a_notice() {
    let weeks: Vec<Vec<(&str, i64)>> = (0..8).map(|i| if i % 3 == 0 { vec![("food", 500_000)] } else { vec![] }).collect();
    let result = evaluate("sparse zero median", &history_db("2026-10-22", 2_000_000, &weeks, 8), "2026-10-12");
    assert_eq!((result.predicted_additional, result.median_weekly_twice.as_deref()), (Some(0), Some("0")));
    assert_eq!(result.notices, vec!["zero-median-with-spending".to_owned()]);
}

#[test]
fn excluded_spending_and_linked_refunds_shape_weekly_totals() {
    let mut conn = history_db("2026-10-22", 2_000_000, &flat(12, "food", 700_000), 12);
    tx(&conn, "tv", "expense", "bank", 5_000_000, &monday(1));
    tx(&conn, "tv-cash", "income", "bank", 5_000_000, &monday(1));
    apply(&mut conn, "set-exceptional", json!({ "transactionId": "tv", "exceptional": true }));
    transfer(&conn, "to-saving", "bank", "saving", 3_000_000, &monday(2));
    tx(&conn, "to-saving-back", "income", "bank", 3_000_000, &monday(2));
    for week in 1..=6 {
        conn.execute("INSERT INTO transactions (id,kind,date,amount,account_id,refund_of_id,created_at,updated_at) VALUES (?1,'refund','2026-10-12',900000,'bank',?2,'x','x')",
            rusqlite::params![format!("r{week}"), format!("w{}-0", 12 - week)]).unwrap();
    }
    let result = evaluate("exclusions and refunds", &conn, "2026-10-12");
    // Six weeks refunded to zero (floored, excess refund is cash only), six at 700k: M2 = 0 + 700k.
    assert_eq!(result.median_weekly_twice.as_deref(), Some("700000"));
    assert_eq!(result.baseline_interval, Some(500_000));
}
