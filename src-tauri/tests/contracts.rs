//! Contract tests for the native database boundary (Task 1).
//!
//! These prove the stable error envelope, safe money validation, the common
//! DTO types, and that the committed TypeScript bindings are current.

use std::path::PathBuf;

use notchy_lib::database::error::{validate_money, DbError, ErrorCode, MAX_AMOUNT};
use notchy_lib::database::generate_bindings;
use notchy_lib::database::types::{
    validate_bounded_list, validate_bounded_text, IsoDate, LifecycleState, OperationId, Page,
    Patch, StartupStage,
};

/// Path of the committed, generated TypeScript bindings, anchored to the
/// crate manifest so the test works regardless of the invoking cwd.
const COMMITTED_BINDINGS: &str =
    concat!(env!("CARGO_MANIFEST_DIR"), "/../src/lib/native/contracts.generated.ts");

#[test]
fn error_envelope_serializes_only_code_and_safe_meta() {
    let error = DbError::new(ErrorCode::DatabaseBusy)
        .with_meta("stage", "migrating");
    let json = serde_json::to_value(error).unwrap();
    assert_eq!(json, serde_json::json!({
        "code": "database_busy",
        "meta": { "stage": "migrating" }
    }));
    assert!(!json.to_string().contains("sqlite"));
}

#[test]
fn unsafe_amounts_are_rejected() {
    assert_eq!(validate_money(9_007_199_254_740_992), Err(ErrorCode::AmountOutOfRange));
    assert_eq!(validate_money(i64::MIN), Err(ErrorCode::AmountOutOfRange));
}

/// The criterion is the schema's storage cap, not JavaScript's safe-integer
/// range — `transactions.amount` carries `CHECK (amount <= 999999999999)`.
#[test]
fn amounts_within_the_schema_cap_are_accepted() {
    assert_eq!(validate_money(0), Ok(0));
    assert_eq!(validate_money(MAX_AMOUNT as i64), Ok(MAX_AMOUNT as i64));
    assert_eq!(validate_money(-(MAX_AMOUNT as i64)), Ok(-(MAX_AMOUNT as i64)));
    assert_eq!(
        validate_money(MAX_AMOUNT as i64 - 1),
        Ok(MAX_AMOUNT as i64 - 1)
    );
    assert_eq!(
        validate_money(MAX_AMOUNT as i64 + 1),
        Err(ErrorCode::AmountOutOfRange)
    );
}

#[test]
#[should_panic(expected = "unknown metadata key")]
fn error_meta_rejects_arbitrary_keys() {
    let _ = DbError::new(ErrorCode::DatabaseBusy).with_meta("not_an_allowlisted_key", "x");
}

#[test]
fn error_meta_allowlists_schema_version_and_retryable() {
    let error = DbError::new(ErrorCode::SchemaTooOld)
        .with_meta("schema_version", "3")
        .with_meta("retryable", "false");
    let json = serde_json::to_value(error).unwrap();
    assert_eq!(json, serde_json::json!({
        "code": "schema_too_old",
        "meta": { "schema_version": "3", "retryable": "false" }
    }));
}

#[test]
fn error_code_serializes_snake_case() {
    assert_eq!(
        serde_json::to_value(ErrorCode::DatabaseUpdateRequired).unwrap(),
        "database_update_required"
    );
    assert_eq!(
        serde_json::to_value(ErrorCode::UnauthorizedCaller).unwrap(),
        "unauthorized_caller"
    );
}

#[test]
fn iso_date_accepts_valid_dates_and_rejects_malformed() {
    for valid in [
        "2026-01-01",
        "2024-02-29",
        "2023-02-28",
        "2026-12-31",
        "1900-01-01",
    ] {
        assert!(IsoDate::parse(valid).is_ok(), "expected {valid} to be valid");
    }
    for invalid in [
        "",
        "2026-13-01",
        "2026-00-10",
        "2026-01-00",
        "2023-02-29",
        "2026-1-01",
        "2026-01-1",
        "2026/01/01",
        "20260101",
        "not-a-date",
        "2026-01-01-extra",
    ] {
        assert_eq!(
            IsoDate::parse(invalid),
            Err(ErrorCode::InvalidDate),
            "expected {invalid} to be invalid"
        );
    }
}

#[test]
fn iso_date_round_trips() {
    let date = IsoDate::parse("2026-08-17").unwrap();
    assert_eq!(date.as_str(), "2026-08-17");
    let value = serde_json::to_value(&date).unwrap();
    assert_eq!(value, serde_json::json!("2026-08-17"));
    let back: IsoDate = serde_json::from_value(value).unwrap();
    assert_eq!(back, date);
}

