//! Every input of one evaluation, read inside a single SQLite read
//! transaction so A and P never mix rows from different revisions.
use std::collections::{HashMap, HashSet};

use rusqlite::{Connection, params};

use crate::database::domains::balance::account_balance_as_of;
use crate::database::domains::drafts::{baseline, list_drafts, DraftPayloadEnvelope};
use crate::database::error::map_sqlite_error;
use crate::database::types::IsoDate;
use crate::database::DbResult;

use super::income::resolve_horizon;
use super::obligations::expand_scheduled_obligations;
use super::reserves::unbacked_reserve_ids;
use super::types::*;
use super::{load_forecast_state, IncomeOccurrenceStatus};

fn query<T>(
    conn: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
    map: impl FnMut(&rusqlite::Row<'_>) -> rusqlite::Result<T>,
) -> DbResult<Vec<T>> {
    let mut stmt = conn.prepare(sql).map_err(map_sqlite_error)?;
    let mapped = stmt.query_map(params, map).map_err(map_sqlite_error)?;
    mapped.collect::<rusqlite::Result<_>>().map_err(map_sqlite_error)
}

pub fn load_forecast_snapshot(conn: &Connection, as_of: &IsoDate) -> DbResult<ForecastSnapshot> {
    // Deferred: the first read pins one snapshot for every query below.
    let tx = conn.unchecked_transaction().map_err(map_sqlite_error)?;
    let state = load_forecast_state(&tx, as_of)?;
    let context = resolve_horizon(&state, as_of);
    let through = IsoDate::parse(context.horizon.clone().unwrap_or_else(|| as_of.as_str().to_owned())).map_err(crate::database::DbError::new)?;

    let live: HashSet<String> = query(&tx, "SELECT id FROM accounts WHERE deleted_at IS NULL AND archived = 0", [], |r| r.get(0))?
        .into_iter().collect();
    let mut selected: Vec<String> = state.settings.selected_account_ids.iter().filter(|id| live.contains(*id)).cloned().collect();
    selected.sort();
    let is_selected = |id: &str| selected.iter().any(|s| s == id);
    let mut balances = Vec::new();
    for account_id in &selected {
        balances.push(AccountBalance { account_id: account_id.clone(), amount: account_balance_as_of(&tx, account_id, as_of.as_str())? });
    }

    type OutflowRow = (String, String, String, Option<String>, i64, String, Option<String>, Option<String>, Option<i64>, Option<String>, bool);
    let rows: Vec<OutflowRow> = query(
        &tx,
        "SELECT t.id, t.date, t.account_id, t.transfer_account_id, t.amount, t.kind, g.type_id, s.obligation_id, s.amount,
                CASE WHEN l.schedule_id IS NULL THEN NULL ELSE l.schedule_id || ':' || l.original_date END,
                EXISTS (SELECT 1 FROM forecast_exceptional_transactions x WHERE x.transaction_id = t.id)
         FROM transactions t
         LEFT JOIN category_tags g ON g.id = t.tag_id
         LEFT JOIN obligation_settlements s ON s.transaction_id = t.id
         LEFT JOIN schedule_occurrence_links l ON l.transaction_id = t.id
         WHERE t.deleted_at IS NULL AND t.kind IN ('expense', 'transfer') AND t.date > ?1 AND t.date <= ?2
         ORDER BY t.date, t.id",
        params![as_of.as_str(), through.as_str()],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?, r.get(9)?, r.get(10)?)),
    )?;
    let future_outflows = rows.into_iter()
        .filter(|row| is_selected(&row.2) && row.3.as_deref().map_or(true, |to| !is_selected(to)))
        .map(|(transaction_id, effective_date, account_id, transfer_account_id, amount, kind, bucket_id, obligation_id, settled_amount, schedule_occurrence_id, exceptional)| {
            let treatment = if exceptional {
                OutflowTreatment::Exceptional
            } else if schedule_occurrence_id.is_some() {
                OutflowTreatment::Scheduled
            } else if kind == "expense" && bucket_id.is_some() {
                OutflowTreatment::Ordinary
            } else {
                OutflowTreatment::Unclassified
            };
            KnownFutureOutflow { transaction_id, effective_date, account_id, transfer_account_id, amount, bucket_id, treatment, obligation_id, settled_amount, schedule_occurrence_id }
        })
        .collect();

    let pending_allocations = query(
        &tx,
        "SELECT a.transaction_id, a.reserve_id, a.earmark_id, t.date, a.amount FROM reserve_allocations a
         JOIN transactions t ON t.id = a.transaction_id AND t.deleted_at IS NULL
         WHERE t.date > ?1 ORDER BY t.date, a.transaction_id",
        [as_of.as_str()],
        |r| Ok(PendingAllocation { transaction_id: r.get(0)?, reserve_id: r.get(1)?, earmark_id: r.get(2)?, effective_date: r.get(3)?, amount: r.get(4)? }),
    )?;

    let eligible_sources: HashSet<&str> = state.sources.iter()
        .filter(|s| s.enabled && s.funds_spending && is_selected(&s.account_id))
        .map(|s| s.id.as_str())
        .collect();
    let receipt_dates: HashMap<String, String> = query(&tx, "SELECT id, date FROM transactions WHERE deleted_at IS NULL AND kind = 'income'", [], |r| Ok((r.get(0)?, r.get(1)?)))?
        .into_iter().collect();
    let last_receipt_date = state.occurrences.iter()
        .filter(|o| o.status == IncomeOccurrenceStatus::Received && eligible_sources.contains(o.source_id.as_str()))
        .map(|o| o.received_transaction_id.as_ref().and_then(|id| receipt_dates.get(id)).cloned().unwrap_or_else(|| o.expected_date.clone()))
        .filter(|d| d.as_str() <= as_of.as_str())
        .max();

    // Section 8 eligibility: posted expenses from selected cash, excluding
    // exceptional purchases, linked schedule occurrences and exceptional bills.
    type ExpenseRow = (String, String, String, i64, Option<String>);
    let expenses: Vec<ExpenseRow> = query(
        &tx,
        "SELECT t.id, t.date, t.account_id, t.amount, g.type_id FROM transactions t
         LEFT JOIN category_tags g ON g.id = t.tag_id
         WHERE t.deleted_at IS NULL AND t.kind = 'expense' AND t.date <= ?1
           AND NOT EXISTS (SELECT 1 FROM forecast_exceptional_transactions x WHERE x.transaction_id = t.id)
           AND NOT EXISTS (SELECT 1 FROM schedule_occurrence_links l WHERE l.transaction_id = t.id)
           AND NOT EXISTS (SELECT 1 FROM obligation_settlements s JOIN forecast_obligations o ON o.id = s.obligation_id
                           WHERE s.transaction_id = t.id AND o.treatment = 'exceptional')
         ORDER BY t.date, t.id",
        [as_of.as_str()],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
    )?;
    let mut refunds: HashMap<String, Vec<HistoryRefund>> = HashMap::new();
    for (original, date, amount) in query::<(String, String, i64)>(
        &tx,
        "SELECT refund_of_id, date, amount FROM transactions
         WHERE deleted_at IS NULL AND kind = 'refund' AND refund_of_id IS NOT NULL AND date <= ?1 ORDER BY date, id",
        [as_of.as_str()],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )? {
        refunds.entry(original).or_default().push(HistoryRefund { date, amount });
    }
    let history = expenses.into_iter()
        .filter(|row| is_selected(&row.2))
        .map(|(transaction_id, date, _, amount, bucket_id)| {
            let refunds = refunds.remove(&transaction_id).unwrap_or_default();
            HistoryExpense { transaction_id, date, amount, bucket_id, refunds }
        })
        .collect();

    let mut drafts = list_drafts(&tx)?;
    drafts.sort_by(|a, b| a.id.cmp(&b.id));
    let mut draft_baselines = Vec::new();
    for draft in &drafts {
        if let DraftPayloadEnvelope::Supported { payload, .. } = &draft.payload {
            if let Some(original) = &payload.transaction_id {
                // A deleted original has no baseline; the scenario treats that edit as stale.
                if let Ok(current) = baseline(&tx, original) {
                    if !draft_baselines.contains(&current) {
                        draft_baselines.push(current);
                    }
                }
            }
        }
    }
    let linked_transaction_ids = query(
        &tx,
        "SELECT transaction_id FROM obligation_settlements UNION SELECT transaction_id FROM reserve_allocations ORDER BY 1",
        [],
        |r| r.get(0),
    )?;
    let tag_buckets = query(&tx, "SELECT id, type_id FROM category_tags WHERE deleted_at IS NULL", [], |r| Ok((r.get(0)?, r.get(1)?)))?
        .into_iter().collect();
    let account_ids = query(&tx, "SELECT id FROM accounts WHERE deleted_at IS NULL ORDER BY id", [], |r| r.get(0))?;

    let scheduled = expand_scheduled_obligations(&tx, as_of, &through)?;
    let unbacked_reserve_ids = unbacked_reserve_ids(&tx, &state)?;
    let content_revision = state.content_revision;
    Ok(ForecastSnapshot {
        as_of: as_of.as_str().to_owned(), context, state, balances, history, future_outflows, scheduled,
        pending_allocations, unbacked_reserve_ids, last_receipt_date, drafts, draft_baselines, linked_transaction_ids,
        tag_buckets, account_ids, content_revision,
    })
}
