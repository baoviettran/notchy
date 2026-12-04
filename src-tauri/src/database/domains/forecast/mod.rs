//! Spending forecast inputs: profile-local settings, coverage and attribution
//! links. Writes go through one receipt-backed mutation so a retried request
//! applies once; no writer here touches ledger rows.
use std::collections::HashSet;

use rusqlite::{Connection, OptionalExtension, params};

use crate::database::error::map_sqlite_error;
use crate::database::receipt::run_idempotent;
use crate::database::types::{IsoDate, ScheduleFrequency};
use crate::database::{DbError, DbResult, ErrorCode, OperationId};

use super::civil_date::{days_to_iso, iso_to_days};

pub mod availability;
pub mod income;
pub mod median;
pub mod obligations;
pub mod reserves;
pub mod snapshot;
pub mod types;
pub use types::*;
pub use availability::calculate_available;
pub use snapshot::load_forecast_snapshot;

/// A and P from the same snapshot, so they never mix revisions.
pub fn evaluate_snapshot(snapshot: &ForecastSnapshot) -> DbResult<ForecastResult> {
    median::predict_weekly_spending(snapshot, calculate_available(snapshot)?)
}

/// Official figures from one snapshot. Draft scenarios join in Task 9.
pub fn evaluate_forecast(conn: &Connection, as_of: &IsoDate, _include_drafts: bool) -> DbResult<ForecastEvaluation> {
    let snapshot = load_forecast_snapshot(conn, as_of)?;
    let official = evaluate_snapshot(&snapshot)?;
    Ok(ForecastEvaluation { official, draft_scenario: None, unquantified_draft_ids: Vec::new(), source_revision: snapshot.content_revision })
}

const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
// Bounds the quadratic coverage sweep; a real history needs a few dozen ranges.
const MAX_COVERAGE_RANGES: usize = 1_000;

fn invalid() -> DbError {
    DbError::new(ErrorCode::InvalidInput)
}

fn rows<T>(
    conn: &Connection,
    sql: &str,
    map: impl FnMut(&rusqlite::Row<'_>) -> rusqlite::Result<T>,
) -> DbResult<Vec<T>> {
    let mut stmt = conn.prepare(sql).map_err(map_sqlite_error)?;
    let mapped = stmt.query_map([], map).map_err(map_sqlite_error)?;
    mapped.collect::<rusqlite::Result<_>>().map_err(map_sqlite_error)
}

fn dated_rows<T>(
    conn: &Connection,
    sql: &str,
    as_of: &IsoDate,
    map: impl FnMut(&rusqlite::Row<'_>) -> rusqlite::Result<T>,
) -> DbResult<Vec<T>> {
    let mut stmt = conn.prepare(sql).map_err(map_sqlite_error)?;
    let mapped = stmt.query_map([as_of.as_str()], map).map_err(map_sqlite_error)?;
    mapped.collect::<rusqlite::Result<_>>().map_err(map_sqlite_error)
}

pub(crate) fn decode<T: serde::de::DeserializeOwned>(value: String) -> rusqlite::Result<T> {
    serde_json::from_value(serde_json::Value::String(value)).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(error))
    })
}

fn content_revision(conn: &Connection) -> DbResult<i64> {
    conn.query_row("SELECT content_revision FROM forecast_settings WHERE id = 1", [], |r| r.get(0))
        .map_err(map_sqlite_error)
}