#[test]
fn operation_id_validates_ulid_format() {
    let valid = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    assert!(OperationId::parse(valid).is_ok());
    assert_eq!(OperationId::parse("not-a-ulid"), Err(ErrorCode::InvalidUlid));
    assert_eq!(OperationId::parse(""), Err(ErrorCode::InvalidUlid));
    assert_eq!(OperationId::parse(valid).unwrap().as_str(), valid);
}

#[test]
fn operation_id_generates_valid_ulid() {
    let id = OperationId::generate();
    assert!(OperationId::parse(id.as_str()).is_ok());
}

#[test]
fn bounded_validators_reject_oversized_input() {
    assert_eq!(validate_bounded_text("hello", 5), Ok(()));
    assert_eq!(validate_bounded_text("hello", 4), Err(ErrorCode::InvalidInput));
    assert_eq!(validate_bounded_list(3, 3), Ok(()));
    assert_eq!(validate_bounded_list(4, 3), Err(ErrorCode::InvalidInput));
}

#[test]
fn patch_enum_distinguishes_omitted_null_and_replacement() {
    assert_eq!(
        serde_json::to_value(Patch::<i64>::Omitted).unwrap(),
        serde_json::json!({ "kind": "omitted" })
    );
    assert_eq!(
        serde_json::to_value(Patch::<i64>::ExplicitNull).unwrap(),
        serde_json::json!({ "kind": "explicit_null" })
    );
    assert_eq!(
        serde_json::to_value(Patch::<i64>::Replace { value: 123 }).unwrap(),
        serde_json::json!({ "kind": "replace", "value": 123 })
    );
}

#[test]
fn patch_enum_round_trips() {
    let parsed: Patch<i64> = serde_json::from_value(serde_json::json!({ "kind": "omitted" })).unwrap();
    assert_eq!(parsed, Patch::Omitted);
    let parsed: Patch<i64> = serde_json::from_value(serde_json::json!({ "kind": "explicit_null" })).unwrap();
    assert_eq!(parsed, Patch::ExplicitNull);
    let parsed: Patch<i64> =
        serde_json::from_value(serde_json::json!({ "kind": "replace", "value": 42 })).unwrap();
    assert_eq!(parsed, Patch::Replace { value: 42 });
}

#[test]
fn lifecycle_state_serializes_snake_case() {
    assert_eq!(
        serde_json::to_value(LifecycleState::RecoveryRequired).unwrap(),
        "recovery_required"
    );
    assert_eq!(
        serde_json::to_value(LifecycleState::Uninitialized).unwrap(),
        "uninitialized"
    );
    assert_eq!(
        serde_json::to_value(StartupStage::BackingUp).unwrap(),
        "backing_up"
    );
}

#[test]
fn page_dto_round_trips() {
    let page = Page {
        items: vec![1, 2, 3],
        total: 3,
        offset: 0,
        limit: 3,
    };
    let value = serde_json::to_value(&page).unwrap();
    assert_eq!(value["items"], serde_json::json!([1, 2, 3]));
    assert_eq!(value["total"], 3);
    let back: Page<i64> = serde_json::from_value(value).unwrap();
    assert_eq!(back, page);
}

#[test]
fn generated_typescript_matches_committed_bindings() {
    let generated = generate_bindings();
    let path = PathBuf::from(COMMITTED_BINDINGS);
    let committed = std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("committed bindings missing at {}: {e}", path.display()));
    assert_eq!(generated, committed);
}

#[test]
fn generated_typescript_exposes_contract_types() {
    let generated = generate_bindings();
    assert!(generated.contains("ErrorCode"));
    assert!(generated.contains("DbError"));
    assert!(generated.contains("OperationId"));
    assert!(generated.contains("LifecycleState"));
    assert!(generated.contains("StartupStage"));
    assert!(generated.contains("RecoveryContext"));
    assert!(generated.contains("ProfileSnapshot"));
    assert!(generated.contains("ProfileStoragePaths"));
    assert!(generated.contains("RestorePreview"));
    assert!(generated.contains("Patch"));
    assert!(generated.contains("omitted"));
    assert!(generated.contains("explicit_null"));
    assert!(generated.contains("replace"));
}

