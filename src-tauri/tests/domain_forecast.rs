use notchy_lib::database::domains::forecast::*;
use notchy_lib::database::domains::get_balance;
use notchy_lib::database::types::IsoDate;
use notchy_lib::database::{
    run_migrations, validate_manifest, ErrorCode, FailurePoint, OperationId, LATEST_SCHEMA_VERSION,
};
use rusqlite::Connection;
use serde_json::json;

const FORECAST_TABLES: &[&str] = &[
    "bill_earmarks", "forecast_accounts", "forecast_coverage", "forecast_exceptional_transactions",
    "forecast_obligations", "forecast_reserves", "forecast_settings", "income_occurrences",
    "income_sources", "obligation_settlements", "reserve_allocations", "schedule_occurrence_links",
];

fn at(version: i64) -> Connection {
    let mut conn = Connection::open_in_memory().unwrap();
    run_migrations(&mut conn, version, FailurePoint::None).unwrap();
    conn
}
fn temp_path(tag: &str) -> std::path::PathBuf {
    std::env::temp_dir().join(format!("notchy-forecast-{tag}-{}.sqlite", OperationId::generate().as_str()))
}
fn op() -> OperationId { OperationId::generate() }
fn today() -> IsoDate { IsoDate::parse("2026-10-12").unwrap() }
fn account(conn: &Connection, id: &str, kind: &str, archived: bool) {
    conn.execute(
        "INSERT INTO accounts (id,name,type,archived,created_at,updated_at) VALUES (?1,?1,?2,?3,'x','x')",
        rusqlite::params![id, kind, archived as i64],
    ).unwrap();
}
fn expense(conn: &Connection, id: &str, account_id: &str, amount: i64, date: &str) {
    conn.execute(
        "INSERT INTO transactions (id,kind,date,amount,account_id,created_at,updated_at) VALUES (?1,'expense',?2,?3,?4,'x','x')",
        rusqlite::params![id, date, amount, account_id],
    ).unwrap();
}
fn income(conn: &Connection, id: &str, account_id: &str, amount: i64, date: &str) {
    conn.execute(
        "INSERT INTO transactions (id,kind,date,amount,account_id,created_at,updated_at) VALUES (?1,'income',?2,?3,?4,'x','x')",
        rusqlite::params![id, date, amount, account_id],
    ).unwrap();
}
fn mutation(expected_revision: i64, kind: &str, payload: serde_json::Value) -> ForecastMutation {
    serde_json::from_value(json!({ "expectedRevision": expected_revision, "kind": kind, "payload": payload })).unwrap()
}
fn coverage(from: &str, through: &str, complete: bool) -> serde_json::Value {
    json!({ "from": from, "through": through, "complete": complete })
}
fn ranges(state: &ForecastState) -> Vec<(String, String, bool)> {
    state.coverage.iter().map(|c| (c.from.clone(), c.through.clone(), c.complete)).collect()
}
type LedgerSnapshot = (Vec<(String, i64)>, Vec<String>, Vec<(String, String, i64)>);
fn ledger_snapshot(conn: &Connection) -> LedgerSnapshot {
    let balances = ["cash", "bank", "saving"].iter()
        .map(|id| (id.to_string(), get_balance(conn, id, "2100-12-31").unwrap()))
        .collect();
    let mut stmt = conn.prepare("SELECT id FROM transactions ORDER BY id").unwrap();
    let ids = stmt.query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
    let mut stmt = conn.prepare("SELECT id,payload,revision FROM transaction_drafts ORDER BY id").unwrap();
    let drafts = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap().map(Result::unwrap).collect();
    (balances, ids, drafts)
}
fn seeded_v9() -> Connection {
    let conn = at(9);
    account(&conn, "cash", "cash", false);
    account(&conn, "bank", "checking", false);
    account(&conn, "saving", "savings", false);
    income(&conn, "t1", "bank", 10_000_000, "2026-10-10");
    expense(&conn, "t2", "cash", 250_000, "2026-10-12");
    expense(&conn, "t3", "bank", 1_200_000, "2026-10-14");
    conn.execute(
        "INSERT INTO transaction_drafts (id,payload,revision,status,created_at,updated_at) VALUES ('d1','{raw draft',3,'active','x','x')",
        [],
    ).unwrap();
    conn
}

#[test]
fn preserves_ledger_and_drafts_during_forecast_migration() {
    let mut conn = seeded_v9();
    let (balances_before, ids_before, drafts_before) = ledger_snapshot(&conn);
    run_migrations(&mut conn, LATEST_SCHEMA_VERSION, FailurePoint::None).unwrap();
    let (balances_after, ids_after, drafts_after) = ledger_snapshot(&conn);
    assert_eq!(balances_after, balances_before);
    assert_eq!(ids_after, ids_before);
    assert_eq!(drafts_after, drafts_before);
    assert_eq!(LATEST_SCHEMA_VERSION, 10);
    validate_manifest(&conn, 10).unwrap();
}

#[test]
fn rolls_back_the_whole_forecast_migration_on_failure() {
    let mut conn = seeded_v9();
    let before = ledger_snapshot(&conn);
    assert!(run_migrations(&mut conn, 10, FailurePoint::AfterStatement { version: 10, index: 3 }).is_err());
    let version: String = conn.query_row("SELECT value FROM app_meta WHERE key='schema_version'", [], |r| r.get(0)).unwrap();
    assert_eq!(version, "9");
    assert_eq!(ledger_snapshot(&conn), before);
    let leaked: i64 = conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE name LIKE 'forecast_%' OR name LIKE 'income_%'", [], |r| r.get(0),
    ).unwrap();
    assert_eq!(leaked, 0);
    validate_manifest(&conn, 9).unwrap();
}

#[test]
fn rejects_a_v10_database_missing_any_forecast_table() {
    for table in FORECAST_TABLES {
        let conn = at(10);
        validate_manifest(&conn, 10).unwrap();
        conn.execute_batch(&format!("PRAGMA foreign_keys=OFF; DROP TABLE {table};")).unwrap();
        assert_eq!(validate_manifest(&conn, 10).unwrap_err().code, ErrorCode::DatabaseInvalid, "{table}");
    }
}

#[test]
fn empty_settings_select_active_cash_and_checking_without_inventing_income() {
    let conn = at(10);
    account(&conn, "cash", "cash", false);
    account(&conn, "bank", "checking", false);
    account(&conn, "saving", "savings", false);
    account(&conn, "old", "checking", true);
    account(&conn, "card", "credit_card", false);
    let state = load_forecast_state(&conn, &today()).unwrap();
    assert_eq!(state.settings.selected_account_ids, vec!["bank".to_string(), "cash".to_string()]);
    assert_eq!(state.settings.buffer, 0);
    assert!(state.sources.is_empty());
    assert!(state.occurrences.is_empty());
    assert!(state.obligations.is_empty());
    assert!(state.reserves.is_empty());
    assert!(state.bill_earmarks.is_empty());
    assert!(state.coverage.is_empty());
    assert!(state.exceptional_transaction_ids.is_empty());
    assert_eq!(state.content_revision, 0);
}

#[test]
fn saves_settings_with_savings_opt_in_and_rejects_ineligible_accounts() {
    let mut conn = at(10);
    account(&conn, "cash", "cash", false);
    account(&conn, "saving", "savings", false);
    account(&conn, "old", "checking", true);
    account(&conn, "card", "credit_card", false);
    let saved = mutate_forecast(&mut conn, op(), &today(), mutation(0, "save-settings", json!({ "selectedAccountIds": ["saving", "cash"], "buffer": 300_000 }))).unwrap();
    let state = load_forecast_state(&conn, &today()).unwrap();
    assert_eq!(state.settings.selected_account_ids, vec!["cash".to_string(), "saving".to_string()]);
    assert_eq!(state.settings.buffer, 300_000);
    assert_eq!(state.settings.revision, 1);
    assert_eq!(saved.content_revision, state.content_revision);
    for ids in [json!(["card"]), json!(["old"]), json!(["missing"]), json!(["cash", "cash"])] {
        let err = mutate_forecast(&mut conn, op(), &today(), mutation(state.content_revision, "save-settings", json!({ "selectedAccountIds": ids, "buffer": 0 }))).unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput, "{ids}");
    }
    for buffer in [-1_i64, 9_007_199_254_740_992] {
        assert!(mutate_forecast(&mut conn, op(), &today(), mutation(state.content_revision, "save-settings", json!({ "selectedAccountIds": [], "buffer": buffer }))).is_err());
    }
    let explicit_empty = mutate_forecast(&mut conn, op(), &today(), mutation(state.content_revision, "save-settings", json!({ "selectedAccountIds": [], "buffer": 0 }))).unwrap();
    assert!(load_forecast_state(&conn, &today()).unwrap().settings.selected_account_ids.is_empty());
    assert!(explicit_empty.content_revision > state.content_revision);
}

