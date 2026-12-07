//! Known future outflows: manual bills with explicit settlements, and
//! schedule occurrences expanded in memory. Attribution is always explicit —
//! never inferred from amounts or payees.
use rusqlite::{Connection, OptionalExtension, Transaction, params};

use crate::database::domains::civil_date::next_due_date;
use crate::database::domains::transactions::insert_transaction;
use crate::database::error::map_sqlite_error;
use crate::database::migrations::now_iso_utc;
use crate::database::types::{IsoDate, ScheduleFrequency, TransactionKind};
use crate::database::{DbError, DbResult, ErrorCode, OperationId};

use super::decode;
use super::types::*;

const MAX_AMOUNT: i64 = 999_999_999_999;
// Daily-frequency horizons stay far below this; hitting it means the output is partial.
const MAX_SCHEDULED_OCCURRENCES: usize = 366;

fn invalid() -> DbError {
    DbError::new(ErrorCode::InvalidInput)
}

fn require_live_account(tx: &Transaction<'_>, id: &str) -> DbResult<()> {
    tx.query_row("SELECT 1 FROM accounts WHERE id = ?1 AND deleted_at IS NULL", [id], |_| Ok(()))
        .optional()
        .map_err(map_sqlite_error)?
        .ok_or_else(invalid)
}

struct StoredObligation {
    kind: ObligationKind,
    account_id: String,
    transfer_account_id: Option<String>,
    amount: i64,
    treatment: ObligationTreatment,
    status: ObligationStatus,
}

fn load(tx: &Transaction<'_>, id: &str) -> DbResult<Option<StoredObligation>> {
    tx.query_row(
        "SELECT kind, account_id, transfer_account_id, amount, treatment, status FROM forecast_obligations WHERE id = ?1",
        [id],
        |r| Ok(StoredObligation {
            kind: decode(r.get(0)?)?, account_id: r.get(1)?, transfer_account_id: r.get(2)?, amount: r.get(3)?,
            treatment: decode(r.get(4)?)?, status: decode(r.get(5)?)?,
        }),
    )
    .optional()
    .map_err(map_sqlite_error)
}

/// Every live settlement regardless of date: future-dated payments are
/// pending for the forecast but already committed against the bill.
fn settled_total(tx: &Transaction<'_>, obligation_id: &str) -> DbResult<i64> {
    tx.query_row(
        "SELECT COALESCE(SUM(MAX(s.amount - COALESCE((SELECT SUM(r.amount) FROM transactions r WHERE r.refund_of_id = t.id AND r.kind = 'refund' AND r.deleted_at IS NULL), 0), 0)), 0) FROM obligation_settlements s
         JOIN transactions t ON t.id = s.transaction_id AND t.deleted_at IS NULL
         WHERE s.obligation_id = ?1",
        [obligation_id],
        |r| r.get(0),
    )
    .map_err(map_sqlite_error)
}

