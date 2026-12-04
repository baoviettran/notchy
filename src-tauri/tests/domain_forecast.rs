use notchy_lib::database::domains::forecast::*;
use notchy_lib::database::domains::get_balance;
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
    let state = load_forecast_state(&conn).unwrap();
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
    let saved = mutate_forecast(&mut conn, op(), mutation(0, "save-settings", json!({ "selectedAccountIds": ["saving", "cash"], "buffer": 300_000 }))).unwrap();
    let state = load_forecast_state(&conn).unwrap();
    assert_eq!(state.settings.selected_account_ids, vec!["cash".to_string(), "saving".to_string()]);
    assert_eq!(state.settings.buffer, 300_000);
    assert_eq!(state.settings.revision, 1);
    assert_eq!(saved.content_revision, state.content_revision);
    for ids in [json!(["card"]), json!(["old"]), json!(["missing"]), json!(["cash", "cash"])] {
        let err = mutate_forecast(&mut conn, op(), mutation(state.content_revision, "save-settings", json!({ "selectedAccountIds": ids, "buffer": 0 }))).unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput, "{ids}");
    }
    for buffer in [-1_i64, 9_007_199_254_740_992] {
        assert!(mutate_forecast(&mut conn, op(), mutation(state.content_revision, "save-settings", json!({ "selectedAccountIds": [], "buffer": buffer }))).is_err());
    }
    let explicit_empty = mutate_forecast(&mut conn, op(), mutation(state.content_revision, "save-settings", json!({ "selectedAccountIds": [], "buffer": 0 }))).unwrap();
    assert!(load_forecast_state(&conn).unwrap().settings.selected_account_ids.is_empty());
    assert!(explicit_empty.content_revision > state.content_revision);
}

#[test]
fn rejects_stale_revisions_and_replays_the_same_operation_once() {
    let mut conn = at(10);
    account(&conn, "cash", "cash", false);
    let id = op();
    let input = mutation(0, "save-settings", json!({ "selectedAccountIds": ["cash"], "buffer": 1 }));
    let first = mutate_forecast(&mut conn, id.clone(), input.clone()).unwrap();
    let replayed = mutate_forecast(&mut conn, id.clone(), input).unwrap();
    assert_eq!(replayed, first);
    assert_eq!(load_forecast_state(&conn).unwrap().settings.revision, 1);
    let changed = mutation(0, "save-settings", json!({ "selectedAccountIds": ["cash"], "buffer": 2 }));
    assert_eq!(mutate_forecast(&mut conn, id, changed).unwrap_err().code, ErrorCode::OperationIdConflict);
    let stale = mutation(0, "save-settings", json!({ "selectedAccountIds": ["cash"], "buffer": 2 }));
    assert_eq!(mutate_forecast(&mut conn, op(), stale).unwrap_err().code, ErrorCode::ForecastRevisionConflict);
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
        mutate_forecast(&mut conn, op(), mutation(0, "save-coverage", json!({ "ranges": ranges_in }))).unwrap();
        assert_eq!(ranges(&load_forecast_state(&conn).unwrap()), expected);
    }
}

#[test]
fn rejects_invalid_coverage_ranges_without_writing() {
    let mut conn = at(10);
    mutate_forecast(&mut conn, op(), mutation(0, "save-coverage", json!({ "ranges": [coverage("2026-01-01", "2026-01-31", true)] }))).unwrap();
    let before = load_forecast_state(&conn).unwrap();
    for bad in [coverage("2026-02-10", "2026-02-01", true), coverage("2026-02-30", "2026-03-01", true), coverage("26-1-1", "2026-03-01", true)] {
        let result = mutate_forecast(&mut conn, op(), mutation(before.content_revision, "save-coverage", json!({ "ranges": [bad] })));
        assert!(result.is_err());
    }
    assert_eq!(ranges(&load_forecast_state(&conn).unwrap()), ranges(&before));
}

