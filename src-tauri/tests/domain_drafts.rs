use notchy_lib::database::{run_migrations, FailurePoint, LATEST_SCHEMA_VERSION, OperationId, ErrorCode};
use notchy_lib::database::domains::drafts::*;
use rusqlite::Connection;
use serde_json::json;

fn fixture() -> Connection {
    let mut conn = Connection::open_in_memory().unwrap();
    run_migrations(&mut conn, LATEST_SCHEMA_VERSION, FailurePoint::None).unwrap();
    conn
}
fn owner(label: &str) -> DraftOwner { DraftOwner { process_id: "process-one".into(), window_label: label.into() } }
fn payload() -> DraftPayloadV1 {
    serde_json::from_value(json!({
        "version": 1, "surface": "quick", "mode": "new", "transactionId": null, "baseTransaction": null,
        "kind": "expense", "amount": "1..5tr", "date": "", "accountId": "", "transferAccountId": "",
        "refundOfId": "", "tagId": "", "payee": "", "description": "", "quickText": "  coffee ? 1.. \n",
        "parsingLocale": "vi", "currency": "VND"
    })).unwrap()
}
fn write(id: &str, revision: i64) -> DraftWrite { DraftWrite { id: id.into(), expected_revision: revision, payload: payload() } }
fn id() -> String { OperationId::generate().as_str().into() }

