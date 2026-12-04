//! Draft scenarios (spec section 9): drafts change a separate scenario, never
//! the official figures or any persisted row. Each scenario is also written to
//! `src/tests/fixtures/forecast-drafts.json` for the TS twin; regenerate with
//! `FORECAST_BLESS=1 cargo test --test forecast_drafts -- --include-ignored --test-threads=1`.
use notchy_lib::database::domains::drafts::baseline;
use notchy_lib::database::domains::forecast::*;
use notchy_lib::database::types::IsoDate;
use notchy_lib::database::{run_migrations, FailurePoint, OperationId};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::sync::Mutex;

const FIXTURE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../src/tests/fixtures/forecast-drafts.json");
static BLESSED: Mutex<Vec<(String, Value)>> = Mutex::new(Vec::new());
const SRC: &str = "01JB000000000000000000SRC1";
const BILL: &str = "01JB000000000000000000B111";
const RESERVE: &str = "01JB000000000000000000RES1";

fn date(value: &str) -> IsoDate { IsoDate::parse(value).unwrap() }
fn apply(conn: &mut Connection, kind: &str, payload: Value) {
    let revision = load_forecast_state(conn, &date("2026-10-12")).unwrap().content_revision;
    let input: ForecastMutation = serde_json::from_value(json!({ "expectedRevision": revision, "kind": kind, "payload": payload })).unwrap();
    mutate_forecast(conn, OperationId::generate(), &date("2026-10-12"), input).unwrap();
}
fn tx(conn: &Connection, id: &str, kind: &str, amount: i64, on: &str) {
    conn.execute("INSERT INTO transactions (id,kind,date,amount,account_id,created_at,updated_at) VALUES (?1,?2,?3,?4,'bank','x','x')",
        rusqlite::params![id, kind, on, amount]).unwrap();
}
/// B = 5m in bank; horizon 2026-10-25; a 1m bill due 10-20 and a 1m reserve.
fn db() -> Connection {
    let mut conn = Connection::open_in_memory().unwrap();
    run_migrations(&mut conn, 10, FailurePoint::None).unwrap();
    for (id, kind) in [("bank", "checking"), ("saving", "savings")] {
        conn.execute("INSERT INTO accounts (id,name,type,archived,created_at,updated_at) VALUES (?1,?1,?2,0,'x','x')", [id, kind]).unwrap();
    }
    conn.execute("INSERT INTO category_tags (id,type_id,name,created_at,updated_at) VALUES ('food','bucket_essentials','food','x','x')", []).unwrap();
    apply(&mut conn, "save-settings", json!({ "selectedAccountIds": ["bank"], "buffer": 0 }));
    apply(&mut conn, "save-source", json!({ "id": SRC, "name": "Salary", "amount": 9_000_000, "accountId": "bank",
        "frequency": "monthly", "anchorDate": "2026-10-25", "endDate": null, "enabled": true, "fundsSpending": true }));
    tx(&conn, "pay", "income", 5_000_000, "2026-10-01");
    apply(&mut conn, "save-obligation", json!({ "id": BILL, "name": "Rent", "kind": "expense", "accountId": "bank", "transferAccountId": null,
        "amount": 1_000_000, "dueDate": "2026-10-20", "bucketId": "bucket_essentials", "treatment": "ordinary" }));
    apply(&mut conn, "save-reserve", json!({ "id": RESERVE, "name": "Repairs", "accountId": "bank", "bucketId": null, "amount": 1_000_000 }));
    conn
}
fn links(obligation: Option<&str>, reserve: Option<&str>, allocated: &str, treatment: &str) -> Value {
    json!({ "obligationId": obligation, "reserveId": reserve, "allocatedAmount": allocated, "treatment": treatment })
}
/// Stores an active draft row directly, as the editor's autosave would.
fn draft(conn: &Connection, id: &str, kind: &str, amount: &str, on: &str, links: Option<Value>, edit_of: Option<&str>) {
    let base = edit_of.map(|tx_id| serde_json::to_value(baseline(conn, tx_id).unwrap()).unwrap());
    let mut payload = json!({
        "version": if links.is_some() { 2 } else { 1 }, "surface": "full", "mode": if edit_of.is_some() { "edit" } else { "new" },
        "transactionId": edit_of, "baseTransaction": base, "kind": kind, "amount": amount, "date": on, "accountId": "bank",
        "transferAccountId": "", "refundOfId": "", "tagId": "food", "payee": "", "description": "", "quickText": "",
        "parsingLocale": "en", "currency": "VND"
    });
    if let Some(links) = links { payload["forecastLinks"] = links; }
    conn.execute(
        "INSERT INTO transaction_drafts (id,payload,revision,status,created_at,updated_at,base_transaction) VALUES (?1,?2,1,'active','x','x',?3)",
        rusqlite::params![id, payload.to_string(), base.map(|b| b.to_string())],
    ).unwrap();
}
fn persisted(conn: &Connection) -> Vec<String> {
    let mut out = Vec::new();
    for table in ["transactions", "transaction_drafts", "obligation_settlements", "reserve_allocations", "income_occurrences", "forecast_settings", "bill_earmarks"] {
        let mut stmt = conn.prepare(&format!("SELECT * FROM {table} ORDER BY 1")).unwrap();
        let columns = stmt.column_count();
        let rows = stmt.query_map([], |r| Ok((0..columns).map(|i| format!("{:?}", r.get_ref(i).unwrap())).collect::<Vec<_>>().join("|"))).unwrap();
        out.extend(rows.map(|r| format!("{table}:{}", r.unwrap())));
    }
    out
}
fn scenario(name: &str, conn: &Connection) -> ForecastEvaluation {
    let snapshot = load_forecast_snapshot(conn, &date("2026-10-12")).unwrap();
    let evaluation = evaluate_with_drafts(&snapshot, true).unwrap();
    BLESSED.lock().unwrap().push((name.to_owned(), json!({ "name": name, "snapshot": snapshot, "evaluation": evaluation })));
    evaluation
}
fn delta(evaluation: &ForecastEvaluation) -> i64 {
    evaluation.draft_scenario.as_ref().unwrap().available.unwrap() - evaluation.official.available.unwrap()
}