#[test]
fn rejects_stale_revisions_and_replays_the_same_operation_once() {
    let mut conn = at(10);
    account(&conn, "cash", "cash", false);
    let id = op();
    let input = mutation(0, "save-settings", json!({ "selectedAccountIds": ["cash"], "buffer": 1 }));
    let first = mutate_forecast(&mut conn, id.clone(), &today(), input.clone()).unwrap();
    let replayed = mutate_forecast(&mut conn, id.clone(), &today(), input).unwrap();
    assert_eq!(replayed, first);
    assert_eq!(load_forecast_state(&conn, &today()).unwrap().settings.revision, 1);
    let changed = mutation(0, "save-settings", json!({ "selectedAccountIds": ["cash"], "buffer": 2 }));
    assert_eq!(mutate_forecast(&mut conn, id, &today(), changed).unwrap_err().code, ErrorCode::OperationIdConflict);
    let stale = mutation(0, "save-settings", json!({ "selectedAccountIds": ["cash"], "buffer": 2 }));
    assert_eq!(mutate_forecast(&mut conn, op(), &today(), stale).unwrap_err().code, ErrorCode::ForecastRevisionConflict);
}

#[test]
fn rejects_unknown_mutation_kinds_and_fields() {
    for value in [
        json!({ "expectedRevision": 0, "kind": "save-everything", "payload": {} }),
        json!({ "expectedRevision": 0, "kind": "save-settings", "payload": { "selectedAccountIds": [], "buffer": 0, "extra": 1 } }),
    ] {
        assert!(serde_json::from_value::<ForecastMutation>(value).is_err());
    }
}

#[test]
fn normalizes_overlapping_coverage_with_incomplete_precedence() {
    let inputs = vec![
        coverage("2026-08-01", "2026-08-31", true),
        coverage("2026-08-20", "2026-09-10", true),
        coverage("2026-08-25", "2026-08-27", false),
        coverage("2026-09-11", "2026-09-15", true),
        coverage("2026-10-01", "2026-10-05", false),
        coverage("2026-10-03", "2026-10-09", false),
    ];
    let expected = vec![
        ("2026-08-01".to_string(), "2026-08-24".to_string(), true),
        ("2026-08-25".to_string(), "2026-08-27".to_string(), false),
        ("2026-08-28".to_string(), "2026-09-15".to_string(), true),
        ("2026-10-01".to_string(), "2026-10-09".to_string(), false),
    ];
    let mut reversed = inputs.clone();
    reversed.reverse();
    for ranges_in in [inputs, reversed] {
        let mut conn = at(10);
        mutate_forecast(&mut conn, op(), &today(), mutation(0, "save-coverage", json!({ "ranges": ranges_in }))).unwrap();
        assert_eq!(ranges(&load_forecast_state(&conn, &today()).unwrap()), expected);
    }
}

#[test]
fn rejects_invalid_coverage_ranges_without_writing() {
    let mut conn = at(10);
    mutate_forecast(&mut conn, op(), &today(), mutation(0, "save-coverage", json!({ "ranges": [coverage("2026-01-01", "2026-01-31", true)] }))).unwrap();
    let before = load_forecast_state(&conn, &today()).unwrap();
    for bad in [coverage("2026-02-10", "2026-02-01", true), coverage("2026-02-30", "2026-03-01", true), coverage("26-1-1", "2026-03-01", true)] {
        let result = mutate_forecast(&mut conn, op(), &today(), mutation(before.content_revision, "save-coverage", json!({ "ranges": [bad] })));
        assert!(result.is_err());
    }
    assert_eq!(ranges(&load_forecast_state(&conn, &today()).unwrap()), ranges(&before));
}

#[test]
fn marks_only_live_expenses_exceptional_and_clears_them() {
    let mut conn = at(10);
    account(&conn, "cash", "cash", false);
    expense(&conn, "e1", "cash", 5_000_000, "2026-10-01");
    income(&conn, "i1", "cash", 1, "2026-10-01");
    let rev = |conn: &Connection| load_forecast_state(conn, &today()).unwrap().content_revision;
    let r = rev(&conn);
    mutate_forecast(&mut conn, op(), &today(), mutation(r, "set-exceptional", json!({ "transactionId": "e1", "exceptional": true }))).unwrap();
    assert_eq!(load_forecast_state(&conn, &today()).unwrap().exceptional_transaction_ids, vec!["e1".to_string()]);
    for id in ["i1", "missing"] {
        let r = rev(&conn);
        let err = mutate_forecast(&mut conn, op(), &today(), mutation(r, "set-exceptional", json!({ "transactionId": id, "exceptional": true }))).unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput, "{id}");
    }
    let r = rev(&conn);
    mutate_forecast(&mut conn, op(), &today(), mutation(r, "set-exceptional", json!({ "transactionId": "e1", "exceptional": false }))).unwrap();
    assert!(load_forecast_state(&conn, &today()).unwrap().exceptional_transaction_ids.is_empty());
}

#[test]
fn forecast_writes_advance_backup_content_and_never_touch_the_ledger() {
    let mut conn = at(10);
    account(&conn, "cash", "cash", false);
    expense(&conn, "e1", "cash", 100, "2026-10-01");
    let backup_revision = |conn: &Connection| conn.query_row("SELECT content_revision FROM automatic_backup_state", [], |r| r.get::<_, i64>(0)).unwrap();
    let ledger = |conn: &Connection| conn.query_row("SELECT COUNT(*), SUM(amount) FROM transactions", [], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))).unwrap();
    let (backup_before, ledger_before) = (backup_revision(&conn), ledger(&conn));
    mutate_forecast(&mut conn, op(), &today(), mutation(0, "save-settings", json!({ "selectedAccountIds": ["cash"], "buffer": 5 }))).unwrap();
    let state = load_forecast_state(&conn, &today()).unwrap();
    mutate_forecast(&mut conn, op(), &today(), mutation(state.content_revision, "save-coverage", json!({ "ranges": [coverage("2026-01-01", "2026-01-07", true)] }))).unwrap();
    assert!(backup_revision(&conn) > backup_before);
    assert_eq!(ledger(&conn), ledger_before);
}

#[test]
fn saved_settings_and_coverage_survive_reopen() {
    let path = temp_path("reopen");
    let expected = {
        let mut conn = Connection::open(&path).unwrap();
        run_migrations(&mut conn, LATEST_SCHEMA_VERSION, FailurePoint::None).unwrap();
        account(&conn, "cash", "cash", false);
        mutate_forecast(&mut conn, op(), &today(), mutation(0, "save-settings", json!({ "selectedAccountIds": ["cash"], "buffer": 200_000 }))).unwrap();
        let rev = load_forecast_state(&conn, &today()).unwrap().content_revision;
        mutate_forecast(&mut conn, op(), &today(), mutation(rev, "save-coverage", json!({ "ranges": [coverage("2026-07-06", "2026-09-27", true)] }))).unwrap();
        serde_json::to_value(load_forecast_state(&conn, &today()).unwrap()).unwrap()
    };
    let conn = Connection::open(&path).unwrap();
    assert_eq!(serde_json::to_value(load_forecast_state(&conn, &today()).unwrap()).unwrap(), expected);
    drop(conn);
    std::fs::remove_file(path).unwrap();
}

#[tokio::test]
async fn forecast_inputs_survive_restore_as_new() {
    use notchy_lib::profiles::{coordinator::ProfileCoordinator, paths::ProfilePaths, types::OperationContext};
    let context = || OperationContext { operation_id: op().as_str().to_owned(), transition_token: None };
    let root = std::env::temp_dir().join(format!("notchy-forecast-restore-{}", op().as_str()));
    let paths = ProfilePaths::new(root.join("config"), root.join("data"));
    let coordinator = ProfileCoordinator::open(paths.clone()).unwrap();
    let original = coordinator.create("Personal", &context()).await.unwrap();
    let source = paths.profile_dir(&original.id).unwrap().join("notchy.db");
    let expected = {
        let mut conn = Connection::open(&source).unwrap();
        account(&conn, "cash", "cash", false);
        mutate_forecast(&mut conn, op(), &today(), mutation(0, "save-settings", json!({ "selectedAccountIds": ["cash"], "buffer": 75_000 }))).unwrap();
        let rev = load_forecast_state(&conn, &today()).unwrap().content_revision;
        mutate_forecast(&mut conn, op(), &today(), mutation(rev, "save-coverage", json!({ "ranges": [coverage("2026-09-07", "2026-11-29", true)] }))).unwrap();
        serde_json::to_value(load_forecast_state(&conn, &today()).unwrap()).unwrap()
    };
    let export = root.join("portable.sqlite");
    coordinator.export_backup(&original.id, &export).await.unwrap();
    let preview = coordinator.inspect_restore(&export).await.unwrap();
    let restored = coordinator.restore(&preview.token, "Recovered", &context()).await.unwrap();
    let restored_db = paths.profile_dir(&restored.id).unwrap().join("notchy.db");
    let conn = Connection::open(&restored_db).unwrap();
    assert_eq!(serde_json::to_value(load_forecast_state(&conn, &today()).unwrap()).unwrap(), expected);
    drop(conn);
    let _ = std::fs::remove_dir_all(root);
}