#[test]
fn preserves_invalid_input_after_reopen() {
    let path = std::env::temp_dir().join(format!("notchy-draft-{}.sqlite", id()));
    let draft_id = id();
    let original_payload = DraftPayloadEnvelope::Supported { payload_version: 1, payload: payload() };
    {
        let mut conn = Connection::open(&path).unwrap();
        run_migrations(&mut conn, LATEST_SCHEMA_VERSION, FailurePoint::None).unwrap();
        upsert_draft(&mut conn, OperationId::generate(), &owner("main"), write(&draft_id, 0)).unwrap();
    }
    let conn = Connection::open(&path).unwrap();
    let reopened = get_draft(&conn, &draft_id).unwrap().unwrap();
    assert_eq!(reopened.payload, original_payload);
    std::fs::remove_file(path).unwrap();
}
#[test]
fn keeps_multiple_ids_and_default_only_changes() {
    let mut conn = fixture();
    for currency in ["VND", "USD"] {
        let mut input = write(&id(), 0);
        input.payload.currency = currency.into();
        input.payload.amount.clear(); input.payload.quick_text.clear();
        upsert_draft(&mut conn, OperationId::generate(), &owner("main"), input).unwrap();
    }
    assert_eq!(list_drafts(&conn).unwrap().len(), 2);
    assert_eq!(conn.query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
}
#[test]
fn rejects_stale_revisions_and_never_resurrects_discarded_drafts() {
    let mut conn = fixture(); let draft_id = id(); let op = OperationId::generate();
    let first = upsert_draft(&mut conn, op.clone(), &owner("main"), write(&draft_id, 0)).unwrap();
    assert_eq!(first.revision, 1);
    assert_eq!(upsert_draft(&mut conn, op, &owner("main"), write(&draft_id, 0)).unwrap().revision, 1);
    assert_eq!(upsert_draft(&mut conn, OperationId::generate(), &owner("main"), write(&draft_id, 0)).unwrap_err().code, ErrorCode::DraftRevisionConflict);
    discard_draft(&mut conn, OperationId::generate(), &owner("main"), &draft_id, 1).unwrap();
    assert_eq!(upsert_draft(&mut conn, OperationId::generate(), &owner("main"), write(&draft_id, 2)).unwrap_err().code, ErrorCode::DraftTerminal);
    assert!(list_drafts(&conn).unwrap().is_empty());
    assert_eq!(get_draft(&conn, &draft_id).unwrap().unwrap().status, DraftStatus::Discarded);
}
#[test]
fn prevents_two_window_writers_and_requires_reclaim_after_release() {
    let mut conn = fixture(); let draft_id = id();
    upsert_draft(&mut conn, OperationId::generate(), &owner("main"), write(&draft_id, 0)).unwrap();
    assert_eq!(claim_draft(&conn, &owner("quick"), &draft_id).unwrap_err().code, ErrorCode::DraftOwnershipConflict);
    assert_eq!(upsert_draft(&mut conn, OperationId::generate(), &owner("quick"), write(&draft_id, 1)).unwrap_err().code, ErrorCode::DraftOwnershipConflict);
    assert!(release_draft(&conn, &owner("quick"), &draft_id).is_err());
    release_draft(&conn, &owner("main"), &draft_id).unwrap();
    assert!(upsert_draft(&mut conn, OperationId::generate(), &owner("main"), write(&draft_id, 1)).is_err());
    claim_draft(&conn, &owner("quick"), &draft_id).unwrap();
    upsert_draft(&mut conn, OperationId::generate(), &owner("quick"), write(&draft_id, 1)).unwrap();
}
#[test]
fn independently_decodes_unknown_and_invalid_payloads_without_rewriting() {
    let mut conn = fixture(); let good = id();
    upsert_draft(&mut conn, OperationId::generate(), &owner("main"), write(&good, 0)).unwrap();
    for (raw, decoding, version) in [(" { \"version\": 88, \"extra\": true } ", "unsupported", Some(88)), ("{broken", "invalid", None), ("{\"version\":1,\"amount\":3}", "invalid", Some(1))] {
        let draft_id = id();
        conn.execute("INSERT INTO transaction_drafts (id,payload,revision,status,created_at,updated_at) VALUES (?1,?2,1,'active','x','x')", [&draft_id, raw]).unwrap();
        let record = serde_json::to_value(get_draft(&conn, &draft_id).unwrap().unwrap()).unwrap();
        assert_eq!(record["decoding"], decoding); assert_eq!(record["payloadVersion"], json!(version)); assert_eq!(record["rawPayload"], raw);
        assert_eq!(conn.query_row("SELECT payload FROM transaction_drafts WHERE id=?1", [&draft_id], |r| r.get::<_, String>(0)).unwrap(), raw);
        let listed = list_drafts(&conn).unwrap().into_iter().find(|draft| draft.id == draft_id).unwrap();
        assert_eq!(serde_json::to_value(listed).unwrap(), record);
        claim_draft(&conn, &owner("main"), &draft_id).unwrap();
        assert!(upsert_draft(&mut conn, OperationId::generate(), &owner("main"), write(&draft_id, 1)).is_err());
        discard_draft(&mut conn, OperationId::generate(), &owner("main"), &draft_id, 1).unwrap();
    }
    assert_eq!(list_drafts(&conn).unwrap().len(), 1);
}
#[test]
fn hashes_target_and_revision_but_not_owner() {
    let mut conn = fixture(); let a = id(); let b = id(); let op = OperationId::generate();
    upsert_draft(&mut conn, op.clone(), &owner("main"), write(&a, 0)).unwrap();
    assert_eq!(upsert_draft(&mut conn, op.clone(), &owner("main"), write(&b, 0)).unwrap_err().code, ErrorCode::OperationIdConflict);
    assert_eq!(upsert_draft(&mut conn, op.clone(), &owner("main"), write(&a, 1)).unwrap_err().code, ErrorCode::OperationIdConflict);
    release_draft(&conn, &owner("main"), &a).unwrap(); claim_draft(&conn, &owner("quick"), &a).unwrap();
    assert_eq!(upsert_draft(&mut conn, op, &owner("quick"), write(&a, 0)).unwrap().revision, 1);
}
#[test]
fn tracks_draft_content_but_not_claims_or_noop_payload_updates() {
    let mut conn = fixture(); let draft_id = id();
    let revision = |c: &Connection| c.query_row("SELECT content_revision FROM automatic_backup_state", [], |r| r.get::<_, i64>(0)).unwrap();
    upsert_draft(&mut conn, OperationId::generate(), &owner("main"), write(&draft_id, 0)).unwrap();
    assert_eq!(revision(&conn), 1);
    release_draft(&conn, &owner("main"), &draft_id).unwrap(); claim_draft(&conn, &owner("quick"), &draft_id).unwrap();
    upsert_draft(&mut conn, OperationId::generate(), &owner("quick"), write(&draft_id, 1)).unwrap();
    assert_eq!(revision(&conn), 1);
    discard_draft(&mut conn, OperationId::generate(), &owner("quick"), &draft_id, 2).unwrap();
    assert_eq!(revision(&conn), 2);
}
#[test]
fn captures_transaction_versions_even_when_timestamps_match_and_after_delete() {
    let conn = fixture();
    conn.execute_batch("INSERT INTO accounts (id,name,type,created_at,updated_at) VALUES ('a','A','cash','x','x'); INSERT INTO transactions (id,kind,date,amount,account_id,created_at,updated_at) VALUES ('t','expense','2026-10-28',1,'a','x','x');").unwrap();
    assert_eq!(baseline(&conn, "t").unwrap().revision, 1);
    conn.execute("UPDATE transactions SET amount=2 WHERE id='t'", []).unwrap();
    let snapshot = baseline(&conn, "t").unwrap(); assert_eq!(snapshot.revision, 2); assert_eq!(snapshot.transaction.amount, 2);
    conn.execute("DELETE FROM transactions WHERE id='t'", []).unwrap();
    assert!(baseline(&conn, "t").is_err());
    assert_eq!(conn.query_row("SELECT revision FROM transaction_edit_versions WHERE transaction_id='t'", [], |r| r.get::<_, i64>(0)).unwrap(), 3);
    conn.execute("INSERT INTO transactions (id,kind,date,amount,account_id,created_at,updated_at) VALUES ('t','expense','2026-10-28',3,'a','x','x')", []).unwrap();
    assert_eq!(baseline(&conn, "t").unwrap().revision, 4);
}

#[tokio::test]
async fn shares_claims_between_profile_window_jobs_and_releases_them_on_reopen() {
    use notchy_lib::profiles::{coordinator::ProfileCoordinator, paths::ProfilePaths, types::OperationContext};
    let root = std::env::temp_dir().join(format!("draft-profile-{}", id()));
    let coordinator = ProfileCoordinator::open(ProfilePaths::new(root.join("config"), root.join("data"))).unwrap();
    let profile = coordinator.create("Drafts", &OperationContext { operation_id: id(), transition_token: None }).await.unwrap();
    let session = coordinator.activate(&profile.id).await.unwrap();
    let draft_id = id(); let input = write(&draft_id, 0);
    coordinator.with_session(&session, move |state| upsert_draft(state.connection_mut()?, OperationId::generate(), &owner("main"), input)).await.unwrap();
    let target = draft_id.clone();
    let conflict = coordinator.with_session(&session, move |state| claim_draft(state.connection()?, &owner("quick"), &target)).await.unwrap_err();
    assert_eq!(conflict.code, ErrorCode::DraftOwnershipConflict);
    let next = coordinator.activate(&profile.id).await.unwrap();
    let target = draft_id.clone();
    assert_eq!(coordinator.with_session(&session, move |state| claim_draft(state.connection()?, &owner("main"), &target)).await.unwrap_err().code, ErrorCode::ProfileSessionExpired);
    let record = coordinator.with_session(&next, move |state| claim_draft(state.connection()?, &DraftOwner { process_id: "restarted-process".into(), window_label: "quick".into() }, &draft_id)).await.unwrap();
    assert_eq!(record.revision, 1);
}

#[tokio::test]
async fn restore_into_new_profile_preserves_payload_without_inheriting_live_claims() {
    use notchy_lib::profiles::{coordinator::ProfileCoordinator, paths::ProfilePaths, types::OperationContext};
    let root = std::env::temp_dir().join(format!("draft-restore-{}", id()));
    let coordinator = ProfileCoordinator::open(ProfilePaths::new(root.join("config"), root.join("data"))).unwrap();
    let context = || OperationContext { operation_id: id(), transition_token: None };
    let source = coordinator.create("Source", &context()).await.unwrap();
    let session = coordinator.activate(&source.id).await.unwrap();
    let draft_id = id(); let input = write(&draft_id, 0);
    coordinator.with_session(&session, move |state| upsert_draft(state.connection_mut()?, OperationId::generate(), &owner("main"), input)).await.unwrap();
    let export = root.join("drafts.sqlite"); coordinator.export_backup(&source.id, &export).await.unwrap();
    let preview = coordinator.inspect_restore(&export).await.unwrap();
    let restored = coordinator.restore(&preview.token, "Restored", &context()).await.unwrap();
    assert_ne!(source.id, restored.id);
    let next = coordinator.activate(&restored.id).await.unwrap();
    let record = coordinator.with_session(&next, move |state| claim_draft(state.connection()?, &owner("quick"), &draft_id)).await.unwrap();
    assert_eq!(record.payload, DraftPayloadEnvelope::Supported { payload_version: 1, payload: payload() });
}

#[test]
fn migration_nine_seeds_existing_versions_and_rolls_back_each_statement() {
    let mut before = Connection::open_in_memory().unwrap();
    run_migrations(&mut before, 9, FailurePoint::None).unwrap();
    // Use an actual v8 source and an existing transaction, preserving old manifests.
    let source = std::env::temp_dir().join(format!("draft-v8-{}.sqlite", id()));
    let mut old = Connection::open(&source).unwrap();
    run_migrations(&mut old, 8, FailurePoint::None).unwrap();
    old.execute_batch("INSERT INTO accounts (id,name,type,created_at,updated_at) VALUES ('a','A','cash','x','x'); INSERT INTO transactions (id,kind,date,amount,account_id,created_at,updated_at) VALUES ('t','expense','2026-10-28',1,'a','x','x');").unwrap();
    notchy_lib::database::validate_manifest(&old, 8).unwrap(); drop(old);
    let mut failures = 0;
    for index in 1..=32 {
        let copy = source.with_extension(format!("{index}.sqlite")); std::fs::copy(&source, &copy).unwrap();
        let mut conn = Connection::open(&copy).unwrap();
        match run_migrations(&mut conn, 9, FailurePoint::AfterStatement { version: 9, index }) {
            Ok(()) => {
                notchy_lib::database::validate_manifest(&conn, 9).unwrap();
                assert_eq!(baseline(&conn, "t").unwrap().revision, 1);
                break;
            }
            Err(_) => {
                failures += 1;
                notchy_lib::database::validate_manifest(&conn, 8).unwrap();
                assert_eq!(conn.query_row("SELECT value FROM app_meta WHERE key='schema_version'", [], |r| r.get::<_, String>(0)).unwrap(), "8");
            }
        }
    }
    assert_eq!(failures, 10);
    // A fresh manifest also validates independently of any payload's decodability.
    notchy_lib::database::validate_manifest(&before, 9).unwrap();
    before.execute("INSERT INTO transaction_drafts (id,payload,revision,status,created_at,updated_at) VALUES ('future','raw-invalid',1,'active','x','x')", []).unwrap();
    notchy_lib::database::validate_manifest(&before, 9).unwrap();
}

#[test]
fn includes_original_edit_snapshot_in_receipt_hash_and_blocks_terminal_replay() {
    let mut conn = fixture();
    conn.execute_batch("INSERT INTO accounts (id,name,type,created_at,updated_at) VALUES ('a','A','cash','x','x'); INSERT INTO transactions (id,kind,date,amount,account_id,created_at,updated_at) VALUES ('t','expense','2026-10-28',1,'a','x','x');").unwrap();
    let draft_id = id(); let mut input = write(&draft_id, 0);
    input.payload.mode = DraftMode::Edit; input.payload.transaction_id = Some("t".into());
    input.payload.base_transaction = Some(baseline(&conn, "t").unwrap());
    let op = OperationId::generate();
    upsert_draft(&mut conn, op.clone(), &owner("main"), input.clone()).unwrap();
    let mut changed = input.clone(); changed.payload.base_transaction.as_mut().unwrap().revision += 1;
    assert_eq!(upsert_draft(&mut conn, op.clone(), &owner("main"), changed).unwrap_err().code, ErrorCode::OperationIdConflict);
    release_draft(&conn, &owner("main"), &draft_id).unwrap();
    claim_draft(&conn, &owner("quick"), &draft_id).unwrap();
    assert_eq!(upsert_draft(&mut conn, op.clone(), &owner("main"), input.clone()).unwrap_err().code, ErrorCode::DraftOwnershipConflict);
    // Task 2 owns the financial submit; its durable terminal state already
    // prevents even a previously successful save receipt from reopening it.
    conn.execute("UPDATE transaction_drafts SET status='submitted',submitted_transaction_id='posted',revision=2 WHERE id=?1", [&draft_id]).unwrap();
    assert_eq!(upsert_draft(&mut conn, op, &owner("quick"), input).unwrap_err().code, ErrorCode::DraftTerminal);
    assert!(list_drafts(&conn).unwrap().is_empty());
    assert_eq!(get_draft(&conn, &draft_id).unwrap().unwrap().submitted_transaction_id.as_deref(), Some("posted"));
}

#[test]
fn rejects_missing_nullable_fields_in_new_payload_contracts() {
    let mut value = serde_json::to_value(payload()).unwrap();
    value.as_object_mut().unwrap().remove("transactionId");
    assert!(serde_json::from_value::<DraftPayloadV1>(value).is_err());
}

fn assert_nested_snapshot_is_opaque(mutate: impl FnOnce(&mut serde_json::Map<String, serde_json::Value>)) {
    let mut conn = fixture();
    conn.execute_batch("INSERT INTO accounts (id,name,type,created_at,updated_at) VALUES ('a','A','cash','x','x'); INSERT INTO transactions (id,kind,date,amount,account_id,created_at,updated_at) VALUES ('t','expense','2026-10-28',1,'a','x','x');").unwrap();
    let mut input = payload();
    input.mode = DraftMode::Edit;
    input.transaction_id = Some("t".into());
    input.base_transaction = Some(baseline(&conn, "t").unwrap());
    let mut value = serde_json::to_value(&input).unwrap();
    mutate(value["baseTransaction"]["transaction"].as_object_mut().unwrap());
    let raw = format!("  {} \n", serde_json::to_string(&value).unwrap());
    let draft_id = id();
    conn.execute("INSERT INTO transaction_drafts (id,payload,revision,status,created_at,updated_at) VALUES (?1,?2,1,'active','x','x')", [&draft_id, &raw]).unwrap();
    let expected = DraftPayloadEnvelope::Invalid { payload_version: Some(1), raw_payload: raw.clone() };
    assert_eq!(get_draft(&conn, &draft_id).unwrap().unwrap().payload, expected);
    assert_eq!(list_drafts(&conn).unwrap()[0].payload, expected);
    assert_eq!(conn.query_row("SELECT payload FROM transaction_drafts WHERE id=?1", [&draft_id], |row| row.get::<_, String>(0)).unwrap(), raw);
    claim_draft(&conn, &owner("main"), &draft_id).unwrap();
    assert_eq!(upsert_draft(&mut conn, OperationId::generate(), &owner("main"), DraftWrite { id: draft_id, expected_revision: 1, payload: input }).unwrap_err().code, ErrorCode::DraftUnsupported);
    // The draft-only boundary must not change the shared Transaction contract.
    assert!(serde_json::from_value::<notchy_lib::database::Transaction>(value["baseTransaction"]["transaction"].clone()).is_ok());
    assert!(serde_json::from_value::<DraftPayloadV1>(value).is_err());
}

#[test]
fn preserves_nested_snapshot_extra_fields_as_exact_opaque_payloads() {
    assert_nested_snapshot_is_opaque(|transaction| {
        transaction.insert("futureSnapshotField".into(), json!({ "text": "do not lose me" }));
    });
}

#[test]
fn preserves_nested_snapshot_missing_nullable_fields_as_exact_opaque_payloads() {
    for field in ["transfer_account_id", "transfer_pair_id", "refund_of_id", "tag_id", "payee", "description"] {
        assert_nested_snapshot_is_opaque(|transaction| { transaction.remove(field); });
    }
}

// Submit fixtures use independently specified raw input and smallest-unit money.
fn ready(conn: &mut Connection) -> (DraftWrite, DraftSubmit) {
    conn.execute_batch("INSERT OR IGNORE INTO accounts (id,name,type,currency,created_at,updated_at) VALUES ('submit-a','A','cash','VND','x','x'),('submit-b','B','cash','VND','x','x');").unwrap();
    let mut draft = write(&id(), 0);
    draft.payload.surface = DraftSurface::Full;
    draft.payload.amount = "25k".into(); draft.payload.date = "2026-10-28".into();
    draft.payload.account_id = "submit-a".into(); draft.payload.quick_text.clear();
    let input = DraftSubmit {
        id: draft.id.clone(), expected_revision: 1, base_transaction: None,
        transaction: notchy_lib::database::NewTransaction {
            kind: notchy_lib::database::TransactionKind::Expense,
            date: "2026-10-28".into(), amount: 25_000, account_id: "submit-a".into(),
            transfer_account_id: None, refund_of_id: None, tag_id: None, payee: None, description: None,
        },
    };
    (draft, input)
}
fn save_ready(conn: &mut Connection) -> DraftSubmit {
    let (draft, input) = ready(conn);
    upsert_draft(conn, OperationId::generate(), &owner("main"), draft).unwrap();
    input
}
fn edit_ready(conn: &mut Connection) -> DraftSubmit {
    use notchy_lib::database::domains::transactions;
    let (mut draft, mut input) = ready(conn);
    let original = transactions::create_transaction(conn, OperationId::generate(), input.transaction.clone()).unwrap();
    let base = baseline(conn, &original).unwrap();
    draft.payload.mode = DraftMode::Edit; draft.payload.transaction_id = Some(original);
    draft.payload.base_transaction = Some(base.clone()); input.base_transaction = Some(base);
    draft.payload.amount = "30k".into(); input.transaction.amount = 30_000;
    upsert_draft(conn, OperationId::generate(), &owner("main"), draft).unwrap();
    input
}
fn transaction_count(conn: &Connection) -> i64 {
    conn.query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get(0)).unwrap()
}