#[test]
fn simulates_linked_drafts_without_mutating_ledger() {
    let conn = db();
    draft(&conn, "01JB0000000000000000000D01", "expense", "200k", "2026-10-12", None, None);
    draft(&conn, "01JB0000000000000000000D02", "expense", "1m", "2026-10-12", Some(links(Some(BILL), None, "0", "ordinary")), None);
    draft(&conn, "01JB0000000000000000000D03", "expense", "300k", "2026-10-11", Some(links(None, Some(RESERVE), "300k", "ordinary")), None);
    draft(&conn, "01JB0000000000000000000D04", "income", "9m", "2026-10-12", None, None);
    conn.execute("INSERT INTO transaction_drafts (id,payload,revision,status,created_at,updated_at) VALUES ('01JB0000000000000000000D05','{\"version\":7}',1,'active','x','x')", []).unwrap();
    let persisted_before = persisted(&conn);
    let evaluation = scenario("current, bill-linked, reserve-linked and ignored drafts", &conn);
    let again = evaluate_with_drafts(&load_forecast_snapshot(&conn, &date("2026-10-12")).unwrap(), true).unwrap();
    let persisted_after = persisted(&conn);
    assert_eq!(persisted_after, persisted_before);
    assert_eq!(again, evaluation);
    assert_eq!(evaluation.official.available, Some(3_000_000));
    assert_eq!(delta(&evaluation), -200_000);
    let scenario = evaluation.draft_scenario.unwrap();
    assert_eq!(scenario.balances[0].amount, 5_000_000 - 200_000 - 1_000_000 - 300_000);
    assert_eq!(scenario.protected_reserves, 700_000);
    assert_eq!(evaluation.unquantified_draft_ids, vec!["01JB0000000000000000000D05".to_owned()]);
}

#[test]
fn future_drafts_become_temporary_commitments() {
    let conn = db();
    draft(&conn, "01JB0000000000000000000D11", "expense", "400k", "2026-10-15", None, None);
    draft(&conn, "01JB0000000000000000000D12", "expense", "300k", "2026-10-16", Some(links(None, Some(RESERVE), "300k", "ordinary")), None);
    draft(&conn, "01JB0000000000000000000D13", "expense", "50k", "2026-10-25", None, None);
    draft(&conn, "01JB0000000000000000000D14", "expense", "70k", "2026-10-26", None, None);
    let evaluation = scenario("future, reserve-funded, receipt-day and after-horizon drafts", &conn);
    let scenario = evaluation.draft_scenario.as_ref().unwrap();
    assert_eq!(scenario.balances[0].amount, 5_000_000);
    assert_eq!(scenario.protected_reserves, 700_000);
    assert!(scenario.obligations.iter().any(|d| d.id == "transaction:draft:01JB0000000000000000000D13" && d.date == "2026-10-25"));
    assert!(!scenario.obligations.iter().any(|d| d.id == "transaction:draft:01JB0000000000000000000D14"));
    assert_eq!(delta(&evaluation), -400_000 - 50_000);
}