// ---------------------------------------------------------------------------
// Task 2: income sources, receipts and the horizon
// ---------------------------------------------------------------------------

use notchy_lib::database::domains::forecast::income::{nth_occurrence_date, resolve_horizon};
use notchy_lib::database::types::ScheduleFrequency;

const S10: &str = "01JB0000000000000000000S10";
const S25: &str = "01JB0000000000000000000S25";
const END: &str = "01JB0000000000000000000END";
const INCOME_CASES: &str = include_str!("../../src/tests/fixtures/forecast-income-cases.json");

fn date(value: &str) -> IsoDate { IsoDate::parse(value).unwrap() }
fn ulid() -> String { op().as_str().to_owned() }
fn revision(conn: &Connection) -> i64 { load_forecast_state(conn, &today()).unwrap().content_revision }
fn apply(conn: &mut Connection, today_value: &str, kind: &str, payload: serde_json::Value) -> Result<ForecastMutationResult, notchy_lib::database::DbError> {
    let expected = revision(conn);
    mutate_forecast(conn, op(), &date(today_value), mutation(expected, kind, payload))
}
fn source(id: &str, account_id: &str, anchor: &str) -> serde_json::Value {
    json!({ "id": id, "name": "Salary", "amount": 10_000_000, "accountId": account_id, "frequency": "monthly",
            "anchorDate": anchor, "endDate": null, "enabled": true, "fundsSpending": true })
}
fn pending(conn: &Connection, source_id: &str) -> Vec<IncomeOccurrence> {
    load_forecast_state(conn, &today()).unwrap().occurrences.into_iter()
        .filter(|o| o.source_id == source_id && o.status == IncomeOccurrenceStatus::Expected).collect()
}
fn income_rows(conn: &Connection) -> i64 {
    conn.query_row("SELECT COUNT(*) FROM transactions WHERE kind='income'", [], |r| r.get(0)).unwrap()
}
fn new_income(account_id: &str, amount: i64, on: &str) -> serde_json::Value {
    json!({ "kind": "income", "date": on, "amount": amount, "account_id": account_id, "transfer_account_id": null,
            "refund_of_id": null, "tag_id": null, "payee": "Employer", "description": null })
}
fn resolve(occurrence_id: &str, action: &str) -> serde_json::Value {
    json!({ "occurrenceId": occurrence_id, "action": action, "actualTransaction": null, "transactionId": null, "expectedDate": null })
}
fn income_db() -> Connection {
    let mut conn = at(10);
    account(&conn, "bank", "checking", false);
    account(&conn, "cash", "cash", false);
    account(&conn, "saving", "savings", false);
    apply(&mut conn, "2026-10-12", "save-settings", json!({ "selectedAccountIds": ["bank", "cash"], "buffer": 0 })).unwrap();
    conn
}

#[test]
fn anchors_recurrence_at_the_original_day() {
    let cases: serde_json::Value = serde_json::from_str(INCOME_CASES).unwrap();
    for case in cases["recurrence"].as_array().unwrap() {
        let frequency: ScheduleFrequency = serde_json::from_value(case["frequency"].clone()).unwrap();
        let actual = nth_occurrence_date(&date(case["anchor"].as_str().unwrap()), frequency, case["n"].as_u64().unwrap() as u32).unwrap();
        assert_eq!(actual.as_str(), case["expected"].as_str().unwrap(), "{case}");
    }
}

#[test]
fn resolves_the_shared_horizon_fixture() {
    let cases: serde_json::Value = serde_json::from_str(INCOME_CASES).unwrap();
    for case in cases["horizon"].as_array().unwrap() {
        let sources = case["sources"].as_array().unwrap().iter().map(|s| IncomeSource {
            id: s["id"].as_str().unwrap().into(), name: "S".into(), amount: 1, account_id: s["accountId"].as_str().unwrap().into(),
            frequency: ScheduleFrequency::Monthly, anchor_date: "2026-01-01".into(), end_date: None,
            enabled: s["enabled"].as_bool().unwrap(), funds_spending: s["fundsSpending"].as_bool().unwrap(), schedule_id: None,
        }).collect();
        let occurrences = case["occurrences"].as_array().unwrap().iter().enumerate().map(|(index, o)| IncomeOccurrence {
            id: format!("o{index}"), source_id: o["sourceId"].as_str().unwrap().into(),
            original_date: o["originalDate"].as_str().unwrap().into(), expected_date: o["expectedDate"].as_str().unwrap().into(),
            status: serde_json::from_value(o["status"].clone()).unwrap(),
            received_transaction_id: (o["status"] == "received").then(|| format!("t{index}")),
        }).collect();
        let state = ForecastState {
            settings: ForecastSettings { selected_account_ids: serde_json::from_value(case["selected"].clone()).unwrap(), buffer: 0, revision: 1 },
            sources, occurrences, obligations: vec![], reserves: vec![], bill_earmarks: vec![], coverage: vec![],
            exceptional_transaction_ids: vec![], content_revision: 1,
        };
        let context = serde_json::to_value(resolve_horizon(&state, &date(case["asOf"].as_str().unwrap()))).unwrap();
        let expected = &case["expected"];
        assert_eq!((&context["reason"], &context["horizon"], &context["days"]), (&expected["reason"], &expected["horizon"], &expected["days"]), "{}", case["name"]);
        assert_eq!(context["asOf"], case["asOf"]);
    }
}

#[test]
fn pauses_forecast_until_due_income_is_resolved() {
    let mut conn = income_db();
    apply(&mut conn, "2026-10-12", "save-source", source(S25, "bank", "2026-10-25")).unwrap();
    let result = ForecastEvaluationProbe { context: resolve_horizon(&load_forecast_state(&conn, &today()).unwrap(), &date("2026-10-25")) };
    assert_eq!(result.context.reason, ForecastReason::ReceiptDue);
    assert_eq!(result.context.horizon, None);
    let occurrence = pending(&conn, S25).remove(0);
    let mut confirm = resolve(&occurrence.id, "received-create");
    confirm["actualTransaction"] = new_income("bank", 10_000_000, "2026-10-25");
    let confirmed = apply(&mut conn, "2026-10-25", "resolve-income", confirm).unwrap();
    assert!(confirmed.transaction_id.is_some());
    let context = resolve_horizon(&load_forecast_state(&conn, &today()).unwrap(), &date("2026-10-25"));
    assert_eq!((context.reason, context.horizon.as_deref(), context.days), (ForecastReason::Ready, Some("2026-11-25"), 31));
    assert_eq!(income_rows(&conn), 1);
}
struct ForecastEvaluationProbe { context: ForecastContext }