pub(crate) fn save_obligation_in(tx: &Transaction<'_>, input: &SaveObligationInput) -> DbResult<String> {
    OperationId::parse(&input.id).map_err(DbError::new)?;
    let name_length = input.name.chars().count();
    if !(1..=64).contains(&name_length) || input.name.trim().is_empty() || !(1..=MAX_AMOUNT).contains(&input.amount) {
        return Err(invalid());
    }
    IsoDate::parse(&input.due_date).map_err(DbError::new)?;
    require_live_account(tx, &input.account_id)?;
    match (input.kind, &input.transfer_account_id) {
        (ObligationKind::Expense, None) => {}
        (ObligationKind::Transfer, Some(destination)) if *destination != input.account_id => {
            require_live_account(tx, destination)?;
        }
        _ => return Err(invalid()),
    }
    match (input.treatment, &input.bucket_id) {
        (ObligationTreatment::Scheduled, _) | (ObligationTreatment::Ordinary, None) => return Err(invalid()),
        _ => {}
    }
    if let Some(bucket) = &input.bucket_id {
        tx.query_row("SELECT 1 FROM category_types WHERE id = ?1 AND deleted_at IS NULL", [bucket], |_| Ok(()))
            .optional()
            .map_err(map_sqlite_error)?
            .ok_or_else(invalid)?;
    }
    if let Some(existing) = load(tx, &input.id)? {
        if existing.status != ObligationStatus::Open || existing.treatment == ObligationTreatment::Scheduled
            || input.amount < settled_total(tx, &input.id)?
        {
            return Err(invalid());
        }
    }
    let now = now_iso_utc();
    let kind = serde_json::to_value(input.kind).ok().and_then(|v| v.as_str().map(str::to_owned)).ok_or_else(invalid)?;
    let treatment = serde_json::to_value(input.treatment).ok().and_then(|v| v.as_str().map(str::to_owned)).ok_or_else(invalid)?;
    tx.execute(
        "INSERT INTO forecast_obligations
            (id, name, kind, account_id, transfer_account_id, amount, due_date, bucket_id, treatment, status, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'open', ?10, ?10)
         ON CONFLICT(id) DO UPDATE SET name = ?2, kind = ?3, account_id = ?4, transfer_account_id = ?5,
            amount = ?6, due_date = ?7, bucket_id = ?8, treatment = ?9, updated_at = ?10",
        params![
            input.id, input.name, kind, input.account_id, input.transfer_account_id, input.amount,
            input.due_date, input.bucket_id, treatment, now,
        ],
    )
    .map_err(map_sqlite_error)?;
    Ok(input.id.clone())
}

/// What the bill can still take before it is fully settled.
pub(crate) fn remaining_in(tx: &Transaction<'_>, obligation_id: &str) -> DbResult<i64> {
    let bill = load(tx, obligation_id)?.ok_or_else(invalid)?;
    Ok(bill.amount - settled_total(tx, obligation_id)?)
}

/// Attribute (part of) a payment to a bill. Returns the paying transaction.
pub(crate) fn settle_obligation_in(tx: &Transaction<'_>, input: &SettleObligationInput) -> DbResult<String> {
    let bill = load(tx, &input.obligation_id)?.ok_or_else(invalid)?;
    if bill.status != ObligationStatus::Open || input.amount <= 0
        || input.amount > bill.amount - settled_total(tx, &input.obligation_id)?
    {
        return Err(invalid());
    }
    let expected_kind = match bill.kind {
        ObligationKind::Expense => TransactionKind::Expense,
        ObligationKind::Transfer => TransactionKind::Transfer,
    };
    let transaction_id = match (&input.transaction_id, &input.transaction) {
        (None, Some(new)) => {
            IsoDate::parse(&new.date).map_err(DbError::new)?;
            if new.kind != expected_kind || new.account_id != bill.account_id
                || new.transfer_account_id != bill.transfer_account_id || new.amount < input.amount
            {
                return Err(invalid());
            }
            insert_transaction(tx, new)?
        }
        (Some(id), None) => {
            let matches = tx
                .query_row(
                    "SELECT 1 FROM transactions
                     WHERE id = ?1 AND deleted_at IS NULL AND kind = ?2 AND account_id = ?3
                       AND transfer_account_id IS ?4 AND amount >= ?5",
                    params![id, expected_kind.as_str(), bill.account_id, bill.transfer_account_id, input.amount],
                    |_| Ok(()),
                )
                .optional()
                .map_err(map_sqlite_error)?;
            matches.ok_or_else(invalid)?;
            id.clone()
        }
        _ => return Err(invalid()),
    };
    let already_attributed = tx
        .query_row("SELECT 1 FROM obligation_settlements WHERE transaction_id = ?1", [&transaction_id], |_| Ok(()))
        .optional()
        .map_err(map_sqlite_error)?;
    if already_attributed.is_some() {
        return Err(invalid());
    }
    tx.execute(
        "INSERT INTO obligation_settlements (transaction_id, obligation_id, amount, created_at) VALUES (?1, ?2, ?3, ?4)",
        params![transaction_id, input.obligation_id, input.amount, now_iso_utc()],
    )
    .map_err(map_sqlite_error)?;
    super::reserves::consume_hold_in(tx, &input.obligation_id, &transaction_id, input.amount)?;
    Ok(transaction_id)
}