#[test]
fn submits_once_after_lost_response_and_reopen() {
    let path = std::env::temp_dir().join(format!("draft-submit-{}.sqlite", id()));
    let mut conn = Connection::open(&path).unwrap();
    run_migrations(&mut conn, LATEST_SCHEMA_VERSION, FailurePoint::None).unwrap();
    let input = save_ready(&mut conn); let operation = OperationId::generate();
    let first = submit_draft(&mut conn, operation.clone(), &owner("main"), input.clone()).unwrap();
    assert_eq!(first.revision, 2);
    drop(conn);
    let mut conn = Connection::open(&path).unwrap();
    // Receipt replay must precede ownership and mutable account validation.
    conn.execute("UPDATE accounts SET deleted_at='deleted',currency='USD' WHERE id='submit-a'", []).unwrap();
    let replay = submit_draft(&mut conn, operation.clone(), &owner("restarted"), input.clone()).unwrap();
    assert_eq!(serde_json::to_value(&first).unwrap(), serde_json::to_value(replay).unwrap());
    let transaction_count = transaction_count(&conn);
    assert_eq!(transaction_count, 1);
    let record = get_draft(&conn, &input.id).unwrap().unwrap();
    assert_eq!(record.status, DraftStatus::Submitted);
    assert_eq!(record.submitted_transaction_id, Some(first.transaction_id));
    assert!(list_drafts(&conn).unwrap().is_empty());
    assert_eq!(submit_draft(&mut conn, OperationId::generate(), &owner("main"), input.clone()).unwrap_err().code, ErrorCode::DraftTerminal);
    let mut changed = input; changed.expected_revision = 2;
    assert_eq!(submit_draft(&mut conn, operation, &owner("main"), changed).unwrap_err().code, ErrorCode::OperationIdConflict);
    drop(conn); std::fs::remove_file(path).unwrap();
}