#[test]
fn confirms_with_the_same_operation_once_after_reopen() {
    let path = temp_path("confirm-once");
    let id = op();
    let (occurrence_id, input) = {
        let mut conn = Connection::open(&path).unwrap();
        run_migrations(&mut conn, LATEST_SCHEMA_VERSION, FailurePoint::None).unwrap();
        account(&conn, "bank", "checking", false);
        apply(&mut conn, "2026-10-12", "save-source", source(S10, "bank", "2026-10-10")).unwrap();
        let occurrence_id = pending(&conn, S10).remove(0).id;
        let mut confirm = resolve(&occurrence_id, "received-create");
        confirm["actualTransaction"] = new_income("bank", 9_500_000, "2026-10-11");
        let input = mutation(revision(&conn), "resolve-income", confirm);
        mutate_forecast(&mut conn, id.clone(), &today(), input.clone()).unwrap();
        (occurrence_id, input)
    };
    let mut conn = Connection::open(&path).unwrap();
    let first = load_forecast_state(&conn, &today()).unwrap();
    let replayed = mutate_forecast(&mut conn, id, &today(), input).unwrap();
    assert_eq!(income_rows(&conn), 1);
    assert_eq!(replayed.content_revision, first.content_revision);
    let received = first.occurrences.iter().find(|o| o.id == occurrence_id).unwrap();
    assert_eq!(received.status, IncomeOccurrenceStatus::Received);
    assert_eq!(pending(&conn, S10).iter().map(|o| o.original_date.as_str()).collect::<Vec<_>>(), vec!["2026-11-10"]);
    drop(conn);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn links_only_live_past_income_in_the_stated_account_once() {
    let mut conn = income_db();
    apply(&mut conn, "2026-10-12", "save-source", source(S10, "bank", "2026-10-10")).unwrap();
    apply(&mut conn, "2026-10-12", "save-source", source(S25, "bank", "2026-09-25")).unwrap();
    income(&conn, "csv", "bank", 10_000_000, "2026-10-10");
    income(&conn, "other-account", "cash", 10_000_000, "2026-10-10");
    income(&conn, "future", "bank", 10_000_000, "2026-10-13");
    income(&conn, "deleted", "bank", 10_000_000, "2026-10-10");
    conn.execute("UPDATE transactions SET deleted_at='x' WHERE id='deleted'", []).unwrap();
    expense(&conn, "spent", "bank", 10_000_000, "2026-10-10");
    let occurrence = pending(&conn, S10).remove(0).id;
    for bad in ["other-account", "future", "deleted", "spent", "missing"] {
        let mut link = resolve(&occurrence, "received-link");
        link["transactionId"] = json!(bad);
        assert_eq!(apply(&mut conn, "2026-10-12", "resolve-income", link).unwrap_err().code, ErrorCode::InvalidInput, "{bad}");
    }
    let mut link = resolve(&occurrence, "received-link");
    link["transactionId"] = json!("csv");
    let linked = apply(&mut conn, "2026-10-12", "resolve-income", link).unwrap();
    assert_eq!(linked.transaction_id.as_deref(), Some("csv"));
    let other = pending(&conn, S25).remove(0).id;
    let mut reuse = resolve(&other, "received-link");
    reuse["transactionId"] = json!("csv");
    assert_eq!(apply(&mut conn, "2026-10-12", "resolve-income", reuse).unwrap_err().code, ErrorCode::InvalidInput);
    let mut future_create = resolve(&other, "received-create");
    future_create["actualTransaction"] = new_income("bank", 1, "2026-10-13");
    assert_eq!(apply(&mut conn, "2026-10-12", "resolve-income", future_create).unwrap_err().code, ErrorCode::InvalidInput);
    let mut wrong_account = resolve(&other, "received-create");
    wrong_account["actualTransaction"] = new_income("cash", 1, "2026-10-12");
    assert_eq!(apply(&mut conn, "2026-10-12", "resolve-income", wrong_account).unwrap_err().code, ErrorCode::InvalidInput);
    let mut twice = resolve(&occurrence, "skip");
    twice["occurrenceId"] = json!(occurrence);
    assert_eq!(apply(&mut conn, "2026-10-12", "resolve-income", twice).unwrap_err().code, ErrorCode::InvalidInput);
    assert_eq!(income_rows(&conn), 4);
}

#[test]
fn reschedule_keeps_identity_and_skip_has_no_ledger_effect() {
    let mut conn = income_db();
    apply(&mut conn, "2026-10-12", "save-source", source(S25, "bank", "2026-10-25")).unwrap();
    let occurrence = pending(&conn, S25).remove(0);
    let mut move_it = resolve(&occurrence.id, "reschedule");
    move_it["expectedDate"] = json!("2026-10-28");
    apply(&mut conn, "2026-10-12", "resolve-income", move_it).unwrap();
    let moved = pending(&conn, S25);
    assert_eq!(moved.len(), 1);
    assert_eq!((moved[0].id.as_str(), moved[0].original_date.as_str(), moved[0].expected_date.as_str()), (occurrence.id.as_str(), "2026-10-25", "2026-10-28"));
    let mut bad_date = resolve(&occurrence.id, "reschedule");
    bad_date["expectedDate"] = json!("2026-02-30");
    assert!(apply(&mut conn, "2026-10-12", "resolve-income", bad_date).is_err());
    apply(&mut conn, "2026-10-12", "resolve-income", resolve(&occurrence.id, "skip")).unwrap();
    assert_eq!(income_rows(&conn), 0);
    assert_eq!(pending(&conn, S25).iter().map(|o| o.original_date.as_str()).collect::<Vec<_>>(), vec!["2026-11-25"]);
}

#[test]
fn ends_a_source_after_its_end_date_and_disable_removes_eligibility() {
    let mut conn = income_db();
    let mut ending = source(END, "bank", "2026-10-25");
    ending["endDate"] = json!("2026-11-01");
    apply(&mut conn, "2026-10-12", "save-source", ending.clone()).unwrap();
    let occurrence = pending(&conn, END).remove(0).id;
    apply(&mut conn, "2026-10-12", "resolve-income", resolve(&occurrence, "skip")).unwrap();
    assert!(pending(&conn, END).is_empty());
    apply(&mut conn, "2026-10-12", "save-source", source(S10, "bank", "2026-11-10")).unwrap();
    assert_eq!(resolve_horizon(&load_forecast_state(&conn, &today()).unwrap(), &date("2026-10-12")).reason, ForecastReason::Ready);
    let mut disabled = source(S10, "bank", "2026-11-10");
    disabled["enabled"] = json!(false);
    apply(&mut conn, "2026-10-12", "save-source", disabled).unwrap();
    assert_eq!(resolve_horizon(&load_forecast_state(&conn, &today()).unwrap(), &date("2026-10-12")).reason, ForecastReason::NoSource);
    for bad in [json!({"amount": 0}), json!({"name": ""}), json!({"accountId": "missing"}), json!({"endDate": "2026-01-01"}), json!({"id": "not-a-ulid"})] {
        let mut input = source(&ulid(), "bank", "2026-11-10");
        for (key, value) in bad.as_object().unwrap() { input[key] = value.clone(); }
        assert!(apply(&mut conn, "2026-10-12", "save-source", input).is_err(), "{bad}");
    }
}

#[test]
fn editing_a_source_rematerializes_only_its_pending_receipt() {
    let mut conn = income_db();
    apply(&mut conn, "2026-10-12", "save-source", source(S10, "bank", "2026-10-10")).unwrap();
    let first = pending(&conn, S10).remove(0).id;
    let mut confirm = resolve(&first, "received-create");
    confirm["actualTransaction"] = new_income("bank", 1, "2026-10-10");
    apply(&mut conn, "2026-10-12", "resolve-income", confirm).unwrap();
    let mut moved = source(S10, "bank", "2026-10-15");
    moved["amount"] = json!(12_000_000);
    apply(&mut conn, "2026-10-12", "save-source", moved).unwrap();
    let state = load_forecast_state(&conn, &today()).unwrap();
    assert_eq!(state.occurrences.iter().filter(|o| o.status == IncomeOccurrenceStatus::Received).count(), 1);
    assert_eq!(pending(&conn, S10).iter().map(|o| o.original_date.as_str()).collect::<Vec<_>>(), vec!["2026-10-15"]);
    assert_eq!(state.sources[0].amount, 12_000_000);
}

#[test]
fn never_keeps_a_receipt_backed_by_a_deleted_or_changed_transaction() {
    for change in [
        "UPDATE transactions SET deleted_at='2026-10-12' WHERE id='csv'",
        "UPDATE transactions SET kind='expense' WHERE id='csv'",
        "UPDATE transactions SET account_id='cash' WHERE id='csv'",
        "DELETE FROM transactions WHERE id='csv'",
    ] {
        let mut conn = income_db();
        conn.execute_batch("PRAGMA foreign_keys=ON").unwrap();
        apply(&mut conn, "2026-10-12", "save-source", source(S10, "bank", "2026-10-10")).unwrap();
        income(&conn, "csv", "bank", 10_000_000, "2026-10-10");
        let occurrence = pending(&conn, S10).remove(0).id;
        let mut link = resolve(&occurrence, "received-link");
        link["transactionId"] = json!("csv");
        apply(&mut conn, "2026-10-12", "resolve-income", link).unwrap();
        conn.execute_batch(change).unwrap();
        let reverted = load_forecast_state(&conn, &today()).unwrap().occurrences.into_iter().find(|o| o.id == occurrence).unwrap();
        assert_eq!((reverted.status, reverted.received_transaction_id), (IncomeOccurrenceStatus::Expected, None), "{change}");
        assert_eq!(resolve_horizon(&load_forecast_state(&conn, &today()).unwrap(), &date("2026-10-12")).reason, ForecastReason::ReceiptDue, "{change}");
    }
    let mut conn = income_db();
    apply(&mut conn, "2026-10-12", "save-source", source(S10, "bank", "2026-10-10")).unwrap();
    income(&conn, "csv", "bank", 10_000_000, "2026-10-10");
    let occurrence = pending(&conn, S10).remove(0).id;
    let mut link = resolve(&occurrence, "received-link");
    link["transactionId"] = json!("csv");
    apply(&mut conn, "2026-10-12", "resolve-income", link).unwrap();
    conn.execute("UPDATE transactions SET amount=1, payee='edited' WHERE id='csv'", []).unwrap();
    let kept = load_forecast_state(&conn, &today()).unwrap().occurrences.into_iter().find(|o| o.id == occurrence).unwrap();
    assert_eq!(kept.status, IncomeOccurrenceStatus::Received);
}

#[test]
fn rolls_back_a_failed_confirmation_entirely() {
    let mut conn = income_db();
    apply(&mut conn, "2026-10-12", "save-source", source(S10, "bank", "2026-10-10")).unwrap();
    let occurrence = pending(&conn, S10).remove(0).id;
    conn.execute_batch("CREATE TRIGGER fail_next BEFORE INSERT ON income_occurrences BEGIN SELECT RAISE(ABORT, 'fail next'); END;").unwrap();
    let mut confirm = resolve(&occurrence, "received-create");
    confirm["actualTransaction"] = new_income("bank", 1, "2026-10-10");
    assert!(apply(&mut conn, "2026-10-12", "resolve-income", confirm).is_err());
    assert_eq!(income_rows(&conn), 0);
    assert_eq!(pending(&conn, S10).len(), 1);
}

// ---------------------------------------------------------------------------
// Task 3: bills, scheduled obligations and settlements
// ---------------------------------------------------------------------------

use notchy_lib::database::domains::forecast::obligations::expand_scheduled_obligations;

const BILL: &str = "01JB0000000000000000000B11";
const BILL2: &str = "01JB0000000000000000000B22";

fn bill(id: &str, amount: i64, due: &str) -> serde_json::Value {
    json!({ "id": id, "name": "Internet", "kind": "expense", "accountId": "bank", "transferAccountId": null,
            "amount": amount, "dueDate": due, "bucketId": "bucket_essentials", "treatment": "ordinary" })
}
fn new_expense(account_id: &str, amount: i64, on: &str) -> serde_json::Value {
    json!({ "kind": "expense", "date": on, "amount": amount, "account_id": account_id, "transfer_account_id": null,
            "refund_of_id": null, "tag_id": null, "payee": "ISP", "description": null })
}
fn settle_new(obligation: &str, amount: i64, transaction: serde_json::Value) -> serde_json::Value {
    json!({ "obligationId": obligation, "transactionId": null, "transaction": transaction, "amount": amount })
}
fn settle_link(obligation: &str, amount: i64, transaction_id: &str) -> serde_json::Value {
    json!({ "obligationId": obligation, "transactionId": transaction_id, "transaction": null, "amount": amount })
}
fn obligation(conn: &Connection, as_of: &str, id: &str) -> ForecastObligation {
    load_forecast_state(conn, &date(as_of)).unwrap().obligations.into_iter().find(|o| o.id == id).unwrap()
}
/// B − C for the selected bank account through `horizon`; Task 7 owns the full A.
fn available(conn: &Connection, as_of: &str, horizon: &str) -> i64 {
    let state = load_forecast_state(conn, &date(as_of)).unwrap();
    let balance = get_balance(conn, "bank", as_of).unwrap();
    let committed: i64 = state.obligations.iter()
        .filter(|o| o.status == ObligationStatus::Open && o.due_date.as_str() <= horizon)
        .map(|o| o.remaining_amount).sum();
    balance - committed
}
fn bill_db() -> Connection {
    let mut conn = income_db();
    income(&conn, "pay", "bank", 2_400_000, "2026-10-10");
    apply(&mut conn, "2026-10-12", "save-obligation", bill(BILL, 400_000, "2026-10-20")).unwrap();
    conn
}

#[test]
fn consumes_cash_and_obligation_once_per_payment() {
    let mut conn = bill_db();
    let available_before_payment = available(&conn, "2026-10-12", "2026-10-25");
    assert_eq!(available_before_payment, 2_000_000);
    apply(&mut conn, "2026-10-12", "settle-obligation", settle_new(BILL, 150_000, new_expense("bank", 150_000, "2026-10-12"))).unwrap();
    assert_eq!(available(&conn, "2026-10-12", "2026-10-25"), available_before_payment);
    let settled = apply(&mut conn, "2026-10-12", "settle-obligation", settle_new(BILL, 250_000, new_expense("bank", 250_000, "2026-10-12"))).unwrap();
    assert!(settled.transaction_id.is_some());
    let available_after_payment = available(&conn, "2026-10-12", "2026-10-25");
    assert_eq!(available_after_payment, available_before_payment);
    let paid = obligation(&conn, "2026-10-12", BILL);
    assert_eq!((paid.remaining_amount, paid.status), (0, ObligationStatus::Settled));
    assert_eq!(apply(&mut conn, "2026-10-12", "settle-obligation", settle_new(BILL, 1, new_expense("bank", 1, "2026-10-12"))).unwrap_err().code, ErrorCode::InvalidInput);
}

#[test]
fn keeps_future_dated_payments_pending_until_their_date() {
    let mut conn = bill_db();
    apply(&mut conn, "2026-10-12", "settle-obligation", settle_new(BILL, 400_000, new_expense("bank", 400_000, "2026-10-15"))).unwrap();
    assert_eq!(obligation(&conn, "2026-10-12", BILL).remaining_amount, 400_000);
    assert_eq!(available(&conn, "2026-10-12", "2026-10-25"), 2_000_000);
    assert_eq!(obligation(&conn, "2026-10-15", BILL).remaining_amount, 0);
    assert_eq!(available(&conn, "2026-10-15", "2026-10-25"), 2_000_000);
}

#[test]
fn refuses_duplicate_or_mismatched_attribution() {
    let mut conn = bill_db();
    apply(&mut conn, "2026-10-12", "save-obligation", bill(BILL2, 100_000, "2026-10-22")).unwrap();
    expense(&conn, "paid", "bank", 100_000, "2026-10-12");
    expense(&conn, "cash-paid", "cash", 100_000, "2026-10-12");
    income(&conn, "in", "bank", 100_000, "2026-10-12");
    apply(&mut conn, "2026-10-12", "settle-obligation", settle_link(BILL, 100_000, "paid")).unwrap();
    for (obligation_id, amount, transaction) in [(BILL2, 100_000, "paid"), (BILL, 100_000, "paid"), (BILL2, 100_000, "cash-paid"), (BILL2, 100_000, "in"), (BILL2, 100_001, "paid"), (BILL2, 100_000, "missing")] {
        assert_eq!(apply(&mut conn, "2026-10-12", "settle-obligation", settle_link(obligation_id, amount, transaction)).unwrap_err().code, ErrorCode::InvalidInput, "{obligation_id} {transaction}");
    }
    apply(&mut conn, "2026-10-12", "cancel-obligation", json!({ "id": BILL2 })).unwrap();
    assert_eq!(obligation(&conn, "2026-10-12", BILL2).status, ObligationStatus::Cancelled);
    // bank: 2.4m pay + 0.1m income − 0.1m paid; only BILL's 0.3m remainder is committed.
    assert_eq!(available(&conn, "2026-10-12", "2026-10-25"), 2_100_000);
    expense(&conn, "late", "bank", 50_000, "2026-10-12");
    assert!(apply(&mut conn, "2026-10-12", "settle-obligation", settle_link(BILL2, 50_000, "late")).is_err());
    assert!(apply(&mut conn, "2026-10-12", "cancel-obligation", json!({ "id": BILL2 })).is_err());
}

#[test]
fn validates_bill_shape_and_never_shrinks_below_paid() {
    let mut conn = bill_db();
    apply(&mut conn, "2026-10-12", "settle-obligation", settle_new(BILL, 300_000, new_expense("bank", 300_000, "2026-10-12"))).unwrap();
    let mut below = bill(BILL, 299_999, "2026-10-20");
    assert!(apply(&mut conn, "2026-10-12", "save-obligation", below.clone()).is_err());
    below["amount"] = json!(500_000);
    apply(&mut conn, "2026-10-12", "save-obligation", below).unwrap();
    assert_eq!(obligation(&conn, "2026-10-12", BILL).remaining_amount, 200_000);
    for bad in [
        json!({ "bucketId": null }),
        json!({ "treatment": "scheduled" }),
        json!({ "kind": "transfer", "transferAccountId": "bank" }),
        json!({ "kind": "transfer", "transferAccountId": null }),
        json!({ "bucketId": "missing" }),
        json!({ "dueDate": "2026-13-01" }),
        json!({ "amount": 0 }),
    ] {
        let mut input = bill(&ulid(), 100, "2026-10-20");
        for (key, value) in bad.as_object().unwrap() { input[key] = value.clone(); }
        assert!(apply(&mut conn, "2026-10-12", "save-obligation", input).is_err(), "{bad}");
    }
    let mut exceptional = bill(&ulid(), 100, "2026-10-20");
    exceptional["treatment"] = json!("exceptional");
    exceptional["bucketId"] = json!(null);
    apply(&mut conn, "2026-10-12", "save-obligation", exceptional).unwrap();
    let mut transfer = bill(&ulid(), 100, "2026-10-20");
    transfer["kind"] = json!("transfer");
    transfer["transferAccountId"] = json!("saving");
    apply(&mut conn, "2026-10-12", "save-obligation", transfer).unwrap();
}

#[test]
fn settles_transfer_bills_with_matching_transfers_only() {
    let mut conn = bill_db();
    let id = ulid();
    let mut transfer = bill(&id, 300_000, "2026-10-20");
    transfer["kind"] = json!("transfer");
    transfer["transferAccountId"] = json!("saving");
    apply(&mut conn, "2026-10-12", "save-obligation", transfer).unwrap();
    let mut wrong = new_expense("bank", 300_000, "2026-10-12");
    assert!(apply(&mut conn, "2026-10-12", "settle-obligation", settle_new(&id, 300_000, wrong.clone())).is_err());
    wrong["kind"] = json!("transfer");
    wrong["transfer_account_id"] = json!("cash");
    assert!(apply(&mut conn, "2026-10-12", "settle-obligation", settle_new(&id, 300_000, wrong.clone())).is_err());
    wrong["transfer_account_id"] = json!("saving");
    apply(&mut conn, "2026-10-12", "settle-obligation", settle_new(&id, 300_000, wrong)).unwrap();
    assert_eq!(obligation(&conn, "2026-10-12", &id).remaining_amount, 0);
}

#[test]
fn rolls_back_a_failed_settlement() {
    let mut conn = bill_db();
    conn.execute_batch("CREATE TRIGGER fail_settle BEFORE INSERT ON obligation_settlements BEGIN SELECT RAISE(ABORT, 'fail'); END;").unwrap();
    let before: i64 = conn.query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get(0)).unwrap();
    assert!(apply(&mut conn, "2026-10-12", "settle-obligation", settle_new(BILL, 400_000, new_expense("bank", 400_000, "2026-10-12"))).is_err());
    assert_eq!(conn.query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get::<_, i64>(0)).unwrap(), before);
    assert_eq!(obligation(&conn, "2026-10-12", BILL).remaining_amount, 400_000);
}