#[test]
fn marks_only_live_expenses_exceptional_and_clears_them() {
    let mut conn = at(10);
    account(&conn, "cash", "cash", false);
    expense(&conn, "e1", "cash", 5_000_000, "2026-10-01");
    income(&conn, "i1", "cash", 1, "2026-10-01");
    let rev = |conn: &Connection| load_forecast_state(conn).unwrap().content_revision;
    let r = rev(&conn);
    mutate_forecast(&mut conn, op(), mutation(r, "set-exceptional", json!({ "transactionId": "e1", "exceptional": true }))).unwrap();
    assert_eq!(load_forecast_state(&conn).unwrap().exceptional_transaction_ids, vec!["e1".to_string()]);
    for id in ["i1", "missing"] {
        let r = rev(&conn);
        let err = mutate_forecast(&mut conn, op(), mutation(r, "set-exceptional", json!({ "transactionId": id, "exceptional": true }))).unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput, "{id}");
    }
    let r = rev(&conn);
    mutate_forecast(&mut conn, op(), mutation(r, "set-exceptional", json!({ "transactionId": "e1", "exceptional": false }))).unwrap();
    assert!(load_forecast_state(&conn).unwrap().exceptional_transaction_ids.is_empty());
}

#[test]
fn forecast_writes_advance_backup_content_and_never_touch_the_ledger() {
    let mut conn = at(10);
    account(&conn, "cash", "cash", false);
    expense(&conn, "e1", "cash", 100, "2026-10-01");
    let backup_revision = |conn: &Connection| conn.query_row("SELECT content_revision FROM automatic_backup_state", [], |r| r.get::<_, i64>(0)).unwrap();
    let ledger = |conn: &Connection| conn.query_row("SELECT COUNT(*), SUM(amount) FROM transactions", [], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))).unwrap();
    let (backup_before, ledger_before) = (backup_revision(&conn), ledger(&conn));
    mutate_forecast(&mut conn, op(), mutation(0, "save-settings", json!({ "selectedAccountIds": ["cash"], "buffer": 5 }))).unwrap();
    let state = load_forecast_state(&conn).unwrap();
    mutate_forecast(&mut conn, op(), mutation(state.content_revision, "save-coverage", json!({ "ranges": [coverage("2026-01-01", "2026-01-07", true)] }))).unwrap();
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
        mutate_forecast(&mut conn, op(), mutation(0, "save-settings", json!({ "selectedAccountIds": ["cash"], "buffer": 200_000 }))).unwrap();
        let rev = load_forecast_state(&conn).unwrap().content_revision;
        mutate_forecast(&mut conn, op(), mutation(rev, "save-coverage", json!({ "ranges": [coverage("2026-07-06", "2026-09-27", true)] }))).unwrap();
        serde_json::to_value(load_forecast_state(&conn).unwrap()).unwrap()
    };
    let conn = Connection::open(&path).unwrap();
    assert_eq!(serde_json::to_value(load_forecast_state(&conn).unwrap()).unwrap(), expected);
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
        mutate_forecast(&mut conn, op(), mutation(0, "save-settings", json!({ "selectedAccountIds": ["cash"], "buffer": 75_000 }))).unwrap();
        let rev = load_forecast_state(&conn).unwrap().content_revision;
        mutate_forecast(&mut conn, op(), mutation(rev, "save-coverage", json!({ "ranges": [coverage("2026-09-07", "2026-11-29", true)] }))).unwrap();
        serde_json::to_value(load_forecast_state(&conn).unwrap()).unwrap()
    };
    let export = root.join("portable.sqlite");
    coordinator.export_backup(&original.id, &export).await.unwrap();
    let preview = coordinator.inspect_restore(&export).await.unwrap();
    let restored = coordinator.restore(&preview.token, "Recovered", &context()).await.unwrap();
    let restored_db = paths.profile_dir(&restored.id).unwrap().join("notchy.db");
    let conn = Connection::open(&restored_db).unwrap();
    assert_eq!(serde_json::to_value(load_forecast_state(&conn).unwrap()).unwrap(), expected);
    drop(conn);
    let _ = std::fs::remove_dir_all(root);
}