#[test]
fn rolls_back_ledger_when_retirement_fails_and_can_retry() {
    let mut conn = fixture(); let input = save_ready(&mut conn); let operation = OperationId::generate();
    conn.execute_batch("CREATE TEMP TRIGGER fail_retire BEFORE UPDATE OF status ON transaction_drafts WHEN NEW.status='submitted' BEGIN SELECT RAISE(ABORT,'injected retirement failure'); END;").unwrap();
    assert!(submit_draft(&mut conn, operation.clone(), &owner("main"), input.clone()).is_err());
    assert_eq!(transaction_count(&conn), 0);
    assert_eq!(get_draft(&conn, &input.id).unwrap().unwrap().status, DraftStatus::Active);
    assert_eq!(conn.query_row("SELECT COUNT(*) FROM operation_receipts WHERE operation_id=?1", [operation.as_str()], |r| r.get::<_, i64>(0)).unwrap(), 0);
    conn.execute_batch("DROP TRIGGER fail_retire").unwrap();
    submit_draft(&mut conn, operation, &owner("main"), input).unwrap();
    assert_eq!(transaction_count(&conn), 1);
}

#[test]
fn updates_original_atomically_and_blocks_late_autosave() {
    use notchy_lib::database::domains::transactions;
    let mut conn = fixture(); let input = edit_ready(&mut conn);
    let original = input.base_transaction.as_ref().unwrap().transaction.id.clone();
    let result = submit_draft(&mut conn, OperationId::generate(), &owner("main"), input.clone()).unwrap();
    assert_eq!(result.transaction_id, original);
    assert_eq!(transactions::get_transaction(&conn, &original).unwrap().unwrap().amount, 30_000);
    assert_eq!(transaction_count(&conn), 1);
    assert_eq!(upsert_draft(&mut conn, OperationId::generate(), &owner("main"), write(&input.id, 1)).unwrap_err().code, ErrorCode::DraftTerminal);
}