fn schedule(conn: &Connection, id: &str, kind: &str, next_due: &str, frequency: &str) {
    conn.execute(
        "INSERT INTO schedules (id,name,kind,amount,account_id,transfer_account_id,tag_id,frequency,start_date,next_due_date,posts_transaction,created_at,updated_at)
         VALUES (?1,'Rent',?2,500000,'bank',CASE WHEN ?2='transfer' THEN 'saving' END,NULL,?4,'2026-01-01',?3,0,'x','x')",
        rusqlite::params![id, kind, next_due, frequency],
    ).unwrap();
}

#[test]
fn expands_scheduled_obligations_through_the_horizon_without_writing() {
    let conn = income_db();
    schedule(&conn, "rent", "expense", "2026-10-05", "monthly");
    schedule(&conn, "save", "transfer", "2026-10-20", "monthly");
    schedule(&conn, "salary", "income", "2026-10-25", "monthly");
    schedule(&conn, "late", "expense", "2026-11-06", "monthly");
    conn.execute("INSERT INTO schedules (id,name,kind,amount,account_id,frequency,start_date,next_due_date,enabled,created_at,updated_at) VALUES ('off','Off','expense',1,'bank','weekly','2026-01-01','2026-10-13',0,'x','x')", []).unwrap();
    let revision_before = revision(&conn);
    let expansion = expand_scheduled_obligations(&conn, &date("2026-10-12"), &date("2026-11-05")).unwrap();
    let keys: Vec<(String, String)> = expansion.items.iter().map(|o| (o.schedule_id.clone(), o.original_date.clone())).collect();
    assert_eq!(keys, vec![
        ("rent".into(), "2026-10-05".into()),
        ("save".into(), "2026-10-20".into()),
        ("rent".into(), "2026-11-05".into()),
    ]);
    assert!(!expansion.incomplete);
    assert_eq!(expansion.items[1].transfer_account_id.as_deref(), Some("saving"));
    assert_eq!(revision(&conn), revision_before);
    schedule(&conn, "weekly", "expense", "2026-10-13", "weekly");
    let capped = expand_scheduled_obligations(&conn, &date("2026-10-12"), &date("2100-12-31")).unwrap();
    assert!(capped.incomplete);
    assert!(capped.items.len() <= 400);
}

