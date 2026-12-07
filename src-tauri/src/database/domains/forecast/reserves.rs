//! Named reserves protect selected cash; a bill earmark holds part of one
//! reserve for one bill. Capacity checks count every live allocation (even
//! future-dated), while loaded state recognizes consumption on its date.
use std::collections::HashSet;

use rusqlite::{OptionalExtension, Transaction, params};

use crate::database::error::map_sqlite_error;
use crate::database::migrations::now_iso_utc;
use crate::database::types::IsoDate;
use crate::database::{DbError, DbResult, ErrorCode, OperationId};

use super::types::*;

const MAX_AMOUNT: i64 = 999_999_999_999;

fn invalid() -> DbError {
    DbError::new(ErrorCode::InvalidInput)
}

/// Reserve protection still outside C for this horizon: holds for bills
/// already reserved in C are excluded, holds for later bills stay protected.
pub fn protected_reserves(state: &ForecastState, horizon: &IsoDate) -> i64 {
    let in_horizon: HashSet<&str> = state.obligations.iter()
        .filter(|o| o.status == ObligationStatus::Open && o.due_date.as_str() <= horizon.as_str())
        .map(|o| o.id.as_str())
        .collect();
    state.reserves.iter().map(|reserve| {
        let held_in_c: i64 = state.bill_earmarks.iter()
            .filter(|e| e.reserve_id == reserve.id && e.status == EarmarkStatus::Active && in_horizon.contains(e.obligation_id.as_str()))
            .map(|e| e.held_amount)
            .sum();
        (reserve.remaining_amount - held_in_c).max(0)
    }).sum()
}

fn live_sum(tx: &Transaction<'_>, column: &str, id: &str) -> DbResult<i64> {
    tx.query_row(
        &format!(
            "SELECT COALESCE(SUM(MAX(a.amount - COALESCE((SELECT SUM(r.amount) FROM transactions r WHERE r.refund_of_id = t.id AND r.kind = 'refund' AND r.deleted_at IS NULL), 0), 0)), 0) FROM reserve_allocations a
             JOIN transactions t ON t.id = a.transaction_id AND t.deleted_at IS NULL WHERE a.{column} = ?1"
        ),
        [id],
        |r| r.get(0),
    )
    .map_err(map_sqlite_error)
}

pub(crate) fn earmark_consumed(tx: &Transaction<'_>, earmark_id: &str) -> DbResult<i64> {
    live_sum(tx, "earmark_id", earmark_id)
}