#[test]
fn edit_drafts_apply_deltas_and_never_raise_cash() {
    let conn = db();
    tx(&conn, "lunch", "expense", 500_000, "2026-10-05");
    draft(&conn, "01JB0000000000000000000D21", "expense", "800k", "2026-10-05", None, Some("lunch"));
    assert_eq!(delta(&scenario("edit raises an expense", &conn)), -300_000);
    conn.execute("DELETE FROM transaction_drafts", []).unwrap();
    draft(&conn, "01JB0000000000000000000D22", "expense", "300k", "2026-10-05", None, Some("lunch"));
    assert_eq!(delta(&scenario("edit lowers an expense", &conn)), 0);
    conn.execute("UPDATE transactions SET amount = 450000 WHERE id = 'lunch'", []).unwrap();
    let stale = scenario("edit of a changed original", &conn);
    assert_eq!(stale.unquantified_draft_ids, vec!["01JB0000000000000000000D22".to_owned()]);
}

#[test]
fn competing_drafts_are_unquantified_not_ordered() {
    let conn = db();
    draft(&conn, "01JB0000000000000000000D31", "expense", "600k", "2026-10-12", Some(links(Some(BILL), None, "0", "ordinary")), None);
    draft(&conn, "01JB0000000000000000000D32", "expense", "600k", "2026-10-12", Some(links(Some(BILL), None, "0", "ordinary")), None);
    draft(&conn, "01JB0000000000000000000D33", "expense", "100k", "2026-10-12", Some(links(None, Some(RESERVE), "900k", "ordinary")), None);
    draft(&conn, "01JB0000000000000000000D34", "expense", "100k", "2026-10-12", Some(links(None, Some(RESERVE), "200k", "ordinary")), None);
    let evaluation = scenario("competing drafts", &conn);
    assert_eq!(evaluation.unquantified_draft_ids, vec![
        "01JB0000000000000000000D31".to_owned(), "01JB0000000000000000000D32".to_owned(),
        "01JB0000000000000000000D33".to_owned(), "01JB0000000000000000000D34".to_owned(),
    ]);
    assert_eq!(delta(&evaluation), 0);
}

#[test]
fn official_only_when_drafts_are_not_requested() {
    let conn = db();
    draft(&conn, "01JB0000000000000000000D41", "expense", "200k", "2026-10-12", None, None);
    let evaluation = evaluate_with_drafts(&load_forecast_snapshot(&conn, &date("2026-10-12")).unwrap(), false).unwrap();
    assert!(evaluation.draft_scenario.is_none());
    assert_eq!(evaluate_forecast(&conn, &date("2026-10-12"), true).unwrap().draft_scenario.unwrap().available, Some(2_800_000));
}

#[test]
fn zz_shared_fixture_matches_native() {
    if std::env::var("FORECAST_BLESS").is_ok() { return; }
    let fixture: Value = serde_json::from_str(&std::fs::read_to_string(FIXTURE).unwrap_or_else(|_| "{\"cases\":[]}".into())).unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        let snapshot: ForecastSnapshot = serde_json::from_value(case["snapshot"].clone()).unwrap();
        assert_eq!(serde_json::to_value(evaluate_with_drafts(&snapshot, true).unwrap()).unwrap(), case["evaluation"], "{}", case["name"]);
    }
}

#[test]
#[ignore = "run with FORECAST_BLESS=1 ... -- --include-ignored --test-threads=1"]
fn zzz_bless_shared_fixture() {
    if std::env::var("FORECAST_BLESS").is_err() { return; }
    let mut cases = BLESSED.lock().unwrap().clone();
    cases.sort_by(|a, b| a.0.cmp(&b.0));
    let fixture = json!({ "version": 1, "cases": cases.into_iter().map(|(_, case)| case).collect::<Vec<_>>() });
    std::fs::write(FIXTURE, serde_json::to_string_pretty(&fixture).unwrap() + "\n").unwrap();
}