#[test]
fn posting_records_stable_schedule_occurrence_links() {
    use notchy_lib::database::domains::schedules::post_due_schedule;
    let mut conn = income_db();
    schedule(&conn, "rent", "expense", "2026-09-05", "monthly");
    conn.execute("UPDATE schedules SET posts_transaction=1 WHERE id='rent'", []).unwrap();
    let posted = post_due_schedule(&mut conn, op(), "rent", date("2026-10-12")).unwrap();
    assert_eq!(posted.posted, 2);
    let links: Vec<(String, String)> = {
        let mut stmt = conn.prepare("SELECT l.original_date, t.date FROM schedule_occurrence_links l JOIN transactions t ON t.id = l.transaction_id ORDER BY l.original_date").unwrap();
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().map(Result::unwrap).collect()
    };
    assert_eq!(links, vec![("2026-09-05".into(), "2026-09-05".into()), ("2026-10-05".into(), "2026-10-05".into())]);
    let expansion = expand_scheduled_obligations(&conn, &date("2026-10-12"), &date("2026-11-05")).unwrap();
    assert_eq!(expansion.items.iter().map(|o| o.original_date.as_str()).collect::<Vec<_>>(), vec!["2026-11-05"]);
}

// ---------------------------------------------------------------------------
// Task 4: named reserves and bill earmarks
// ---------------------------------------------------------------------------

use notchy_lib::database::domains::forecast::reserves::protected_reserves;

const RESERVE: &str = "01JB000000000000000000RES1";
const HOLD: &str = "01JB000000000000000000HMD1";
const HOLD2: &str = "01JB000000000000000000HMD2";

fn reserve(id: &str, amount: i64) -> serde_json::Value {
    json!({ "id": id, "name": "Repairs", "accountId": "bank", "bucketId": null, "amount": amount })
}
fn earmark(id: &str, obligation_id: &str, amount: i64) -> serde_json::Value {
    json!({ "id": id, "reserveId": RESERVE, "obligationId": obligation_id, "amount": amount })
}
/// B − C − R through `horizon` (buffer 0); Task 7 owns the full evaluator.
fn protected_available(conn: &Connection, as_of: &str, horizon: &str) -> (i64, i64) {
    let state = load_forecast_state(conn, &date(as_of)).unwrap();
    let r = protected_reserves(&state, &date(horizon));
    (available(conn, as_of, horizon) - r, r)
}
fn reserve_db() -> Connection {
    let mut conn = income_db();
    income(&conn, "pay", "bank", 3_000_000, "2026-10-10");
    apply(&mut conn, "2026-10-12", "save-reserve", reserve(RESERVE, 500_000)).unwrap();
    apply(&mut conn, "2026-10-12", "save-obligation", bill(BILL, 500_000, "2026-10-20")).unwrap();
    conn
}
fn held(conn: &Connection, as_of: &str, id: &str) -> BillEarmark {
    load_forecast_state(conn, &date(as_of)).unwrap().bill_earmarks.into_iter().find(|e| e.id == id).unwrap()
}
fn reserve_state(conn: &Connection, as_of: &str) -> ForecastReserve {
    load_forecast_state(conn, &date(as_of)).unwrap().reserves.into_iter().find(|r| r.id == RESERVE).unwrap()
}