#[test]
fn preserves_edit_input_when_original_changes_changes_back_or_is_deleted() {
    for mutation in ["UPDATE transactions SET amount=2", "UPDATE transactions SET amount=2; UPDATE transactions SET amount=25000", "UPDATE transactions SET deleted_at='gone'", "DELETE FROM transactions"] {
        let mut conn = fixture(); let input = edit_ready(&mut conn);
        let before = get_draft(&conn, &input.id).unwrap().unwrap();
        conn.execute_batch(mutation).unwrap();
        assert_eq!(submit_draft(&mut conn, OperationId::generate(), &owner("main"), input.clone()).unwrap_err().code, ErrorCode::DraftRevisionConflict, "{mutation}");
        let after = get_draft(&conn, &input.id).unwrap().unwrap();
        assert_eq!(before.payload, after.payload); assert_eq!(after.revision, 1); assert_eq!(after.status, DraftStatus::Active);
    }
}

#[test]
fn rejects_submit_that_replaces_the_saved_baseline() {
    let mut conn = fixture(); let mut input = edit_ready(&mut conn);
    let original = input.base_transaction.as_ref().unwrap().transaction.id.clone();
    conn.execute("UPDATE transactions SET amount=1 WHERE id=?1", [&original]).unwrap();
    input.base_transaction = Some(baseline(&conn, &original).unwrap());
    assert_eq!(submit_draft(&mut conn, OperationId::generate(), &owner("main"), input).unwrap_err().code, ErrorCode::DraftRevisionConflict);
}

#[test]
fn rejects_unowned_stale_and_opaque_submit_without_ledger_effects() {
    let mut conn = fixture(); let mut input = save_ready(&mut conn);
    assert_eq!(submit_draft(&mut conn, OperationId::generate(), &owner("quick"), input.clone()).unwrap_err().code, ErrorCode::DraftOwnershipConflict);
    input.expected_revision = 0;
    assert_eq!(submit_draft(&mut conn, OperationId::generate(), &owner("main"), input.clone()).unwrap_err().code, ErrorCode::DraftRevisionConflict);
    input.expected_revision = 1;
    conn.execute("UPDATE transaction_drafts SET payload='{\"version\":99}' WHERE id=?1", [&input.id]).unwrap();
    assert_eq!(submit_draft(&mut conn, OperationId::generate(), &owner("main"), input).unwrap_err().code, ErrorCode::DraftUnsupported);
    assert_eq!(transaction_count(&conn), 0);
}

#[test]
fn rejects_submitted_fields_that_disagree_with_saved_raw_input() {
    for field in ["amount", "date", "account", "kind", "payee", "description", "tag", "refund", "destination"] {
        let mut conn = fixture(); let mut input = save_ready(&mut conn);
        match field {
            "amount" => input.transaction.amount = 25001,
            "date" => input.transaction.date = "2026-10-27".into(),
            "account" => input.transaction.account_id = "submit-b".into(),
            "kind" => input.transaction.kind = notchy_lib::database::TransactionKind::Income,
            "payee" => input.transaction.payee = Some("other".into()),
            "description" => input.transaction.description = Some("other".into()),
            "tag" => input.transaction.tag_id = Some("other".into()),
            "refund" => input.transaction.refund_of_id = Some("other".into()),
            _ => input.transaction.transfer_account_id = Some("submit-b".into()),
        }
        assert!(submit_draft(&mut conn, OperationId::generate(), &owner("main"), input).is_err(), "{field}");
        assert_eq!(transaction_count(&conn), 0, "{field}");
    }
}

#[test]
fn validates_raw_amount_locale_currency_and_calendar_date() {
    for (raw, locale, currency, amount, date, valid) in [
        ("1,5tr", "vi", "VND", 1_500_000, "2026-10-28", true),
        ("1.500.000", "vi", "VND", 1_500_000, "2026-10-28", true),
        ("(2+3)*10/4", "en", "USD", 1250, "2026-10-28", true),
        ("1.005", "en", "USD", 101, "2026-10-28", true),
        ("1..5tr", "vi", "VND", 15, "2026-10-28", false),
        ("25k", "fr", "VND", 25_000, "2026-10-28", false),
        ("25k", "vi", "UNKNOWN", 25_000, "2026-10-28", false),
        ("25k", "vi", "VND", 25_000, "2026-02-30", false),
        ("25k", "vi", "VND", 25_000, "", false),
    ] {
        let mut conn = fixture(); let (mut draft, mut input) = ready(&mut conn);
        draft.payload.amount = raw.into(); draft.payload.parsing_locale = locale.into();
        draft.payload.currency = currency.into(); draft.payload.date = date.into();
        input.transaction.amount = amount; input.transaction.date = date.into();
        conn.execute("UPDATE accounts SET currency=?1 WHERE id='submit-a'", [currency]).unwrap();
        notchy_lib::database::domains::meta::set_meta(&conn, "currency", currency).unwrap();
        upsert_draft(&mut conn, OperationId::generate(), &owner("main"), draft).unwrap();
        let result = submit_draft(&mut conn, OperationId::generate(), &owner("main"), input);
        assert_eq!(result.is_ok(), valid, "{raw} {locale} {currency} {date}: {result:?}");
        assert_eq!(transaction_count(&conn), if valid { 1 } else { 0 });
    }
}