/// Every `ErrorCode` variant must surface in the generated union as its
/// snake_case serialized literal. Because the union is derived from the Rust
/// enum via ts-rs, this also holds for any variant added in the future.
#[test]
fn generated_error_code_union_covers_all_variants() {
    let generated = generate_bindings();
    let union_start = generated
        .find("export type ErrorCode = ")
        .unwrap_or_else(|| panic!("ErrorCode union missing from generated bindings"));
    let union_end = generated[union_start..]
        .find('\n')
        .map(|i| union_start + i)
        .unwrap_or(generated.len());
    let union = &generated[union_start..union_end];

    for literal in [
        "database_busy",
        "database_locked",
        "database_not_ready",
        "database_update_required",
        "unauthorized_caller",
        "schema_too_old",
        "schema_too_new",
        "database_invalid",
        "database_corrupt",
        "backup_unavailable",
        "restore_failed",
        "operation_id_conflict",
        "amount_out_of_range",
        "invalid_ulid",
        "invalid_date",
        "invalid_input",
        "recovery_required",
    ] {
        assert!(
            union.contains(&format!("\"{literal}\"")),
            "ErrorCode union is missing {literal}: {union}"
        );
    }
}

/// Every `MetaKey` variant must surface in the generated union.
#[test]
fn generated_meta_key_union_covers_all_variants() {
    let generated = generate_bindings();
    let union_start = generated
        .find("export type MetaKey = ")
        .unwrap_or_else(|| panic!("MetaKey union missing from generated bindings"));
    let union_end = generated[union_start..]
        .find('\n')
        .map(|i| union_start + i)
        .unwrap_or(generated.len());
    let union = &generated[union_start..union_end];

    for literal in ["stage", "schema_version", "retryable"] {
        assert!(
            union.contains(&format!("\"{literal}\"")),
            "MetaKey union is missing {literal}: {union}"
        );
    }
}

#[test]
fn bindings_declare_the_schedule_contracts() {
    let generated = generate_bindings();
    for expected in [
        "export type ScheduleKind =",
        "export type ScheduleFrequency =",
        "export type Schedule = {",
        "export type NewSchedule = {",
        "export type ScheduleUpdate = {",
    ] {
        assert!(generated.contains(expected), "missing from bindings: {expected}");
    }
}

#[test]
fn native_backup_health_contracts_are_not_declared_without_a_command() {
    let bindings = generate_bindings();

    // Health is computed in JS from app_meta; a native health command does not
    // exist, so its type must not be advertised in the committed contracts.
    assert!(
        !bindings.contains("BackupHealth"),
        "a backup-health contract with no constructing command is drift"
    );
}

#[test]
fn draft_commands_are_registered_with_bound_session_and_trusted_owner() {
    let commands = include_str!("../src/database/commands.rs");
    let registration = include_str!("../src/lib.rs");
    for name in ["draft_list", "draft_get", "draft_baseline", "draft_claim", "draft_release", "draft_upsert", "draft_discard", "draft_submit"] {
        assert!(registration.contains(&format!("            {name},")), "missing registration {name}");
        let body = commands.split(&format!("pub async fn {name}(" )).nth(1).expect("missing draft command").split("#[tauri::command]").next().unwrap();
        assert!(body.contains("session: ProfileSession"));
        assert!(body.contains("coordinator.with_session(&session"));
        if !["draft_list", "draft_get", "draft_baseline"].contains(&name) {
            assert!(body.contains("DraftOwner::from_webview(&window)"));
            assert!(!body.contains("owner: DraftOwner"));
        }
    }
}

#[test]
fn forecast_commands_are_registered_with_bound_session_and_exported_contracts() {
    let commands = include_str!("../src/database/commands.rs");
    let registration = include_str!("../src/lib.rs");
    for name in ["forecast_read", "forecast_mutate", "forecast_evaluate"] {
        assert!(registration.contains(&format!("            {name},")), "missing registration {name}");
        let body = commands.split(&format!("pub async fn {name}(")).nth(1).expect("missing forecast command").split("#[tauri::command]").next().unwrap();
        assert!(body.contains("session: ProfileSession"));
        assert!(body.contains("coordinator.with_session(&session"));
        assert!(!body.contains("today: IsoDate"), "native derives today; the caller cannot pick it");
    }
    let bindings = notchy_lib::database::commands::generate_bindings();
    for ty in ["ForecastState", "ForecastMutation", "ForecastChange", "ForecastMutationResult", "IncomeResolution", "SettleObligationInput", "SaveBillEarmarkInput", "ForecastSnapshot", "ForecastResult", "ForecastEvaluation"] {
        assert!(bindings.contains(&format!("export type {ty} ")), "missing contract {ty}");
    }
}