#[test]
fn consumes_cash_and_earmark_once_per_payment() {
    let mut conn = reserve_db();
    apply(&mut conn, "2026-10-12", "set-bill-earmark", earmark(HOLD, BILL, 300_000)).unwrap();
    let (available_before_payment, horizon_reserve) = protected_available(&conn, "2026-10-12", "2026-10-25");
    assert_eq!(horizon_reserve, 200_000);
    assert_eq!(available_before_payment, 3_000_000 - 500_000 - 200_000);
    apply(&mut conn, "2026-10-12", "settle-obligation", settle_new(BILL, 100_000, new_expense("bank", 100_000, "2026-10-12"))).unwrap();
    let (available_after_payment, horizon_reserve) = protected_available(&conn, "2026-10-12", "2026-10-25");
    assert_eq!(available_after_payment, available_before_payment);
    assert_eq!(horizon_reserve, 200_000);
    assert_eq!(reserve_state(&conn, "2026-10-12").remaining_amount, 400_000);
    let hold = held(&conn, "2026-10-12", HOLD);
    assert_eq!((hold.held_amount, hold.consumed_amount), (200_000, 100_000));
}

#[test]
fn keeps_later_bill_holds_protected_and_returns_cancelled_holds() {
    let mut conn = reserve_db();
    apply(&mut conn, "2026-10-12", "save-obligation", bill(BILL2, 200_000, "2026-11-20")).unwrap();
    apply(&mut conn, "2026-10-12", "set-bill-earmark", earmark(HOLD2, BILL2, 200_000)).unwrap();
    assert_eq!(protected_available(&conn, "2026-10-12", "2026-10-25").1, 500_000);
    apply(&mut conn, "2026-10-12", "set-bill-earmark", earmark(HOLD, BILL, 300_000)).unwrap();
    assert_eq!(protected_available(&conn, "2026-10-12", "2026-10-25").1, 200_000);
    apply(&mut conn, "2026-10-12", "settle-obligation", settle_new(BILL, 100_000, new_expense("bank", 100_000, "2026-10-12"))).unwrap();
    apply(&mut conn, "2026-10-12", "cancel-obligation", json!({ "id": BILL })).unwrap();
    let released = held(&conn, "2026-10-12", HOLD);
    assert_eq!((released.status, released.held_amount, released.consumed_amount), (EarmarkStatus::Released, 0, 100_000));
    assert_eq!(protected_available(&conn, "2026-10-12", "2026-10-25").1, 400_000);
}

#[test]
fn recognizes_future_dated_reserve_consumption_on_its_effective_date() {
    let mut conn = reserve_db();
    apply(&mut conn, "2026-10-12", "set-bill-earmark", earmark(HOLD, BILL, 300_000)).unwrap();
    apply(&mut conn, "2026-10-12", "settle-obligation", settle_new(BILL, 300_000, new_expense("bank", 300_000, "2026-10-15"))).unwrap();
    let before = held(&conn, "2026-10-12", HOLD);
    assert_eq!((before.held_amount, before.consumed_amount), (300_000, 0));
    assert_eq!(protected_available(&conn, "2026-10-12", "2026-10-25").0, 3_000_000 - 500_000 - 200_000);
    let after = held(&conn, "2026-10-15", HOLD);
    assert_eq!((after.held_amount, after.consumed_amount), (0, 300_000));
    assert_eq!(protected_available(&conn, "2026-10-15", "2026-10-25").0, 3_000_000 - 500_000 - 200_000);
}

#[test]
fn refuses_over_allocation_and_double_ownership() {
    let mut conn = reserve_db();
    apply(&mut conn, "2026-10-12", "save-obligation", bill(BILL2, 300_000, "2026-10-22")).unwrap();
    apply(&mut conn, "2026-10-12", "set-bill-earmark", earmark(HOLD, BILL, 300_000)).unwrap();
    assert_eq!(apply(&mut conn, "2026-10-12", "set-bill-earmark", earmark(HOLD2, BILL2, 300_000)).unwrap_err().code, ErrorCode::InvalidInput);
    assert_eq!(apply(&mut conn, "2026-10-12", "set-bill-earmark", earmark(HOLD2, BILL, 100_000)).unwrap_err().code, ErrorCode::InvalidInput);
    apply(&mut conn, "2026-10-12", "set-bill-earmark", earmark(HOLD2, BILL2, 200_000)).unwrap();
    expense(&conn, "direct", "bank", 50_000, "2026-10-12");
    let direct = json!({ "transactionId": "direct", "reserveId": RESERVE, "amount": 50_000 });
    assert_eq!(apply(&mut conn, "2026-10-12", "allocate-reserve", direct).unwrap_err().code, ErrorCode::InvalidInput);
    apply(&mut conn, "2026-10-12", "release-bill-earmark", json!({ "id": HOLD2 })).unwrap();
    let direct = json!({ "transactionId": "direct", "reserveId": RESERVE, "amount": 50_000 });
    apply(&mut conn, "2026-10-12", "allocate-reserve", direct.clone()).unwrap();
    assert_eq!(reserve_state(&conn, "2026-10-12").remaining_amount, 450_000);
    assert_eq!(apply(&mut conn, "2026-10-12", "allocate-reserve", direct).unwrap_err().code, ErrorCode::InvalidInput);
    expense(&conn, "cash-spend", "cash", 10, "2026-10-12");
    income(&conn, "refund-ish", "bank", 10, "2026-10-12");
    for (transaction, amount) in [("cash-spend", 10), ("refund-ish", 10), ("missing", 10)] {
        let input = json!({ "transactionId": transaction, "reserveId": RESERVE, "amount": amount });
        assert_eq!(apply(&mut conn, "2026-10-12", "allocate-reserve", input).unwrap_err().code, ErrorCode::InvalidInput, "{transaction}");
    }
    assert!(apply(&mut conn, "2026-10-12", "release-bill-earmark", json!({ "id": HOLD2 })).is_err());
}

#[test]
fn earmark_amount_tracks_consumption_and_funding_reserve_is_fixed_after_use() {
    let mut conn = reserve_db();
    apply(&mut conn, "2026-10-12", "set-bill-earmark", earmark(HOLD, BILL, 300_000)).unwrap();
    apply(&mut conn, "2026-10-12", "settle-obligation", settle_new(BILL, 200_000, new_expense("bank", 200_000, "2026-10-12"))).unwrap();
    assert!(apply(&mut conn, "2026-10-12", "set-bill-earmark", earmark(HOLD, BILL, 199_999)).is_err());
    apply(&mut conn, "2026-10-12", "set-bill-earmark", earmark(HOLD, BILL, 250_000)).unwrap();
    assert_eq!(held(&conn, "2026-10-12", HOLD).held_amount, 50_000);
    let other = "01JB000000000000000000RES2";
    apply(&mut conn, "2026-10-12", "save-reserve", reserve(other, 100_000)).unwrap();
    let mut moved = earmark(HOLD, BILL, 250_000);
    moved["reserveId"] = json!(other);
    assert!(apply(&mut conn, "2026-10-12", "set-bill-earmark", moved).is_err());
    assert!(apply(&mut conn, "2026-10-12", "save-reserve", reserve(RESERVE, 249_999)).is_err());
}

#[test]
fn replays_set_and_release_once() {
    let mut conn = reserve_db();
    let set_id = op();
    let set = mutation(revision(&conn), "set-bill-earmark", earmark(HOLD, BILL, 300_000));
    let first = mutate_forecast(&mut conn, set_id.clone(), &today(), set.clone()).unwrap();
    assert_eq!(mutate_forecast(&mut conn, set_id, &today(), set).unwrap(), first);
    let release_id = op();
    let release = mutation(revision(&conn), "release-bill-earmark", json!({ "id": HOLD }));
    let released = mutate_forecast(&mut conn, release_id.clone(), &today(), release.clone()).unwrap();
    assert_eq!(mutate_forecast(&mut conn, release_id, &today(), release).unwrap(), released);
    assert_eq!(held(&conn, "2026-10-12", HOLD).status, EarmarkStatus::Released);
}

#[test]
fn reserves_must_be_backed_by_selected_cash() {
    let mut conn = income_db();
    let mut savings_backed = reserve(&ulid(), 100);
    savings_backed["accountId"] = json!("saving");
    assert_eq!(apply(&mut conn, "2026-10-12", "save-reserve", savings_backed).unwrap_err().code, ErrorCode::InvalidInput);
    let mut bucket = reserve(&ulid(), 100);
    bucket["bucketId"] = json!("bucket_essentials");
    apply(&mut conn, "2026-10-12", "save-reserve", bucket).unwrap();
    let mut missing_bucket = reserve(&ulid(), 100);
    missing_bucket["bucketId"] = json!("missing");
    assert!(apply(&mut conn, "2026-10-12", "save-reserve", missing_bucket).is_err());
}