#[test]
fn rejects_changed_profile_or_account_currency_without_reinterpreting_raw_input() {
    for change in ["INSERT INTO app_meta (key,value) VALUES ('currency','USD')", "UPDATE accounts SET currency='USD' WHERE id='submit-a'"] {
        let mut conn = fixture(); let input = save_ready(&mut conn);
        conn.execute_batch(change).unwrap();
        assert_eq!(submit_draft(&mut conn, OperationId::generate(), &owner("main"), input.clone()).unwrap_err().code, ErrorCode::InvalidInput);
        assert_eq!(transaction_count(&conn), 0);
        assert_eq!(get_draft(&conn, &input.id).unwrap().unwrap().status, DraftStatus::Active);
    }
}

#[test]
fn rolls_back_edit_when_retirement_fails() {
    let mut conn = fixture(); let input = edit_ready(&mut conn);
    let original = input.base_transaction.as_ref().unwrap().clone();
    conn.execute_batch("CREATE TEMP TRIGGER fail_edit_retire BEFORE UPDATE OF status ON transaction_drafts WHEN NEW.status='submitted' BEGIN SELECT RAISE(ABORT,'injected'); END;").unwrap();
    assert!(submit_draft(&mut conn, OperationId::generate(), &owner("main"), input.clone()).is_err());
    assert_eq!(baseline(&conn, &original.transaction.id).unwrap(), original);
    assert_eq!(get_draft(&conn, &input.id).unwrap().unwrap().status, DraftStatus::Active);
}

#[tokio::test]
async fn replays_submitted_result_after_restore_into_new_profile() {
    use notchy_lib::profiles::{coordinator::ProfileCoordinator, paths::ProfilePaths, types::OperationContext};
    let root = std::env::temp_dir().join(format!("draft-submit-restore-{}", id()));
    let coordinator = ProfileCoordinator::open(ProfilePaths::new(root.join("config"), root.join("data"))).unwrap();
    let context = || OperationContext { operation_id: id(), transition_token: None };
    let source = coordinator.create("Submit Source", &context()).await.unwrap();
    let session = coordinator.activate(&source.id).await.unwrap();
    let (input, operation, first) = coordinator.with_session(&session, |state| {
        let conn = state.connection_mut()?; let input = save_ready(conn); let operation = OperationId::generate();
        let first = submit_draft(conn, operation.clone(), &owner("main"), input.clone())?;
        Ok((input, operation, first))
    }).await.unwrap();
    let export = root.join("submitted.sqlite"); coordinator.export_backup(&source.id, &export).await.unwrap();
    let preview = coordinator.inspect_restore(&export).await.unwrap();
    let restored = coordinator.restore(&preview.token, "Submit Restored", &context()).await.unwrap();
    let session = coordinator.activate(&restored.id).await.unwrap();
    let replay = coordinator.with_session(&session, move |state| {
        let conn = state.connection_mut()?;
        let replay = submit_draft(conn, operation, &owner("quick"), input)?;
        assert_eq!(transaction_count(conn), 1);
        Ok(replay)
    }).await.unwrap();
    assert_eq!(serde_json::to_value(replay).unwrap(), serde_json::to_value(first).unwrap());
}

#[test]
fn uses_shared_canonical_draft_amount_fixtures_without_float_artifacts() {
    let cases: Vec<serde_json::Value> = serde_json::from_str(include_str!("../../src/tests/fixtures/draft-amount-cases.json")).unwrap();
    assert_eq!(cases.len(), 28);
    for case in cases {
        let mut conn = fixture(); let (mut draft, mut input) = ready(&mut conn);
        let raw = case["raw"].as_str().unwrap(); let locale = case["locale"].as_str().unwrap(); let currency = case["currency"].as_str().unwrap();
        let expected = case["minorUnits"].as_i64();
        draft.payload.amount = raw.into(); draft.payload.parsing_locale = locale.into(); draft.payload.currency = currency.into();
        input.transaction.amount = expected.unwrap_or(1);
        conn.execute("UPDATE accounts SET currency=?1 WHERE id='submit-a'", [currency]).unwrap();
        notchy_lib::database::domains::meta::set_meta(&conn, "currency", currency).unwrap();
        upsert_draft(&mut conn, OperationId::generate(), &owner("main"), draft).unwrap();
        let result = submit_draft(&mut conn, OperationId::generate(), &owner("main"), input);
        assert_eq!(result.is_ok(), expected.is_some(), "{case}: {result:?}");
        assert_eq!(transaction_count(&conn), if expected.is_some() { 1 } else { 0 });
    }
}

#[test]
fn bounds_draft_amount_input_and_recursion_without_losing_payload() {
    for raw in [" ".repeat(512) + "1", format!("{}1{}", "(".repeat(33), ")".repeat(33)), "+".repeat(33) + "1"] {
        let mut conn = fixture(); let (mut draft, mut input) = ready(&mut conn);
        input.transaction.amount = 1;
        draft.payload.amount = raw; let expected = draft.payload.clone();
        upsert_draft(&mut conn, OperationId::generate(), &owner("main"), draft).unwrap();
        assert!(submit_draft(&mut conn, OperationId::generate(), &owner("main"), input.clone()).is_err());
        assert_eq!(get_draft(&conn, &input.id).unwrap().unwrap().payload, DraftPayloadEnvelope::Supported { payload_version: 1, payload: expected });
        assert_eq!(transaction_count(&conn), 0);
    }
}

#[test]
fn submits_transfer_as_one_ledger_effect_with_both_balance_sides() {
    use notchy_lib::database::{TransactionKind, domains::accounts};
    let mut conn = fixture(); let (mut draft, mut input) = ready(&mut conn);
    draft.payload.surface = DraftSurface::Quick; draft.payload.quick_text = "raw capture retained".into();
    draft.payload.kind = "transfer".into(); draft.payload.transfer_account_id = "submit-b".into();
    input.transaction.kind = TransactionKind::Transfer; input.transaction.transfer_account_id = Some("submit-b".into());
    upsert_draft(&mut conn, OperationId::generate(), &owner("main"), draft).unwrap();
    let operation = OperationId::generate();
    submit_draft(&mut conn, operation.clone(), &owner("main"), input.clone()).unwrap();
    submit_draft(&mut conn, operation, &owner("quick"), input).unwrap();
    assert_eq!(transaction_count(&conn), 1);
    assert_eq!(accounts::get_balance(&conn, "submit-a", "2026-10-28").unwrap(), -25_000);
    assert_eq!(accounts::get_balance(&conn, "submit-b", "2026-10-28").unwrap(), 25_000);
}