pub(crate) fn cancel_obligation_in(tx: &Transaction<'_>, id: &str) -> DbResult<()> {
    let bill = load(tx, id)?.ok_or_else(invalid)?;
    if bill.status != ObligationStatus::Open {
        return Err(invalid());
    }
    tx.execute(
        "UPDATE forecast_obligations SET status = 'cancelled', updated_at = ?2 WHERE id = ?1",
        params![id, now_iso_utc()],
    )
    .map_err(map_sqlite_error)?;
    // The unconsumed hold returns to general reserve protection.
    super::reserves::release_obligation_holds_in(tx, id)?;
    Ok(())
}

/// Outgoing schedule occurrences from today's backlog through the horizon
/// inclusive (receipt time within that day is unknown). Read-only.
pub fn expand_scheduled_obligations(conn: &Connection, _as_of: &IsoDate, horizon: &IsoDate) -> DbResult<ScheduledExpansion> {
    let mut stmt = conn
        .prepare(
            "SELECT s.id, s.kind, s.account_id, s.transfer_account_id, s.amount, s.frequency,
                    COALESCE(s.next_due_date, s.start_date), s.end_date, g.type_id
             FROM schedules s LEFT JOIN category_tags g ON g.id = s.tag_id
             WHERE s.deleted_at IS NULL AND s.enabled = 1 AND s.completed = 0 AND s.kind IN ('expense', 'transfer')
             ORDER BY s.id",
        )
        .map_err(map_sqlite_error)?;
    type Row = (String, String, String, Option<String>, i64, String, String, Option<String>, Option<String>);
    let schedules: Vec<Row> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?)))
        .map_err(map_sqlite_error)?
        .collect::<rusqlite::Result<_>>()
        .map_err(map_sqlite_error)?;
    let mut items = Vec::new();
    let mut incomplete = false;
    'schedules: for (id, kind, account_id, transfer_account_id, amount, frequency, first, end_date, bucket_id) in schedules {
        let kind: ObligationKind = decode(kind).map_err(map_sqlite_error)?;
        let frequency: ScheduleFrequency = decode(frequency).map_err(map_sqlite_error)?;
        let mut date = IsoDate::parse(first).map_err(DbError::new)?;
        while date.as_str() <= horizon.as_str() {
            if end_date.as_ref().is_some_and(|end| date.as_str() > end.as_str()) {
                break;
            }
            let posted = conn
                .query_row(
                    "SELECT 1 FROM schedule_occurrence_links WHERE schedule_id = ?1 AND original_date = ?2 AND transaction_id IS NOT NULL",
                    params![id, date.as_str()],
                    |_| Ok(()),
                )
                .optional()
                .map_err(map_sqlite_error)?;
            if posted.is_none() {
                if items.len() == MAX_SCHEDULED_OCCURRENCES {
                    incomplete = true;
                    break 'schedules;
                }
                items.push(ScheduledObligation {
                    schedule_id: id.clone(), original_date: date.as_str().to_owned(), kind,
                    account_id: account_id.clone(), transfer_account_id: transfer_account_id.clone(),
                    amount, bucket_id: bucket_id.clone(),
                });
            }
            date = next_due_date(&date, &frequency)?;
        }
    }
    items.sort_by(|a, b| (&a.original_date, &a.schedule_id).cmp(&(&b.original_date, &b.schedule_id)));
    Ok(ScheduledExpansion { items, incomplete })
}