// ---------------------------------------------------------------------------
// Task 5: links stay consistent on every transaction write path
// ---------------------------------------------------------------------------

use notchy_lib::database::domains::forecast::reserves::unbacked_reserve_ids;
use notchy_lib::database::domains::{delete_transaction, delete_transactions, restore_transaction, set_account_many, update_transaction};
use notchy_lib::database::types::{Patch, TransactionPatch};

fn refund(conn: &Connection, id: &str, of: &str, amount: i64, on: &str) {
    conn.execute(
        "INSERT INTO transactions (id,kind,date,amount,account_id,refund_of_id,created_at,updated_at) VALUES (?1,'refund',?2,?3,'bank',?4,'x','x')",
        rusqlite::params![id, on, amount, of],
    ).unwrap();
}
fn amount_patch(amount: i64) -> TransactionPatch {
    TransactionPatch { kind: None, date: None, amount: Some(amount), transfer_account_id: None, tag_id: Patch::Omitted, payee: Patch::Omitted, description: Patch::Omitted }
}
/// Reserve 500k with a 300k hold on a 500k bill, paid 300k by transaction "P".
fn paid_with_hold() -> (Connection, ForecastReserve) {
    let mut conn = reserve_db();
    apply(&mut conn, "2026-10-12", "set-bill-earmark", earmark(HOLD, BILL, 300_000)).unwrap();
    let reserve_before_payment = reserve_state(&conn, "2026-10-12");
    expense(&conn, "P", "bank", 300_000, "2026-10-11");
    apply(&mut conn, "2026-10-12", "settle-obligation", settle_link(BILL, 300_000, "P")).unwrap();
    (conn, reserve_before_payment)
}

#[test]
fn restores_exact_attribution_on_linked_refund() {
    let (conn, reserve_before_payment) = paid_with_hold();
    assert_eq!(reserve_state(&conn, "2026-10-12").remaining_amount, 200_000);
    refund(&conn, "R1", "P", 100_000, "2026-10-12");
    let partial = held(&conn, "2026-10-12", HOLD);
    assert_eq!((partial.held_amount, partial.consumed_amount), (100_000, 200_000));
    assert_eq!(obligation(&conn, "2026-10-12", BILL).remaining_amount, 300_000);
    refund(&conn, "R2", "P", 250_000, "2026-10-12");
    let reserve_after_refund = reserve_state(&conn, "2026-10-12");
    assert_eq!(reserve_after_refund.remaining_amount, reserve_before_payment.remaining_amount);
    assert_eq!(held(&conn, "2026-10-12", HOLD).held_amount, 300_000);
    assert_eq!(obligation(&conn, "2026-10-12", BILL).remaining_amount, 500_000);
    assert_eq!(reserve_state(&conn, "2026-10-11").remaining_amount, 200_000);
}

#[test]
fn refunds_after_cancellation_return_to_the_original_reserve() {
    let (mut conn, reserve_before_payment) = paid_with_hold();
    apply(&mut conn, "2026-10-12", "cancel-obligation", json!({ "id": BILL })).unwrap();
    assert_eq!(held(&conn, "2026-10-12", HOLD).held_amount, 0);
    refund(&conn, "R1", "P", 300_000, "2026-10-12");
    let hold = held(&conn, "2026-10-12", HOLD);
    assert_eq!((hold.status, hold.held_amount, hold.consumed_amount), (EarmarkStatus::Released, 0, 0));
    assert_eq!(reserve_state(&conn, "2026-10-12").remaining_amount, reserve_before_payment.remaining_amount);
    assert_eq!(protected_available(&conn, "2026-10-12", "2026-10-25").1, 500_000);
}

#[test]
fn deleting_and_restoring_a_payment_reverses_and_reapplies_attribution() {
    let (mut conn, reserve_before_payment) = paid_with_hold();
    delete_transaction(&mut conn, op(), "P").unwrap();
    assert_eq!(reserve_state(&conn, "2026-10-12").remaining_amount, reserve_before_payment.remaining_amount);
    assert_eq!(obligation(&conn, "2026-10-12", BILL).remaining_amount, 500_000);
    assert_eq!(held(&conn, "2026-10-12", HOLD).held_amount, 300_000);
    restore_transaction(&mut conn, op(), "P").unwrap();
    assert_eq!(obligation(&conn, "2026-10-12", BILL).remaining_amount, 200_000);
    assert_eq!(held(&conn, "2026-10-12", HOLD).held_amount, 0);
    delete_transactions(&mut conn, op(), vec!["P".into()]).unwrap();
    assert_eq!(obligation(&conn, "2026-10-12", BILL).remaining_amount, 500_000);
}

#[test]
fn editing_a_payment_clamps_or_drops_incompatible_attribution() {
    let (mut conn, reserve_before_payment) = paid_with_hold();
    update_transaction(&mut conn, op(), "P", amount_patch(200_000)).unwrap();
    assert_eq!(obligation(&conn, "2026-10-12", BILL).remaining_amount, 300_000);
    assert_eq!(held(&conn, "2026-10-12", HOLD).consumed_amount, 200_000);
    set_account_many(&mut conn, op(), vec!["P".into()], "cash".into()).unwrap();
    assert_eq!(obligation(&conn, "2026-10-12", BILL).remaining_amount, 500_000);
    assert_eq!(reserve_state(&conn, "2026-10-12").remaining_amount, reserve_before_payment.remaining_amount);
    let links: i64 = conn.query_row("SELECT (SELECT COUNT(*) FROM obligation_settlements) + (SELECT COUNT(*) FROM reserve_allocations)", [], |r| r.get(0)).unwrap();
    assert_eq!(links, 0);
}

#[test]
fn changing_kind_drops_exceptional_exclusion_and_hard_delete_cleans_links() {
    let (mut conn, _) = paid_with_hold();
    apply(&mut conn, "2026-10-12", "set-exceptional", json!({ "transactionId": "P", "exceptional": true })).unwrap();
    let patch = TransactionPatch { kind: Some(notchy_lib::database::types::TransactionKind::Adjustment), ..amount_patch(300_000) };
    update_transaction(&mut conn, op(), "P", patch).unwrap();
    let state = load_forecast_state(&conn, &today()).unwrap();
    assert!(state.exceptional_transaction_ids.is_empty());
    assert_eq!(obligation(&conn, "2026-10-12", BILL).remaining_amount, 500_000);
    expense(&conn, "Q", "bank", 100_000, "2026-10-11");
    apply(&mut conn, "2026-10-12", "settle-obligation", settle_link(BILL, 100_000, "Q")).unwrap();
    conn.execute_batch("PRAGMA foreign_keys=ON; DELETE FROM transactions WHERE id='Q';").unwrap();
    assert_eq!(obligation(&conn, "2026-10-12", BILL).remaining_amount, 500_000);
}

#[test]
fn rolls_back_the_ledger_edit_when_link_reconciliation_fails() {
    let (mut conn, _) = paid_with_hold();
    conn.execute_batch("CREATE TRIGGER fail_reconcile BEFORE DELETE ON obligation_settlements BEGIN SELECT RAISE(ABORT, 'fail'); END;").unwrap();
    assert!(set_account_many(&mut conn, op(), vec!["P".into()], "cash".into()).is_err());
    let account: String = conn.query_row("SELECT account_id FROM transactions WHERE id='P'", [], |r| r.get(0)).unwrap();
    assert_eq!(account, "bank");
    assert_eq!(obligation(&conn, "2026-10-12", BILL).remaining_amount, 200_000);
}

#[test]
fn deselecting_or_archiving_a_backing_account_is_explicit() {
    let mut conn = reserve_db();
    let err = apply(&mut conn, "2026-10-12", "save-settings", json!({ "selectedAccountIds": ["cash"], "buffer": 0 })).unwrap_err();
    assert_eq!(err.code, ErrorCode::ForecastBackingConflict);
    assert!(unbacked_reserve_ids(&conn, &load_forecast_state(&conn, &today()).unwrap()).unwrap().is_empty());
    conn.execute("UPDATE accounts SET archived=1 WHERE id='bank'", []).unwrap();
    assert_eq!(unbacked_reserve_ids(&conn, &load_forecast_state(&conn, &today()).unwrap()).unwrap(), vec![RESERVE.to_string()]);
    let mut moved = reserve(RESERVE, 500_000);
    moved["accountId"] = json!("cash");
    apply(&mut conn, "2026-10-12", "save-reserve", moved).unwrap();
    assert!(unbacked_reserve_ids(&conn, &load_forecast_state(&conn, &today()).unwrap()).unwrap().is_empty());
}