#[test]
fn rejects_edit_source_account_and_refund_link_changes_without_losing_input() {
    for change in ["account", "refund"] {
        let mut conn = fixture(); let mut input = edit_ready(&mut conn);
        let mut proposed = match get_draft(&conn, &input.id).unwrap().unwrap().payload {
            DraftPayloadEnvelope::Supported { payload, .. } => payload, _ => unreachable!(),
        };
        if change == "account" {
            proposed.account_id = "submit-b".into(); input.transaction.account_id = "submit-b".into();
        } else {
            proposed.kind = "refund".into(); proposed.refund_of_id = input.base_transaction.as_ref().unwrap().transaction.id.clone();
            input.transaction.kind = notchy_lib::database::TransactionKind::Refund; input.transaction.refund_of_id = Some(proposed.refund_of_id.clone());
        }
        upsert_draft(&mut conn, OperationId::generate(), &owner("main"), DraftWrite { id: input.id.clone(), expected_revision: 1, payload: proposed.clone() }).unwrap();
        input.expected_revision = 2;
        assert_eq!(submit_draft(&mut conn, OperationId::generate(), &owner("main"), input.clone()).unwrap_err().code, ErrorCode::InvalidInput);
        assert_eq!(transaction_count(&conn), 1);
        assert_eq!(baseline(&conn, &input.base_transaction.as_ref().unwrap().transaction.id).unwrap(), input.base_transaction.unwrap());
        let after = get_draft(&conn, &input.id).unwrap().unwrap();
        assert_eq!(after.status, DraftStatus::Active);
        assert_eq!(after.payload, DraftPayloadEnvelope::Supported { payload_version: 1, payload: proposed });
    }
}

fn preserves_rejected_linked_refund_conversion(kind: notchy_lib::database::TransactionKind) {
    use notchy_lib::database::{TransactionKind, domains::transactions};
    let mut conn = fixture(); let (mut draft, mut input) = ready(&mut conn);
    let expense = transactions::create_transaction(&mut conn, OperationId::generate(), input.transaction.clone()).unwrap();
    let mut refund_input = input.transaction.clone();
    refund_input.kind = TransactionKind::Refund; refund_input.refund_of_id = Some(expense.clone());
    let refund = transactions::create_transaction(&mut conn, OperationId::generate(), refund_input).unwrap();
    let original = baseline(&conn, &refund).unwrap();
    let original_expense = baseline(&conn, &expense).unwrap();
    draft.payload.mode = DraftMode::Edit; draft.payload.transaction_id = Some(refund.clone());
    draft.payload.base_transaction = Some(original.clone()); draft.payload.kind = kind.as_str().into();
    draft.payload.refund_of_id = expense.clone(); input.base_transaction = Some(original.clone());
    input.transaction.kind = kind; input.transaction.refund_of_id = Some(expense);
    upsert_draft(&mut conn, OperationId::generate(), &owner("main"), draft).unwrap();
    let before = serde_json::to_value(get_draft(&conn, &input.id).unwrap().unwrap()).unwrap();
    let raw_before: String = conn.query_row("SELECT payload FROM transaction_drafts WHERE id=?1", [&input.id], |r| r.get(0)).unwrap();
    let operation = OperationId::generate();
    // The released schema and ordinary update path reject non-refund rows that
    // retain this link. Rejection must preserve the proposed editor input too.
    for _ in 0..2 {
        let failure = submit_draft(&mut conn, operation.clone(), &owner("main"), input.clone()).unwrap_err();
        assert_eq!(failure.code, ErrorCode::InvalidInput);
        let after = get_draft(&conn, &input.id).unwrap().unwrap();
        assert_eq!(after.status, DraftStatus::Active);
        assert_eq!(serde_json::to_value(after).unwrap(), before);
        let raw_after: String = conn.query_row("SELECT payload FROM transaction_drafts WHERE id=?1", [&input.id], |r| r.get(0)).unwrap();
        assert_eq!(raw_after, raw_before);
        assert_eq!(baseline(&conn, &refund).unwrap(), original);
        assert_eq!(baseline(&conn, &original_expense.transaction.id).unwrap(), original_expense);
        assert_eq!(transaction_count(&conn), 2);
        assert_eq!(conn.query_row("SELECT COUNT(*) FROM operation_receipts WHERE operation_id=?1", [operation.as_str()], |r| r.get::<_, i64>(0)).unwrap(), 0);
    }
}

#[test]
fn preserves_raw_draft_and_ledger_when_linked_refund_to_expense_is_rejected() {
    preserves_rejected_linked_refund_conversion(notchy_lib::database::TransactionKind::Expense);
}

#[test]
fn preserves_raw_draft_and_ledger_when_linked_refund_to_income_is_rejected() {
    preserves_rejected_linked_refund_conversion(notchy_lib::database::TransactionKind::Income);
}

// Version-2 forecast links (spending forecast Task 9).
fn forecast_links(obligation: Option<&str>, reserve: Option<&str>, allocated: &str) -> DraftForecastLinks {
    serde_json::from_value(json!({ "obligationId": obligation, "reserveId": reserve, "allocatedAmount": allocated, "treatment": "ordinary" })).unwrap()
}
fn forecast_ready(conn: &mut Connection) -> (DraftWrite, DraftSubmit) {
    use notchy_lib::database::domains::forecast::{mutate_forecast, ForecastMutation};
    use notchy_lib::database::types::IsoDate;
    let (draft, input) = ready(conn);
    let today = IsoDate::parse("2026-10-28").unwrap();
    for (kind, payload) in [
        ("save-settings", json!({ "selectedAccountIds": ["submit-a"], "buffer": 0 })),
        ("save-obligation", json!({ "id": "01JB000000000000000000B111", "name": "Rent", "kind": "expense", "accountId": "submit-a",
            "transferAccountId": null, "amount": 100_000, "dueDate": "2026-10-30", "bucketId": "bucket_essentials", "treatment": "ordinary" })),
        ("save-reserve", json!({ "id": "01JB000000000000000000RES1", "name": "Repairs", "accountId": "submit-a", "bucketId": null, "amount": 50_000 })),
    ] {
        let revision: i64 = conn.query_row("SELECT content_revision FROM forecast_settings", [], |r| r.get(0)).unwrap();
        let input: ForecastMutation = serde_json::from_value(json!({ "expectedRevision": revision, "kind": kind, "payload": payload })).unwrap();
        mutate_forecast(conn, OperationId::generate(), &today, input).unwrap();
    }
    (draft, input)
}