pub(crate) fn load_settings(conn: &Connection) -> DbResult<ForecastSettings> {
    let (buffer, configured, revision): (i64, bool, i64) = conn
        .query_row("SELECT buffer, accounts_configured, revision FROM forecast_settings WHERE id = 1", [], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .map_err(map_sqlite_error)?;
    // Until the user chooses, spendable cash is active cash/checking; savings is opt-in.
    let selected_account_ids = if configured {
        rows(conn, "SELECT account_id FROM forecast_accounts ORDER BY account_id", |r| r.get(0))?
    } else {
        rows(
            conn,
            "SELECT id FROM accounts WHERE deleted_at IS NULL AND archived = 0 AND type IN ('cash', 'checking') ORDER BY id",
            |r| r.get(0),
        )?
    };
    Ok(ForecastSettings { selected_account_ids, buffer, revision })
}

/// State as of `as_of`: a linked payment dated later is pending, not paid, and
/// linked refunds give back attribution up to what the payment consumed.
pub fn load_forecast_state(conn: &Connection, as_of: &IsoDate) -> DbResult<ForecastState> {
    let sources = rows(
        conn,
        "SELECT id, name, amount, account_id, frequency, anchor_date, end_date, enabled, funds_spending, schedule_id
         FROM income_sources ORDER BY anchor_date, id",
        |r| Ok(IncomeSource {
            id: r.get(0)?, name: r.get(1)?, amount: r.get(2)?, account_id: r.get(3)?,
            frequency: decode::<ScheduleFrequency>(r.get(4)?)?, anchor_date: r.get(5)?, end_date: r.get(6)?,
            enabled: r.get(7)?, funds_spending: r.get(8)?, schedule_id: r.get(9)?,
        }),
    )?;
    let occurrences = rows(
        conn,
        "SELECT id, source_id, original_date, expected_date, status, received_transaction_id
         FROM income_occurrences ORDER BY expected_date, source_id, original_date",
        |r| Ok(IncomeOccurrence {
            id: r.get(0)?, source_id: r.get(1)?, original_date: r.get(2)?, expected_date: r.get(3)?,
            status: decode(r.get(4)?)?, received_transaction_id: r.get(5)?,
        }),
    )?;
    let obligations = dated_rows(
        conn,
        "SELECT o.id, o.name, o.kind, o.account_id, o.transfer_account_id, o.amount,
                MAX(o.amount - COALESCE((SELECT SUM(MAX(s.amount - COALESCE((SELECT SUM(r.amount) FROM transactions r WHERE r.refund_of_id = t.id AND r.kind = 'refund' AND r.deleted_at IS NULL AND r.date <= ?1), 0), 0)) FROM obligation_settlements s
                    JOIN transactions t ON t.id = s.transaction_id AND t.deleted_at IS NULL AND t.date <= ?1
                    WHERE s.obligation_id = o.id), 0), 0),
                o.due_date, o.bucket_id, o.treatment, o.status, o.schedule_occurrence_id
         FROM forecast_obligations o ORDER BY o.due_date, o.id",
        as_of,
        |r| {
            let remaining_amount: i64 = r.get(6)?;
            let stored: ObligationStatus = decode(r.get(10)?)?;
            let status = match stored {
                ObligationStatus::Open if remaining_amount == 0 => ObligationStatus::Settled,
                other => other,
            };
            Ok(ForecastObligation {
                id: r.get(0)?, name: r.get(1)?, kind: decode(r.get(2)?)?, account_id: r.get(3)?,
                transfer_account_id: r.get(4)?, amount: r.get(5)?, remaining_amount, due_date: r.get(7)?,
                bucket_id: r.get(8)?, treatment: decode(r.get(9)?)?, status, schedule_occurrence_id: r.get(11)?,
            })
        },
    )?;
    let reserves = dated_rows(
        conn,
        "SELECT v.id, v.name, v.account_id, v.bucket_id, v.amount,
                MAX(v.amount - COALESCE((SELECT SUM(MAX(a.amount - COALESCE((SELECT SUM(r.amount) FROM transactions r WHERE r.refund_of_id = t.id AND r.kind = 'refund' AND r.deleted_at IS NULL AND r.date <= ?1), 0), 0)) FROM reserve_allocations a
                    JOIN transactions t ON t.id = a.transaction_id AND t.deleted_at IS NULL AND t.date <= ?1
                    WHERE a.reserve_id = v.id), 0), 0),
                v.revision
         FROM forecast_reserves v ORDER BY v.name, v.id",
        as_of,
        |r| Ok(ForecastReserve {
            id: r.get(0)?, name: r.get(1)?, account_id: r.get(2)?, bucket_id: r.get(3)?,
            amount: r.get(4)?, remaining_amount: r.get(5)?, revision: r.get(6)?,
        }),
    )?;
    let bill_earmarks = dated_rows(
        conn,
        "SELECT e.id, e.reserve_id, e.obligation_id, e.amount,
                COALESCE((SELECT SUM(MAX(a.amount - COALESCE((SELECT SUM(r.amount) FROM transactions r WHERE r.refund_of_id = t.id AND r.kind = 'refund' AND r.deleted_at IS NULL AND r.date <= ?1), 0), 0)) FROM reserve_allocations a
                    JOIN transactions t ON t.id = a.transaction_id AND t.deleted_at IS NULL AND t.date <= ?1
                    WHERE a.earmark_id = e.id), 0),
                e.status, e.revision
         FROM bill_earmarks e ORDER BY e.obligation_id, e.id",
        as_of,
        |r| {
            let amount: i64 = r.get(3)?;
            let consumed: i64 = r.get(4)?;
            let status: EarmarkStatus = decode(r.get(5)?)?;
            let held = if status == EarmarkStatus::Active { (amount - consumed).max(0) } else { 0 };
            Ok(BillEarmark {
                id: r.get(0)?, reserve_id: r.get(1)?, obligation_id: r.get(2)?, amount,
                held_amount: held, consumed_amount: consumed, status, revision: r.get(6)?,
            })
        },
    )?;
    let coverage = rows(
        conn,
        "SELECT from_date, through_date, complete FROM forecast_coverage ORDER BY from_date",
        |r| Ok(ForecastCoverage { from: r.get(0)?, through: r.get(1)?, complete: r.get(2)? }),
    )?;
    let exceptional_transaction_ids = rows(
        conn,
        "SELECT transaction_id FROM forecast_exceptional_transactions ORDER BY transaction_id",
        |r| r.get(0),
    )?;
    Ok(ForecastState {
        settings: load_settings(conn)?,
        sources, occurrences, obligations, reserves, bill_earmarks, coverage, exceptional_transaction_ids,
        content_revision: content_revision(conn)?,
    })
}

pub fn mutate_forecast(
    conn: &mut Connection,
    op_id: OperationId,
    today: &IsoDate,
    input: ForecastMutation,
) -> DbResult<ForecastMutationResult> {
    if !(0..=MAX_SAFE_INTEGER).contains(&input.expected_revision) {
        return Err(invalid());
    }
    run_idempotent(conn, op_id, "forecast_mutate", &input, |tx| {
        if content_revision(tx)? != input.expected_revision {
            return Err(DbError::new(ErrorCode::ForecastRevisionConflict));
        }
        let (entity_id, transaction_id) = match &input.change {
            ForecastChange::SaveSettings(settings) => { save_settings(tx, settings)?; (None, None) }
            ForecastChange::SaveCoverage(coverage) => { save_coverage(tx, coverage)?; (None, None) }
            ForecastChange::SetExceptional(exclusion) => {
                set_exceptional(tx, exclusion)?;
                (Some(exclusion.transaction_id.clone()), None)
            }
            ForecastChange::SaveSource(source) => (Some(income::save_source_in(tx, source)?), None),
            ForecastChange::EnrollSchedule(enroll) => {
                (Some(income::enroll_income_schedule_in(tx, &enroll.schedule_id, enroll.funds_spending)?), None)
            }
            ForecastChange::ResolveIncome(resolution) => {
                let resolved = income::resolve_income_in(tx, resolution, today)?;
                (resolved.entity_id, resolved.transaction_id)
            }
            ForecastChange::SaveObligation(bill) => (Some(obligations::save_obligation_in(tx, bill)?), None),
            ForecastChange::SettleObligation(settlement) => {
                (Some(settlement.obligation_id.clone()), Some(obligations::settle_obligation_in(tx, settlement)?))
            }
            ForecastChange::CancelObligation(bill) => { obligations::cancel_obligation_in(tx, &bill.id)?; (Some(bill.id.clone()), None) }
            ForecastChange::SaveReserve(reserve) => (Some(reserves::save_reserve_in(tx, reserve)?), None),
            ForecastChange::AllocateReserve(allocation) => {
                reserves::allocate_reserve_in(tx, allocation)?;
                (Some(allocation.reserve_id.clone()), Some(allocation.transaction_id.clone()))
            }
            ForecastChange::SetBillEarmark(earmark) => (Some(reserves::set_bill_earmark_in(tx, earmark)?), None),
            ForecastChange::ReleaseBillEarmark(earmark) => {
                reserves::release_bill_earmark_in(tx, &earmark.id)?;
                (Some(earmark.id.clone()), None)
            }
        };
        Ok(ForecastMutationResult { entity_id, transaction_id, content_revision: content_revision(tx)? })
    })
}

fn save_settings(conn: &Connection, input: &SaveSettingsInput) -> DbResult<()> {
    if !(0..=MAX_SAFE_INTEGER).contains(&input.buffer) {
        return Err(invalid());
    }
    let mut seen = HashSet::new();
    for id in &input.selected_account_ids {
        if !seen.insert(id) {
            return Err(invalid());
        }
        let eligible = conn
            .query_row(
                "SELECT 1 FROM accounts WHERE id = ?1 AND deleted_at IS NULL AND archived = 0
                 AND type IN ('cash', 'checking', 'savings')",
                [id],
                |_| Ok(()),
            )
            .optional()
            .map_err(map_sqlite_error)?;
        if eligible.is_none() {
            return Err(invalid());
        }
    }
    let backing: Vec<String> = rows(conn, "SELECT DISTINCT account_id FROM forecast_reserves", |r| r.get(0))?;
    if backing.iter().any(|account| !input.selected_account_ids.contains(account)) {
        return Err(DbError::new(ErrorCode::ForecastBackingConflict));
    }
    conn.execute("DELETE FROM forecast_accounts", []).map_err(map_sqlite_error)?;
    for id in &input.selected_account_ids {
        conn.execute("INSERT INTO forecast_accounts (account_id) VALUES (?1)", [id]).map_err(map_sqlite_error)?;
    }
    conn.execute(
        "UPDATE forecast_settings SET buffer = ?1, accounts_configured = 1, revision = revision + 1 WHERE id = 1",
        [input.buffer],
    )
    .map_err(map_sqlite_error)?;
    Ok(())
}

fn parse_date(value: &str) -> DbResult<i64> {
    let date = IsoDate::parse(value).map_err(DbError::new)?;
    Ok(iso_to_days(&date))
}

/// Flatten possibly overlapping ranges into disjoint, maximal ranges; a day
/// flagged incomplete anywhere stays incomplete, since missing history is not zero.
pub fn normalize_coverage(ranges: &[ForecastCoverage]) -> DbResult<Vec<ForecastCoverage>> {
    if ranges.len() > MAX_COVERAGE_RANGES {
        return Err(invalid());
    }
    let mut spans = Vec::with_capacity(ranges.len());
    for range in ranges {
        let (from, through) = (parse_date(&range.from)?, parse_date(&range.through)?);
        if from > through {
            return Err(invalid());
        }
        spans.push((from, through, range.complete));
    }
    let mut points: Vec<i64> = spans.iter().flat_map(|(from, through, _)| [*from, through + 1]).collect();
    points.sort_unstable();
    points.dedup();
    let mut normalized: Vec<(i64, i64, bool)> = Vec::new();
    for window in points.windows(2) {
        let (start, end) = (window[0], window[1] - 1);
        let covering = spans.iter().filter(|(from, through, _)| *from <= start && start <= *through);
        let mut status = None;
        for (_, _, complete) in covering {
            status = Some(status.unwrap_or(true) && *complete);
        }
        let Some(complete) = status else { continue };
        match normalized.last_mut() {
            Some(last) if last.1 + 1 == start && last.2 == complete => last.1 = end,
            _ => normalized.push((start, end, complete)),
        }
    }
    Ok(normalized
        .into_iter()
        .map(|(from, through, complete)| ForecastCoverage { from: days_to_iso(from), through: days_to_iso(through), complete })
        .collect())
}

fn save_coverage(conn: &Connection, input: &SaveCoverageInput) -> DbResult<()> {
    let normalized = normalize_coverage(&input.ranges)?;
    conn.execute("DELETE FROM forecast_coverage", []).map_err(map_sqlite_error)?;
    for range in normalized {
        conn.execute(
            "INSERT INTO forecast_coverage (from_date, through_date, complete) VALUES (?1, ?2, ?3)",
            params![range.from, range.through, range.complete],
        )
        .map_err(map_sqlite_error)?;
    }
    Ok(())
}

fn set_exceptional(conn: &Connection, input: &SetExceptionalInput) -> DbResult<()> {
    let live_expense = conn
        .query_row(
            "SELECT 1 FROM transactions WHERE id = ?1 AND deleted_at IS NULL AND kind = 'expense'",
            [&input.transaction_id],
            |_| Ok(()),
        )
        .optional()
        .map_err(map_sqlite_error)?;
    if live_expense.is_none() {
        return Err(invalid());
    }
    let sql = if input.exceptional {
        "INSERT OR IGNORE INTO forecast_exceptional_transactions (transaction_id) VALUES (?1)"
    } else {
        "DELETE FROM forecast_exceptional_transactions WHERE transaction_id = ?1"
    };
    conn.execute(sql, [&input.transaction_id]).map_err(map_sqlite_error)?;
    Ok(())
}