/// Unspent, unheld reserve amount, optionally ignoring one earmark's hold.
fn free_capacity(tx: &Transaction<'_>, reserve_id: &str, except_earmark: Option<&str>) -> DbResult<i64> {
    let amount: i64 = tx
        .query_row("SELECT amount FROM forecast_reserves WHERE id = ?1", [reserve_id], |r| r.get(0))
        .optional()
        .map_err(map_sqlite_error)?
        .ok_or_else(invalid)?;
    let consumed = live_sum(tx, "reserve_id", reserve_id)?;
    let mut stmt = tx
        .prepare("SELECT id, amount FROM bill_earmarks WHERE reserve_id = ?1 AND status = 'active'")
        .map_err(map_sqlite_error)?;
    let holds: Vec<(String, i64)> = stmt
        .query_map([reserve_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(map_sqlite_error)?
        .collect::<rusqlite::Result<_>>()
        .map_err(map_sqlite_error)?;
    let mut held = 0;
    for (id, hold) in holds {
        if Some(id.as_str()) != except_earmark {
            held += (hold - earmark_consumed(tx, &id)?).max(0);
        }
    }
    Ok(amount - consumed - held)
}

fn selected_account(tx: &Transaction<'_>, account_id: &str) -> DbResult<bool> {
    super::load_settings(tx).map(|settings| settings.selected_account_ids.iter().any(|id| id == account_id))
}

pub(crate) fn save_reserve_in(tx: &Transaction<'_>, input: &SaveReserveInput) -> DbResult<String> {
    OperationId::parse(&input.id).map_err(DbError::new)?;
    let name_length = input.name.chars().count();
    if !(1..=64).contains(&name_length) || input.name.trim().is_empty() || !(1..=MAX_AMOUNT).contains(&input.amount) {
        return Err(invalid());
    }
    let live = tx
        .query_row("SELECT 1 FROM accounts WHERE id = ?1 AND deleted_at IS NULL AND archived = 0", [&input.account_id], |_| Ok(()))
        .optional()
        .map_err(map_sqlite_error)?;
    if live.is_none() || !selected_account(tx, &input.account_id)? {
        return Err(invalid());
    }
    if let Some(bucket) = &input.bucket_id {
        tx.query_row("SELECT 1 FROM category_types WHERE id = ?1 AND deleted_at IS NULL", [bucket], |_| Ok(()))
            .optional()
            .map_err(map_sqlite_error)?
            .ok_or_else(invalid)?;
    }
    let existing: Option<(String, i64)> = tx
        .query_row("SELECT account_id, amount FROM forecast_reserves WHERE id = ?1", [&input.id], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()
        .map_err(map_sqlite_error)?;
    if let Some((_, amount)) = existing {
        // Shrinking cannot uncover money already spent or held.
        if input.amount < amount - free_capacity(tx, &input.id, None)? {
            return Err(invalid());
        }
    }
    let now = now_iso_utc();
    tx.execute(
        "INSERT INTO forecast_reserves (id, name, account_id, bucket_id, amount, revision, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?6)
         ON CONFLICT(id) DO UPDATE SET name = ?2, account_id = ?3, bucket_id = ?4, amount = ?5,
            revision = revision + 1, updated_at = ?6",
        params![input.id, input.name, input.account_id, input.bucket_id, input.amount, now],
    )
    .map_err(map_sqlite_error)?;
    Ok(input.id.clone())
}

pub(crate) fn allocate_reserve_in(tx: &Transaction<'_>, input: &AllocateReserveInput) -> DbResult<()> {
    let account: String = tx
        .query_row("SELECT account_id FROM forecast_reserves WHERE id = ?1", [&input.reserve_id], |r| r.get(0))
        .optional()
        .map_err(map_sqlite_error)?
        .ok_or_else(invalid)?;
    let outflow = tx
        .query_row(
            "SELECT 1 FROM transactions WHERE id = ?1 AND deleted_at IS NULL AND kind IN ('expense', 'transfer')
               AND account_id = ?2 AND amount >= ?3
               AND NOT EXISTS (SELECT 1 FROM reserve_allocations WHERE transaction_id = ?1)",
            params![input.transaction_id, account, input.amount],
            |_| Ok(()),
        )
        .optional()
        .map_err(map_sqlite_error)?;
    if outflow.is_none() || input.amount <= 0 || input.amount > free_capacity(tx, &input.reserve_id, None)? {
        return Err(invalid());
    }
    tx.execute(
        "INSERT INTO reserve_allocations (transaction_id, reserve_id, earmark_id, amount, created_at) VALUES (?1, ?2, NULL, ?3, ?4)",
        params![input.transaction_id, input.reserve_id, input.amount, now_iso_utc()],
    )
    .map_err(map_sqlite_error)?;
    Ok(())
}

pub(crate) fn set_bill_earmark_in(tx: &Transaction<'_>, input: &SaveBillEarmarkInput) -> DbResult<String> {
    OperationId::parse(&input.id).map_err(DbError::new)?;
    if !(1..=MAX_AMOUNT).contains(&input.amount) {
        return Err(invalid());
    }
    let open_bill = tx
        .query_row("SELECT 1 FROM forecast_obligations WHERE id = ?1 AND status = 'open'", [&input.obligation_id], |_| Ok(()))
        .optional()
        .map_err(map_sqlite_error)?;
    open_bill.ok_or_else(invalid)?;
    let existing: Option<(String, String, String)> = tx
        .query_row("SELECT reserve_id, obligation_id, status FROM bill_earmarks WHERE id = ?1", [&input.id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .optional()
        .map_err(map_sqlite_error)?;
    let consumed = earmark_consumed(tx, &input.id)?;
    if let Some((reserve_id, obligation_id, status)) = &existing {
        if status != "active" || *obligation_id != input.obligation_id || input.amount < consumed
            || (*reserve_id != input.reserve_id && consumed > 0)
        {
            return Err(invalid());
        }
    }
    let competing = tx
        .query_row(
            "SELECT 1 FROM bill_earmarks WHERE obligation_id = ?1 AND status = 'active' AND id <> ?2",
            params![input.obligation_id, input.id],
            |_| Ok(()),
        )
        .optional()
        .map_err(map_sqlite_error)?;
    if competing.is_some() || input.amount - consumed > free_capacity(tx, &input.reserve_id, Some(&input.id))? {
        return Err(invalid());
    }
    let now = now_iso_utc();
    tx.execute(
        "INSERT INTO bill_earmarks (id, reserve_id, obligation_id, amount, status, revision, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, 'active', 1, ?5, ?5)
         ON CONFLICT(id) DO UPDATE SET reserve_id = ?2, amount = ?4, revision = revision + 1, updated_at = ?5",
        params![input.id, input.reserve_id, input.obligation_id, input.amount, now],
    )
    .map_err(map_sqlite_error)?;
    Ok(input.id.clone())
}

pub(crate) fn release_bill_earmark_in(tx: &Transaction<'_>, id: &str) -> DbResult<()> {
    let released = tx
        .execute(
            "UPDATE bill_earmarks SET status = 'released', revision = revision + 1, updated_at = ?2 WHERE id = ?1 AND status = 'active'",
            params![id, now_iso_utc()],
        )
        .map_err(map_sqlite_error)?;
    if released == 0 {
        return Err(invalid());
    }
    Ok(())
}

/// A bill payment consumes its active hold first, in the settling transaction.
pub(crate) fn consume_hold_in(tx: &Transaction<'_>, obligation_id: &str, transaction_id: &str, amount: i64) -> DbResult<()> {
    let hold: Option<(String, String, i64)> = tx
        .query_row(
            "SELECT id, reserve_id, amount FROM bill_earmarks WHERE obligation_id = ?1 AND status = 'active'",
            [obligation_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(map_sqlite_error)?;
    let Some((earmark_id, reserve_id, hold_amount)) = hold else { return Ok(()) };
    let remaining = hold_amount - earmark_consumed(tx, &earmark_id)?;
    if remaining <= 0 {
        return Ok(());
    }
    let owned = tx
        .query_row("SELECT 1 FROM reserve_allocations WHERE transaction_id = ?1", [transaction_id], |_| Ok(()))
        .optional()
        .map_err(map_sqlite_error)?;
    if owned.is_some() {
        return Err(invalid());
    }
    tx.execute(
        "INSERT INTO reserve_allocations (transaction_id, reserve_id, earmark_id, amount, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![transaction_id, reserve_id, earmark_id, amount.min(remaining), now_iso_utc()],
    )
    .map_err(map_sqlite_error)?;
    Ok(())
}

pub(crate) fn release_obligation_holds_in(tx: &Transaction<'_>, obligation_id: &str) -> DbResult<()> {
    tx.execute(
        "UPDATE bill_earmarks SET status = 'released', revision = revision + 1, updated_at = ?2
         WHERE obligation_id = ?1 AND status = 'active'",
        params![obligation_id, now_iso_utc()],
    )
    .map_err(map_sqlite_error)?;
    Ok(())
}

/// Reserves whose backing account is no longer selected, live and active;
/// the evaluator reports these as a conflict instead of counting them.
pub fn unbacked_reserve_ids(conn: &rusqlite::Connection, state: &ForecastState) -> DbResult<Vec<String>> {
    let mut ids = Vec::new();
    for reserve in &state.reserves {
        let active = conn
            .query_row("SELECT 1 FROM accounts WHERE id = ?1 AND deleted_at IS NULL AND archived = 0", [&reserve.account_id], |_| Ok(()))
            .optional()
            .map_err(map_sqlite_error)?
            .is_some();
        if !active || !state.settings.selected_account_ids.contains(&reserve.account_id) {
            ids.push(reserve.id.clone());
        }
    }
    ids.sort();
    Ok(ids)
}