#[test]
fn version_two_links_round_trip_and_version_one_stays_unlinked() {
    let mut conn = fixture();
    let (mut draft, _) = ready(&mut conn);
    let plain_id = draft.id.clone();
    upsert_draft(&mut conn, OperationId::generate(), &owner("main"), draft.clone()).unwrap();
    let raw: String = conn.query_row("SELECT payload FROM transaction_drafts WHERE id=?1", [&plain_id], |r| r.get(0)).unwrap();
    assert!(!raw.contains("forecastLinks"));
    draft.id = id();
    draft.payload.version = 2;
    assert_eq!(upsert_draft(&mut conn, OperationId::generate(), &owner("main"), draft.clone()).unwrap_err().code, ErrorCode::InvalidInput);
    draft.payload.forecast_links = Some(forecast_links(None, Some("01JB000000000000000000RES1"), "10k"));
    let saved = upsert_draft(&mut conn, OperationId::generate(), &owner("main"), draft.clone()).unwrap();
    assert!(matches!(saved.payload, DraftPayloadEnvelope::Supported { payload_version: 2, .. }));
    conn.execute("UPDATE transaction_drafts SET payload=json_set(payload,'$.version',1) WHERE id=?1", [&draft.id]).unwrap();
    assert!(matches!(get_draft(&conn, &draft.id).unwrap().unwrap().payload, DraftPayloadEnvelope::Invalid { .. }));
}

#[test]
fn submit_applies_saved_links_atomically() {
    let mut conn = fixture();
    let (mut draft, input) = forecast_ready(&mut conn);
    draft.payload.version = 2;
    draft.payload.forecast_links = Some(forecast_links(Some("01JB000000000000000000B111"), None, ""));
    upsert_draft(&mut conn, OperationId::generate(), &owner("main"), draft).unwrap();
    let paid = submit_draft(&mut conn, OperationId::generate(), &owner("main"), input).unwrap();
    let settled: i64 = conn.query_row("SELECT amount FROM obligation_settlements WHERE transaction_id=?1", [&paid.transaction_id], |r| r.get(0)).unwrap();
    assert_eq!(settled, 25_000);

    let (mut draft, input) = ready(&mut conn);
    draft.payload.version = 2;
    draft.payload.forecast_links = Some(forecast_links(None, Some("01JB000000000000000000RES1"), "10k"));
    upsert_draft(&mut conn, OperationId::generate(), &owner("main"), draft).unwrap();
    let funded = submit_draft(&mut conn, OperationId::generate(), &owner("main"), input).unwrap();
    let allocated: i64 = conn.query_row("SELECT amount FROM reserve_allocations WHERE transaction_id=?1", [&funded.transaction_id], |r| r.get(0)).unwrap();
    assert_eq!(allocated, 10_000);

    let before = transaction_count(&conn);
    let (mut draft, input) = ready(&mut conn);
    draft.payload.version = 2;
    draft.payload.forecast_links = Some(forecast_links(None, Some("01JB000000000000000000RES1"), "26k"));
    upsert_draft(&mut conn, OperationId::generate(), &owner("main"), draft.clone()).unwrap();
    assert_eq!(submit_draft(&mut conn, OperationId::generate(), &owner("main"), input).unwrap_err().code, ErrorCode::InvalidInput);
    assert_eq!(transaction_count(&conn), before);
    assert_eq!(get_draft(&conn, &draft.id).unwrap().unwrap().status, DraftStatus::Active);
}

#[test]
fn submit_settles_only_what_the_bill_still_needs() {
    let mut conn = fixture();
    let (mut draft, mut input) = forecast_ready(&mut conn);
    draft.payload.version = 2;
    draft.payload.amount = "120k".into();
    input.transaction.amount = 120_000;
    draft.payload.forecast_links = Some(forecast_links(Some("01JB000000000000000000B111"), None, ""));
    upsert_draft(&mut conn, OperationId::generate(), &owner("main"), draft).unwrap();
    let paid = submit_draft(&mut conn, OperationId::generate(), &owner("main"), input).unwrap();
    let settled: i64 = conn.query_row("SELECT amount FROM obligation_settlements WHERE transaction_id=?1", [&paid.transaction_id], |r| r.get(0)).unwrap();
    assert_eq!(settled, 100_000);
}

#[test]
fn submit_records_an_exceptional_expense() {
    let mut conn = fixture();
    let (mut draft, input) = forecast_ready(&mut conn);
    draft.payload.version = 2;
    let mut links = forecast_links(None, None, "");
    links.treatment = DraftTreatment::Exceptional;
    draft.payload.forecast_links = Some(links);
    upsert_draft(&mut conn, OperationId::generate(), &owner("main"), draft).unwrap();
    let paid = submit_draft(&mut conn, OperationId::generate(), &owner("main"), input).unwrap();
    let marked: i64 = conn.query_row("SELECT COUNT(*) FROM forecast_exceptional_transactions WHERE transaction_id=?1", [&paid.transaction_id], |r| r.get(0)).unwrap();
    assert_eq!(marked, 1);
}
#[test]
fn an_unknown_stored_draft_status_is_an_error_not_discarded() {
    let mut conn = fixture();
    let draft_id = id();
    upsert_draft(&mut conn, OperationId::generate(), &owner("main"), write(&draft_id, 0)).unwrap();
    conn.pragma_update(None, "ignore_check_constraints", "ON").unwrap();
    conn.execute("UPDATE transaction_drafts SET status = 'bogus'", []).unwrap();
    conn.pragma_update(None, "ignore_check_constraints", "OFF").unwrap();

    assert_eq!(get_draft(&conn, &draft_id).unwrap_err().code, ErrorCode::DatabaseCorrupt);
}
