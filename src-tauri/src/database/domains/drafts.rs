//! Durable editor input. Ledger effects are deliberately separate from autosave.
//! Claims are connection-local: profile managers serialize both windows on one
//! connection, while reopening/restoring a profile starts without inherited owners.
use std::sync::OnceLock;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use crate::database::{DbError, DbResult, ErrorCode, OperationId};
use crate::database::error::{map_sqlite_error, unknown_discriminator};
use crate::database::migrations::now_iso_utc;
use crate::database::receipt::run_idempotent;
use crate::database::types::{IsoDate, NewTransaction, Patch, Transaction, TransactionKind, TransactionPatch};

pub mod amount;

// Distinguish an explicit null from a missing contract field at the IPC boundary.
fn required_nullable<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer)
}

// Draft snapshots are versioned input. The shared Transaction DTO deliberately
// accepts older callers, so enforce the complete v1 shape only at this boundary.
fn draft_transaction<'de, D>(deserializer: D) -> Result<Transaction, D::Error>
where
    D: serde::Deserializer<'de>,
{
    const FIELDS: &[&str] = &[
        "id", "kind", "date", "amount", "account_id", "transfer_account_id",
        "transfer_pair_id", "refund_of_id", "tag_id", "payee", "description",
        "created_at", "updated_at",
    ];
    let value = serde_json::Value::deserialize(deserializer)?;
    let complete = value.as_object().is_some_and(|object| {
        object.len() == FIELDS.len() && FIELDS.iter().all(|field| object.contains_key(*field))
    });
    if !complete {
        return Err(serde::de::Error::custom("invalid draft transaction snapshot shape"));
    }
    serde_json::from_value(value)
        .map_err(|_| serde::de::Error::custom("invalid draft transaction snapshot"))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DraftBaseline {
    #[serde(deserialize_with = "draft_transaction")]
    pub transaction: Transaction,
    pub revision: i64,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum DraftSurface {
    Full,
    Quick,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum DraftMode {
    New,
    Edit,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum DraftTreatment {
    Ordinary,
    Exceptional,
}
/// Version-2 forecast links: chosen deliberately by the user, never inferred.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DraftForecastLinks {
    #[serde(deserialize_with = "required_nullable")]
    pub obligation_id: Option<String>,
    #[serde(deserialize_with = "required_nullable")]
    pub reserve_id: Option<String>,
    /// Raw editor input, parsed like `amount`; empty when no reserve is linked.
    pub allocated_amount: String,
    pub treatment: DraftTreatment,
}
/// Versions 1 and 2 share every field; version 2 adds `forecastLinks`, and a
/// version-1 payload round-trips without gaining that field.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DraftPayloadV1 {
    #[ts(type = "1 | 2")]
    pub version: u8,
    pub surface: DraftSurface,
    pub mode: DraftMode,
    #[serde(deserialize_with = "required_nullable")]
    pub transaction_id: Option<String>,
    #[serde(deserialize_with = "required_nullable")]
    pub base_transaction: Option<DraftBaseline>,
    pub kind: String,
    pub amount: String,
    pub date: String,
    pub account_id: String,
    pub transfer_account_id: String,
    pub refund_of_id: String,
    pub tag_id: String,
    pub payee: String,
    pub description: String,
    pub quick_text: String,
    pub parsing_locale: String,
    pub currency: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub forecast_links: Option<DraftForecastLinks>,
}
impl DraftPayloadV1 {
    fn version_matches_links(&self) -> bool {
        matches!((self.version, &self.forecast_links), (1, None) | (2, Some(_)))
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "decoding", rename_all = "lowercase", rename_all_fields = "camelCase")]
// The variant mirrors the browser ts-rs contract field-for-field; boxing the
// payload would change no wire fidelity and only churn every test constructor.
#[allow(clippy::large_enum_variant)]
pub enum DraftPayloadEnvelope {
    Supported { #[ts(type = "1 | 2")] payload_version: u8, payload: DraftPayloadV1 },
    Unsupported { payload_version: Option<i64>, raw_payload: String },
    Invalid { payload_version: Option<i64>, raw_payload: String },
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum DraftStatus {
    Active,
    Submitted,
    Discarded,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DraftRecord {
    pub id: String,
    pub revision: i64,
    pub status: DraftStatus,
    pub created_at: String,
    pub updated_at: String,
    pub submitted_transaction_id: Option<String>,
    #[serde(flatten)]
    pub payload: DraftPayloadEnvelope,
}
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DraftWrite {
    pub id: String,
    pub expected_revision: i64,
    pub payload: DraftPayloadV1,
}
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DraftSubmit {
    pub id: String, pub expected_revision: i64, pub transaction: NewTransaction,
    pub base_transaction: Option<DraftBaseline>,
}
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DraftSubmitResult { pub draft_id: String, pub transaction_id: String, pub revision: i64 }

/// Internal authorization context, never deserialized from an IPC request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DraftOwner {
    pub process_id: String,
    pub window_label: String,
}
impl DraftOwner {
    /// Future command wrappers call this under ProfileCoordinator::with_session.
    /// A process-incarnation ULID (not an OS PID) prevents reuse after restart.
    pub fn from_webview<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) -> Self {
        static INCARNATION: OnceLock<String> = OnceLock::new();
        Self {
            process_id: INCARNATION.get_or_init(|| OperationId::generate().as_str().to_owned()).clone(),
            window_label: window.label().to_owned(),
        }
    }
}
fn error(code: ErrorCode) -> DbError { DbError::new(code) }
fn decode(raw: String) -> DraftPayloadEnvelope {
    let value = serde_json::from_str::<serde_json::Value>(&raw).ok();
    let version = value.as_ref().and_then(|v| v.get("version")).and_then(|v| v.as_i64());
    if version.is_some_and(|v| v != 1 && v != 2) {
        return DraftPayloadEnvelope::Unsupported { payload_version: version, raw_payload: raw };
    }
    // Nullable contract fields must still be present. Unknown fields are invalid,
    // so newer input cannot silently lose fields through a v1 autosave.
    let complete = value.as_ref().is_some_and(|v| v.get("transactionId").is_some() && v.get("baseTransaction").is_some());
    if matches!(version, Some(1 | 2)) && complete {
        if let Ok(payload) = serde_json::from_str::<DraftPayloadV1>(&raw) {
            if payload.version_matches_links() {
                return DraftPayloadEnvelope::Supported { payload_version: payload.version, payload };
            }
        }
    }
    DraftPayloadEnvelope::Invalid { payload_version: version, raw_payload: raw }
}
fn row_to_draft(row: &rusqlite::Row<'_>) -> rusqlite::Result<DraftRecord> {
    let status: String = row.get(3)?;
    let status = match status.as_str() {
        "active" => DraftStatus::Active,
        "submitted" => DraftStatus::Submitted,
        "discarded" => DraftStatus::Discarded,
        _ => return Err(unknown_discriminator(3)),
    };
    Ok(DraftRecord {
        id: row.get(0)?, payload: decode(row.get(1)?), revision: row.get(2)?,
        status,
        created_at: row.get(4)?, updated_at: row.get(5)?, submitted_transaction_id: row.get(6)?,
    })
}
const SELECT_DRAFT: &str = "SELECT id,payload,revision,status,created_at,updated_at,submitted_transaction_id FROM transaction_drafts";
pub fn list_drafts(conn: &Connection) -> DbResult<Vec<DraftRecord>> {
    let mut stmt = conn.prepare(&format!("{SELECT_DRAFT} WHERE status='active' ORDER BY updated_at DESC,id")).map_err(map_sqlite_error)?;
    let records = stmt.query_map([], row_to_draft).map_err(map_sqlite_error)?.collect::<rusqlite::Result<_>>().map_err(map_sqlite_error);
    records
}
pub fn get_draft(conn: &Connection, id: &str) -> DbResult<Option<DraftRecord>> {
    conn.query_row(&format!("{SELECT_DRAFT} WHERE id=?1"), [id], row_to_draft).optional().map_err(map_sqlite_error)
}
/// One SELECT observes transaction data and its trigger-maintained revision in
/// the same SQLite read snapshot, with no nested transaction needed at submit.
pub fn baseline(conn: &Connection, transaction_id: &str) -> DbResult<DraftBaseline> {
    conn.query_row("SELECT t.id,t.kind,t.date,t.amount,t.account_id,t.transfer_account_id,t.transfer_pair_id,
        t.refund_of_id,t.tag_id,t.payee,t.description,t.created_at,t.updated_at,v.revision
        FROM transactions t JOIN transaction_edit_versions v ON v.transaction_id=t.id
        WHERE t.id=?1 AND t.deleted_at IS NULL", [transaction_id], |row| {
            Ok(DraftBaseline { transaction: super::transactions::row_to_transaction(row)?, revision: row.get(13)? })
        }).optional().map_err(map_sqlite_error)?.ok_or_else(|| error(ErrorCode::InvalidInput))
}
fn init_claims(conn: &Connection) -> DbResult<()> {
    conn.execute_batch("CREATE TEMP TABLE IF NOT EXISTS draft_claims (
        draft_id TEXT PRIMARY KEY, process_id TEXT NOT NULL, window_label TEXT NOT NULL)").map_err(map_sqlite_error)
}
fn claimed_owner(conn: &Connection, id: &str) -> DbResult<Option<DraftOwner>> {
    init_claims(conn)?;
    conn.query_row("SELECT process_id,window_label FROM temp.draft_claims WHERE draft_id=?1", [id], |row| {
        Ok(DraftOwner { process_id: row.get(0)?, window_label: row.get(1)? })
    }).optional().map_err(map_sqlite_error)
}
pub(crate) fn require_owner(conn: &Connection, owner: &DraftOwner, id: &str) -> DbResult<()> {
    if claimed_owner(conn, id)?.as_ref() != Some(owner) { return Err(error(ErrorCode::DraftOwnershipConflict)); }
    Ok(())
}
pub(crate) fn require_active(record: &DraftRecord) -> DbResult<()> {
    if record.status != DraftStatus::Active { return Err(error(ErrorCode::DraftTerminal)); }
    Ok(())
}
fn put_claim(conn: &Connection, owner: &DraftOwner, id: &str) -> DbResult<()> {
    conn.execute("INSERT INTO temp.draft_claims (draft_id,process_id,window_label) VALUES (?1,?2,?3)", params![id,owner.process_id,owner.window_label]).map_err(map_sqlite_error)?;
    Ok(())
}
pub fn claim_draft(conn: &Connection, owner: &DraftOwner, id: &str) -> DbResult<DraftRecord> {
    let record = get_draft(conn, id)?.ok_or_else(|| error(ErrorCode::InvalidInput))?;
    require_active(&record)?;
    match claimed_owner(conn, id)? {
        Some(current) if current != *owner => return Err(error(ErrorCode::DraftOwnershipConflict)),
        Some(_) => {},
        None => put_claim(conn, owner, id)?,
    }
    Ok(record)
}
pub fn release_draft(conn: &Connection, owner: &DraftOwner, id: &str) -> DbResult<()> {
    require_owner(conn, owner, id)?;
    conn.execute("DELETE FROM temp.draft_claims WHERE draft_id=?1", [id]).map_err(map_sqlite_error)?;
    Ok(())
}
pub fn upsert_draft(conn: &mut Connection, op_id: OperationId, owner: &DraftOwner, input: DraftWrite) -> DbResult<DraftRecord> {
    OperationId::parse(&input.id).map_err(DbError::new)?;
    if !input.payload.version_matches_links() || !(0..9_007_199_254_740_991).contains(&input.expected_revision) {
        return Err(error(ErrorCode::InvalidInput));
    }
    init_claims(conn)?;
    // Authorization also runs before receipt replay: a delayed request from an
    // old window cannot recover an obsolete active result after release/retire.
    if let Some(record) = get_draft(conn, &input.id)? { require_active(&record)?; require_owner(conn, owner, &input.id)?; }
    run_idempotent(conn, op_id, "upsert_draft", &input, |tx| {
        let existing = get_draft(tx, &input.id)?;
        if let Some(record) = &existing {
            require_active(record)?; require_owner(tx, owner, &input.id)?;
            if !matches!(record.payload, DraftPayloadEnvelope::Supported { .. }) { return Err(error(ErrorCode::DraftUnsupported)); }
        }
        if existing.as_ref().map_or(0, |r| r.revision) != input.expected_revision { return Err(error(ErrorCode::DraftRevisionConflict)); }
        let raw = serde_json::to_string(&input.payload).map_err(|_| error(ErrorCode::InvalidInput))?;
        let baseline = input.payload.base_transaction.as_ref().map(serde_json::to_string).transpose().map_err(|_| error(ErrorCode::InvalidInput))?;
        let now = now_iso_utc();
        if existing.is_some() {
            tx.execute("UPDATE transaction_drafts SET payload=?2,revision=revision+1,updated_at=?3,base_transaction=?4 WHERE id=?1", params![input.id,raw,now,baseline]).map_err(map_sqlite_error)?;
        } else {
            tx.execute("INSERT INTO transaction_drafts (id,payload,revision,status,created_at,updated_at,base_transaction) VALUES (?1,?2,1,'active',?3,?3,?4)", params![input.id,raw,now,baseline]).map_err(map_sqlite_error)?;
            put_claim(tx, owner, &input.id)?;
        }
        get_draft(tx, &input.id)?.ok_or_else(|| error(ErrorCode::DatabaseCorrupt))
    })
}
pub fn discard_draft(conn: &mut Connection, op_id: OperationId, owner: &DraftOwner, id: &str, expected_revision: i64) -> DbResult<()> {
    let record = get_draft(conn, id)?.ok_or_else(|| error(ErrorCode::InvalidInput))?;
    require_owner(conn, owner, id)?;
    // Receipt replay is allowed for the same discard; the closure rejects every
    // new mutation of a terminal record, including a second discard operation.
    run_idempotent(conn, op_id, "discard_draft", &(id,expected_revision), |tx| {
        require_active(&record)?;
        if record.revision != expected_revision { return Err(error(ErrorCode::DraftRevisionConflict)); }
        tx.execute("UPDATE transaction_drafts SET status='discarded',revision=revision+1,updated_at=?2 WHERE id=?1", params![id,now_iso_utc()]).map_err(map_sqlite_error)?;
        Ok(())
    })
}


/// Commit the ledger effect, terminal draft result, and receipt together.
/// Replay must be first: reopened/restored profiles have no runtime owner and
/// accounts/settings may have changed since the successful commit.
pub fn submit_draft(conn: &mut Connection, op_id: OperationId, owner: &DraftOwner, input: DraftSubmit) -> DbResult<DraftSubmitResult> {
    let submit_operation_id = op_id.as_str().to_owned();
    run_idempotent(conn, op_id, "submit_draft", &input, |tx| {
        OperationId::parse(&input.id).map_err(DbError::new)?;
        let record = get_draft(tx, &input.id)?.ok_or_else(|| error(ErrorCode::InvalidInput))?;
        require_active(&record)?;
        require_owner(tx, owner, &input.id)?;
        if record.revision != input.expected_revision || !(1..9_007_199_254_740_991).contains(&record.revision) {
            return Err(error(ErrorCode::DraftRevisionConflict));
        }
        let DraftPayloadEnvelope::Supported { payload, .. } = &record.payload else {
            return Err(error(ErrorCode::DraftUnsupported));
        };
        if payload.base_transaction != input.base_transaction {
            return Err(error(ErrorCode::DraftRevisionConflict));
        }
        // Baseline belongs to the saved editor input; callers cannot replace it
        // with a newer snapshot while keeping the proposed changes unchanged.
        let original = match payload.mode {
            DraftMode::New => {
                if payload.transaction_id.is_some() || payload.base_transaction.is_some() {
                    return Err(error(ErrorCode::InvalidInput));
                }
                None
            }
            DraftMode::Edit => {
                let saved = payload.base_transaction.as_ref().ok_or_else(|| error(ErrorCode::InvalidInput))?;
                if payload.transaction_id.as_deref() != Some(&saved.transaction.id) {
                    return Err(error(ErrorCode::InvalidInput));
                }
                let current = baseline(tx, &saved.transaction.id).map_err(|failure| {
                    if failure.code == ErrorCode::InvalidInput { error(ErrorCode::DraftRevisionConflict) } else { failure }
                })?;
                if current != *saved { return Err(error(ErrorCode::DraftRevisionConflict)); }
                Some(&saved.transaction)
            }
        };
        validate_submit(tx, payload, &input.transaction)?;
        let transaction_id = if let Some(original) = original {
            // Existing edit UI cannot change the source account or refund link.
            // Converting to transfer already clears a refund link in the helper.
            if input.transaction.account_id != original.account_id ||
                (input.transaction.refund_of_id != original.refund_of_id && input.transaction.kind != TransactionKind::Transfer) {
                return Err(error(ErrorCode::InvalidInput));
            }
            let nullable = |value: &Option<String>| match value {
                Some(value) => Patch::Replace { value: value.clone() },
                None => Patch::ExplicitNull,
            };
            super::transactions::update_transaction_in(tx, &original.id, TransactionPatch {
                kind: Some(input.transaction.kind), date: Some(input.transaction.date.clone()),
                amount: Some(input.transaction.amount), transfer_account_id: input.transaction.transfer_account_id.clone(),
                tag_id: nullable(&input.transaction.tag_id), payee: nullable(&input.transaction.payee),
                description: nullable(&input.transaction.description),
            })?;
            original.id.clone()
        } else {
            super::transactions::insert_transaction(tx, &input.transaction)?
        };
        if let Some(links) = &payload.forecast_links {
            apply_forecast_links(tx, payload, links, original.is_some(), &transaction_id, input.transaction.amount)?;
        }
        let result = DraftSubmitResult { draft_id: input.id.clone(), transaction_id, revision: record.revision + 1 };
        let result_json = serde_json::to_string(&result).map_err(|_| error(ErrorCode::DatabaseCorrupt))?;
        tx.execute("UPDATE transaction_drafts SET status='submitted',revision=?2,updated_at=?3,submitted_transaction_id=?4,submit_operation_id=?5,submit_result=?6 WHERE id=?1",
            params![input.id,result.revision,now_iso_utc(),result.transaction_id,submit_operation_id,result_json]).map_err(map_sqlite_error)?;
        tx.execute("DELETE FROM temp.draft_claims WHERE draft_id=?1", [&input.id]).map_err(map_sqlite_error)?;
        Ok(result)
    })
}

/// Submission alone applies the saved links, atomically with the ledger write.
fn apply_forecast_links(
    tx: &rusqlite::Transaction<'_>, payload: &DraftPayloadV1, links: &DraftForecastLinks, edit: bool, transaction_id: &str, amount: i64,
) -> DbResult<()> {
    use crate::database::domains::forecast::{obligations, reserves, AllocateReserveInput, SettleObligationInput};
    // Re-pointing an existing payment's links needs explicit review, not a draft edit.
    if edit && (links.obligation_id.is_some() || links.reserve_id.is_some()) {
        return Err(error(ErrorCode::InvalidInput));
    }
    if links.treatment == DraftTreatment::Exceptional && payload.kind == "expense" {
        tx.execute("INSERT OR IGNORE INTO forecast_exceptional_transactions (transaction_id) VALUES (?1)", [transaction_id])
            .map_err(map_sqlite_error)?;
    }
    match (&links.obligation_id, &links.reserve_id) {
        (Some(_), Some(_)) => Err(error(ErrorCode::InvalidInput)),
        // A payment may include more than the bill (a late fee); only the bill's share is attributed.
        (Some(obligation_id), None) => obligations::settle_obligation_in(tx, &SettleObligationInput {
            obligation_id: obligation_id.clone(), transaction_id: Some(transaction_id.to_owned()), transaction: None,
            amount: amount.min(obligations::remaining_in(tx, obligation_id)?),
        }).map(|_| ()),
        (None, Some(reserve_id)) => {
            let allocated = amount::parse(&links.allocated_amount, &payload.parsing_locale, &payload.currency).ok_or_else(|| error(ErrorCode::InvalidInput))?;
            reserves::allocate_reserve_in(tx, &AllocateReserveInput {
                transaction_id: transaction_id.to_owned(), reserve_id: reserve_id.clone(), amount: allocated,
            })
        }
        (None, None) => Ok(()),
    }
}
fn optional_text(value: &str) -> Option<&str> { if value.is_empty() { None } else { Some(value) } }
fn validate_submit(conn: &Connection, payload: &DraftPayloadV1, input: &NewTransaction) -> DbResult<()> {
    if !matches!(payload.parsing_locale.as_str(), "en" | "vi") ||
        !matches!(payload.currency.as_str(), "VND" | "USD" | "EUR" | "JPY" | "THB") ||
        payload.currency != super::meta::get_currency(conn)? {
        return Err(error(ErrorCode::InvalidInput));
    }
    IsoDate::parse(&input.date).map_err(DbError::new)?;
    crate::database::error::validate_money(input.amount).map_err(DbError::new)?;
    if input.amount <= 0 || input.date != payload.date || input.account_id != payload.account_id ||
        input.kind.as_str() != payload.kind ||
        input.transfer_account_id.as_deref() != optional_text(&payload.transfer_account_id) ||
        input.refund_of_id.as_deref() != optional_text(&payload.refund_of_id) ||
        input.tag_id.as_deref() != optional_text(&payload.tag_id) ||
        input.payee.as_deref() != optional_text(&payload.payee) ||
        input.description.as_deref() != optional_text(&payload.description) ||
        amount::parse(&payload.amount, &payload.parsing_locale, &payload.currency) != Some(input.amount) {
        return Err(error(ErrorCode::InvalidInput));
    }
    for account_id in std::iter::once(&input.account_id).chain(input.transfer_account_id.iter()) {
        let currency: Option<String> = conn.query_row("SELECT currency FROM accounts WHERE id=?1 AND deleted_at IS NULL", [account_id], |row| row.get(0)).optional().map_err(map_sqlite_error)?;
        if currency.as_deref() != Some(&payload.currency) { return Err(error(ErrorCode::InvalidInput)); }
    }
    if input.kind == TransactionKind::Transfer {
        if input.transfer_account_id.as_ref().map_or(true, |dest| *dest == input.account_id) || input.tag_id.is_some() || input.refund_of_id.is_some() {
            return Err(error(ErrorCode::InvalidInput));
        }
    } else if input.transfer_account_id.is_some() || (input.kind != TransactionKind::Refund && input.refund_of_id.is_some()) {
        return Err(error(ErrorCode::InvalidInput));
    }
    if let Some(refund_id) = &input.refund_of_id {
        let exists: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM transactions WHERE id=?1 AND kind='expense' AND deleted_at IS NULL)", [refund_id], |row| row.get(0)).map_err(map_sqlite_error)?;
        if !exists { return Err(error(ErrorCode::InvalidInput)); }
    }
    Ok(())
}
