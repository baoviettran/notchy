//! Expected income, confirmed receipts and the forecast horizon. Unreceived
//! income never funds spending: a due or overdue receipt pauses the forecast
//! until the user confirms, links, reschedules or skips it.
use std::collections::HashSet;

use rusqlite::{OptionalExtension, Transaction, params};

use crate::database::domains::civil_date::{days_to_iso, iso_to_days};
use crate::database::domains::transactions::insert_transaction;
use crate::database::error::map_sqlite_error;
use crate::database::migrations::now_iso_utc;
use crate::database::types::{IsoDate, ScheduleFrequency, TransactionKind};
use crate::database::{DbError, DbResult, ErrorCode, OperationId};

use super::types::*;

const MAX_AMOUNT: i64 = 999_999_999_999;

fn invalid() -> DbError {
    DbError::new(ErrorCode::InvalidInput)
}

fn parse(value: &str) -> DbResult<IsoDate> {
    IsoDate::parse(value).map_err(DbError::new)
}

fn ymd(date: &IsoDate) -> (i64, u32, u32) {
    let parts: Vec<i64> = date.as_str().split('-').map(|v| v.parse().unwrap_or(0)).collect();
    (parts[0], parts[1] as u32, parts[2] as u32)
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        2 if year % 400 == 0 || (year % 4 == 0 && year % 100 != 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// The `n`th occurrence counted from `anchor` itself (n = 0). Month-based
/// frequencies clamp each date independently to the anchor's day, so a
/// 31st-of-month source returns to the 31st after a short February.
pub fn nth_occurrence_date(anchor: &IsoDate, frequency: ScheduleFrequency, n: u32) -> DbResult<IsoDate> {
    let (year, month, day) = ymd(anchor);
    let months = match frequency {
        ScheduleFrequency::Weekly | ScheduleFrequency::Biweekly => {
            let step = if frequency == ScheduleFrequency::Weekly { 7 } else { 14 };
            return parse(&days_to_iso(iso_to_days(anchor) + step * i64::from(n)));
        }
        ScheduleFrequency::Monthly => i64::from(n),
        ScheduleFrequency::Yearly => 12 * i64::from(n),
    };
    let total = year * 12 + i64::from(month - 1) + months;
    let (year, month) = (total.div_euclid(12), (total.rem_euclid(12) + 1) as u32);
    parse(&format!("{year:04}-{month:02}-{:02}", day.min(days_in_month(year, month))))
}

/// The first occurrence strictly after `after` (or the anchor itself when
/// nothing was resolved yet), or `None` once the source has ended.
fn first_after(source: &IncomeSource, after: Option<&str>) -> DbResult<Option<IsoDate>> {
    let anchor = parse(&source.anchor_date)?;
    let mut n = match after {
        Some(after) if after >= source.anchor_date.as_str() => {
            let after = parse(after)?;
            let estimate = match source.frequency {
                ScheduleFrequency::Weekly => (iso_to_days(&after) - iso_to_days(&anchor)) / 7,
                ScheduleFrequency::Biweekly => (iso_to_days(&after) - iso_to_days(&anchor)) / 14,
                ScheduleFrequency::Monthly | ScheduleFrequency::Yearly => {
                    let ((ay, am, _), (y, m, _)) = (ymd(&anchor), ymd(&after));
                    let months = (y - ay) * 12 + i64::from(m) - i64::from(am);
                    if source.frequency == ScheduleFrequency::Yearly { months / 12 } else { months }
                }
            };
            u32::try_from(estimate.max(0)).map_err(|_| invalid())?
        }
        _ => 0,
    };
    let mut date = nth_occurrence_date(&anchor, source.frequency, n)?;
    while after.is_some_and(|after| date.as_str() <= after) {
        n = n.checked_add(1).ok_or_else(invalid)?;
        date = nth_occurrence_date(&anchor, source.frequency, n)?;
    }
    Ok(match &source.end_date {
        Some(end) if date.as_str() > end.as_str() => None,
        _ => Some(date),
    })
}

/// The nearest pending receipt among sources that fund selected spending
/// accounts. Eligibility is recomputed from settings on every call.
pub fn resolve_horizon(state: &ForecastState, as_of: &IsoDate) -> ForecastContext {
    let selected: HashSet<&str> = state.settings.selected_account_ids.iter().map(String::as_str).collect();
    let eligible: HashSet<&str> = state.sources.iter()
        .filter(|s| s.enabled && s.funds_spending && selected.contains(s.account_id.as_str()))
        .map(|s| s.id.as_str())
        .collect();
    let pending = state.occurrences.iter()
        .filter(|o| o.status == IncomeOccurrenceStatus::Expected && eligible.contains(o.source_id.as_str()));
    let paused = |reason| ForecastContext { as_of: as_of.as_str().to_owned(), horizon: None, days: 0, reason };
    let mut nearest: Option<&str> = None;
    for occurrence in pending {
        if occurrence.expected_date.as_str() <= as_of.as_str() {
            return paused(ForecastReason::ReceiptDue);
        }
        if nearest.map_or(true, |current| occurrence.expected_date.as_str() < current) {
            nearest = Some(&occurrence.expected_date);
        }
    }
    let Some(horizon) = nearest else { return paused(ForecastReason::NoSource) };
    let days = IsoDate::parse(horizon).map(|h| iso_to_days(&h) - iso_to_days(as_of)).unwrap_or(0);
    ForecastContext { as_of: as_of.as_str().to_owned(), horizon: Some(horizon.to_owned()), days, reason: ForecastReason::Ready }
}

fn load_source(tx: &Transaction<'_>, id: &str) -> DbResult<Option<IncomeSource>> {
    tx.query_row(
        "SELECT id, name, amount, account_id, frequency, anchor_date, end_date, enabled, funds_spending, schedule_id
         FROM income_sources WHERE id = ?1",
        [id],
        |r| {
            let frequency: String = r.get(4)?;
            Ok(IncomeSource {
                id: r.get(0)?, name: r.get(1)?, amount: r.get(2)?, account_id: r.get(3)?,
                frequency: serde_json::from_value(serde_json::Value::String(frequency)).map_err(|e| {
                    rusqlite::Error::FromSqlConversionFailure(4, rusqlite::types::Type::Text, Box::new(e))
                })?,
                anchor_date: r.get(5)?, end_date: r.get(6)?, enabled: r.get(7)?, funds_spending: r.get(8)?,
                schedule_id: r.get(9)?,
            })
        },
    )
    .optional()
    .map_err(map_sqlite_error)
}

fn last_resolved(tx: &Transaction<'_>, source_id: &str) -> DbResult<Option<String>> {
    tx.query_row(
        "SELECT MAX(original_date) FROM income_occurrences WHERE source_id = ?1 AND status <> 'expected'",
        [source_id],
        |r| r.get(0),
    )
    .map_err(map_sqlite_error)
}

fn materialize(tx: &Transaction<'_>, source: &IncomeSource, after: Option<&str>) -> DbResult<()> {
    let Some(date) = first_after(source, after)? else { return Ok(()) };
    let now = now_iso_utc();
    tx.execute(
        "INSERT OR IGNORE INTO income_occurrences
            (id, source_id, original_date, expected_date, status, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?3, 'expected', ?4, ?4)",
        params![OperationId::generate().as_str(), source.id, date.as_str(), now],
    )
    .map_err(map_sqlite_error)?;
    Ok(())
}

fn require_live_account(tx: &Transaction<'_>, id: &str) -> DbResult<()> {
    tx.query_row("SELECT 1 FROM accounts WHERE id = ?1 AND deleted_at IS NULL", [id], |_| Ok(()))
        .optional()
        .map_err(map_sqlite_error)?
        .ok_or_else(invalid)
}

pub(crate) fn save_source_in(tx: &Transaction<'_>, input: &SaveSourceInput) -> DbResult<String> {
    OperationId::parse(&input.id).map_err(DbError::new)?;
    let name_length = input.name.chars().count();
    if !(1..=64).contains(&name_length) || input.name.trim().is_empty() || !(1..=MAX_AMOUNT).contains(&input.amount) {
        return Err(invalid());
    }
    require_live_account(tx, &input.account_id)?;
    parse(&input.anchor_date)?;
    if let Some(end) = &input.end_date {
        parse(end)?;
        if end.as_str() < input.anchor_date.as_str() {
            return Err(invalid());
        }
    }
    let existing = load_source(tx, &input.id)?;
    let now = now_iso_utc();
    tx.execute(
        "INSERT INTO income_sources
            (id, name, amount, account_id, frequency, anchor_date, end_date, enabled, funds_spending, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)
         ON CONFLICT(id) DO UPDATE SET name = ?2, amount = ?3, account_id = ?4, frequency = ?5,
            anchor_date = ?6, end_date = ?7, enabled = ?8, funds_spending = ?9, updated_at = ?10",
        params![
            input.id, input.name, input.amount, input.account_id, input.frequency.as_str(),
            input.anchor_date, input.end_date, input.enabled, input.funds_spending, now,
        ],
    )
    .map_err(map_sqlite_error)?;
    let source = load_source(tx, &input.id)?.ok_or_else(|| DbError::new(ErrorCode::DatabaseCorrupt))?;
    let recurrence_changed = existing.as_ref().map_or(true, |old| {
        old.anchor_date != source.anchor_date || old.frequency != source.frequency || old.end_date != source.end_date
    });
    if recurrence_changed {
        // The explicit new anchor is configuration: pending receipts are
        // re-derived from it, resolved history is never rewritten.
        tx.execute("DELETE FROM income_occurrences WHERE source_id = ?1 AND status = 'expected'", [&source.id])
            .map_err(map_sqlite_error)?;
        let after = last_resolved(tx, &source.id)?;
        let after = after.filter(|last| last.as_str() >= source.anchor_date.as_str());
        materialize(tx, &source, after.as_deref())?;
    }
    Ok(source.id)
}

pub fn enroll_income_schedule_in(tx: &Transaction<'_>, schedule_id: &str, funds_spending: bool) -> DbResult<String> {
    let schedule = tx
        .query_row(
            "SELECT name, amount, account_id, frequency, COALESCE(next_due_date, start_date), end_date
             FROM schedules WHERE id = ?1 AND deleted_at IS NULL AND kind = 'income' AND completed = 0
               AND NOT EXISTS (SELECT 1 FROM income_sources WHERE schedule_id = ?1)",
            [schedule_id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?, r.get::<_, Option<String>>(5)?)),
        )
        .optional()
        .map_err(map_sqlite_error)?
        .ok_or_else(invalid)?;
    let (name, amount, account_id, frequency, anchor_date, end_date) = schedule;
    if end_date.as_ref().is_some_and(|end| end.as_str() < anchor_date.as_str()) {
        return Err(invalid());
    }
    let id = OperationId::generate().as_str().to_owned();
    let now = now_iso_utc();
    tx.execute(
        "INSERT INTO income_sources
            (id, name, amount, account_id, frequency, anchor_date, end_date, enabled, funds_spending, schedule_id, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8, ?9, ?10, ?10)",
        params![id, name, amount, account_id, frequency, anchor_date, end_date, funds_spending, schedule_id, now],
    )
    .map_err(map_sqlite_error)?;
    // Future occurrences need confirmation; already posted history stays as is.
    tx.execute("UPDATE schedules SET posts_transaction = 0, updated_at = ?2 WHERE id = ?1", params![schedule_id, now])
        .map_err(map_sqlite_error)?;
    let source = load_source(tx, &id)?.ok_or_else(|| DbError::new(ErrorCode::DatabaseCorrupt))?;
    materialize(tx, &source, None)?;
    Ok(id)
}

fn require_receivable(tx: &Transaction<'_>, transaction_id: &str, source: &IncomeSource, today: &IsoDate) -> DbResult<()> {
    let ok = tx
        .query_row(
            "SELECT 1 FROM transactions
             WHERE id = ?1 AND deleted_at IS NULL AND kind = 'income' AND account_id = ?2 AND date <= ?3
               AND NOT EXISTS (SELECT 1 FROM income_occurrences WHERE received_transaction_id = ?1)",
            params![transaction_id, source.account_id, today.as_str()],
            |_| Ok(()),
        )
        .optional()
        .map_err(map_sqlite_error)?;
    ok.ok_or_else(invalid)
}

pub fn resolve_income_in(tx: &Transaction<'_>, input: &IncomeResolution, today: &IsoDate) -> DbResult<ForecastMutationResult> {
    let (source_id, original_date): (String, String) = tx
        .query_row(
            "SELECT source_id, original_date FROM income_occurrences WHERE id = ?1 AND status = 'expected'",
            [&input.occurrence_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(map_sqlite_error)?
        .ok_or_else(invalid)?;
    let source = load_source(tx, &source_id)?.ok_or_else(|| DbError::new(ErrorCode::DatabaseCorrupt))?;
    let now = now_iso_utc();
    let received = match input.action {
        IncomeAction::ReceivedCreate => {
            let actual = input.actual_transaction.as_ref().ok_or_else(invalid)?;
            parse(&actual.date)?;
            if actual.kind != TransactionKind::Income || actual.account_id != source.account_id || actual.date.as_str() > today.as_str() {
                return Err(invalid());
            }
            Some(insert_transaction(tx, actual)?)
        }
        IncomeAction::ReceivedLink => {
            let id = input.transaction_id.as_ref().ok_or_else(invalid)?;
            require_receivable(tx, id, &source, today)?;
            Some(id.clone())
        }
        IncomeAction::Reschedule => {
            let expected = input.expected_date.as_ref().ok_or_else(invalid)?;
            parse(expected)?;
            tx.execute(
                "UPDATE income_occurrences SET expected_date = ?2, updated_at = ?3 WHERE id = ?1",
                params![input.occurrence_id, expected, now],
            )
            .map_err(map_sqlite_error)?;
            return Ok(ForecastMutationResult { entity_id: Some(input.occurrence_id.clone()), transaction_id: None, content_revision: 0 });
        }
        IncomeAction::Skip => None,
    };
    tx.execute(
        "UPDATE income_occurrences SET status = ?2, received_transaction_id = ?3, updated_at = ?4 WHERE id = ?1",
        params![input.occurrence_id, if received.is_some() { "received" } else { "skipped" }, received, now],
    )
    .map_err(map_sqlite_error)?;
    materialize(tx, &source, Some(&original_date))?;
    Ok(ForecastMutationResult { entity_id: Some(input.occurrence_id.clone()), transaction_id: received, content_revision: 0 })
}
