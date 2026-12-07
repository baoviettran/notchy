//! Pure A = B − C − R − E over one snapshot, plus the section 8a timeline.
use std::collections::HashSet;

use crate::database::domains::civil_date::{days_to_iso, iso_to_days};
use crate::database::types::IsoDate;
use crate::database::{DbError, DbResult, ErrorCode};

use super::types::*;

const MAX_SAFE: i128 = 9_007_199_254_740_991;

pub(crate) fn safe(value: i128) -> DbResult<i64> {
    if (-MAX_SAFE..=MAX_SAFE).contains(&value) {
        Ok(value as i64)
    } else {
        Err(DbError::new(ErrorCode::AmountOutOfRange))
    }
}

fn day(value: &str) -> DbResult<i64> {
    Ok(iso_to_days(&IsoDate::parse(value).map_err(DbError::new)?))
}

fn settled_part(outflow: &KnownFutureOutflow) -> i64 {
    outflow.settled_amount.unwrap_or(outflow.amount).min(outflow.amount)
}

/// Every C component, consolidated by stable id so a linked payment, its bill
/// and a schedule occurrence never count twice.
pub fn collect_deductions(snapshot: &ForecastSnapshot) -> Vec<ForecastDeduction> {
    let through = snapshot.context.horizon.clone().unwrap_or_else(|| snapshot.as_of.clone());
    let selected: HashSet<&str> = snapshot.balances.iter().map(|b| b.account_id.as_str()).collect();
    let leaves = |account: &str, destination: Option<&str>| {
        selected.contains(account) && destination.map_or(true, |to| !selected.contains(to))
    };
    let mut deductions = Vec::new();
    let mut covered_bills = HashSet::new();
    for bill in &snapshot.state.obligations {
        if bill.status != ObligationStatus::Open || !leaves(&bill.account_id, bill.transfer_account_id.as_deref()) {
            continue;
        }
        covered_bills.insert(bill.id.as_str());
        let treatment = match bill.treatment {
            ObligationTreatment::Exceptional => OutflowTreatment::Exceptional,
            ObligationTreatment::Scheduled => OutflowTreatment::Scheduled,
            ObligationTreatment::Ordinary => OutflowTreatment::Ordinary,
        };
        let (amount, date) = if bill.due_date <= through {
            (bill.remaining_amount, bill.due_date.clone())
        } else {
            // Due later: only payments already recorded inside this horizon.
            let payments: Vec<&KnownFutureOutflow> = snapshot.future_outflows.iter()
                .filter(|f| f.obligation_id.as_deref() == Some(bill.id.as_str()))
                .collect();
            let paid: i64 = payments.iter().map(|f| settled_part(f)).sum();
            (paid.min(bill.remaining_amount), payments.first().map_or_else(|| bill.due_date.clone(), |f| f.effective_date.clone()))
        };
        if amount > 0 {
            deductions.push(ForecastDeduction { id: format!("bill:{}", bill.id), kind: DeductionKind::Bill, date, amount, bucket_id: bill.bucket_id.clone(), treatment });
        }
    }
    for item in &snapshot.scheduled.items {
        if leaves(&item.account_id, item.transfer_account_id.as_deref()) {
            deductions.push(ForecastDeduction {
                id: format!("schedule:{}:{}", item.schedule_id, item.original_date), kind: DeductionKind::Schedule,
                date: item.original_date.clone(), amount: item.amount, bucket_id: item.bucket_id.clone(), treatment: OutflowTreatment::Scheduled,
            });
        }
    }
    for outflow in &snapshot.future_outflows {
        // A covered bill already counts the settled part; only the surplus is new.
        let amount = if outflow.obligation_id.as_deref().is_some_and(|id| covered_bills.contains(id)) {
            outflow.amount - settled_part(outflow)
        } else {
            outflow.amount
        };
        if amount <= 0 {
            continue;
        }
        deductions.push(ForecastDeduction {
            id: format!("transaction:{}", outflow.transaction_id), kind: DeductionKind::Transaction,
            date: outflow.effective_date.clone(), amount, bucket_id: outflow.bucket_id.clone(), treatment: outflow.treatment,
        });
    }
    deductions.sort_by(|a, b| (&a.date, &a.id).cmp(&(&b.date, &b.id)));
    deductions
}

/// R for this horizon: holds already inside C and pending allocations whose
/// transaction is already a C outflow are not protected a second time.
pub fn protected_amounts(snapshot: &ForecastSnapshot, deductions: &[ForecastDeduction]) -> Vec<(String, Option<String>, i64)> {
    let through = snapshot.context.horizon.clone().unwrap_or_else(|| snapshot.as_of.clone());
    let bills_in_c: HashSet<&str> = snapshot.state.obligations.iter()
        .filter(|o| o.due_date <= through && deductions.iter().any(|d| d.id == format!("bill:{}", o.id)))
        .map(|o| o.id.as_str())
        .collect();
    let earmarks_in_c: HashSet<&str> = snapshot.state.bill_earmarks.iter()
        .filter(|e| e.status == EarmarkStatus::Active && bills_in_c.contains(e.obligation_id.as_str()))
        .map(|e| e.id.as_str())
        .collect();
    snapshot.state.reserves.iter().map(|reserve| {
        let held_in_c: i64 = snapshot.state.bill_earmarks.iter()
            .filter(|e| e.reserve_id == reserve.id && earmarks_in_c.contains(e.id.as_str()))
            .map(|e| e.held_amount)
            .sum();
        let pending: i64 = snapshot.pending_allocations.iter()
            .filter(|a| a.reserve_id == reserve.id && a.effective_date <= through
                && a.earmark_id.as_deref().map_or(true, |id| !earmarks_in_c.contains(id)))
            .map(|a| a.amount)
            .sum();
        (reserve.id.clone(), reserve.bucket_id.clone(), (reserve.remaining_amount - held_in_c - pending).max(0))
    }).collect()
}

/// Section 8a: cumulative eligible spending per civil day from the interval start.
fn timeline(snapshot: &ForecastSnapshot, available: i64) -> DbResult<ForecastTimeline> {
    let as_of = day(&snapshot.as_of)?;
    let (start, provisional) = match &snapshot.last_receipt_date {
        Some(receipt) => (day(receipt)?, false),
        None => {
            let first = snapshot.history.iter().map(|e| day(&e.date)).collect::<DbResult<Vec<_>>>()?.into_iter().min();
            (first.map_or(as_of - 30, |f| f.min(as_of - 30)), true)
        }
    };
    let mut daily = vec![0i128; (as_of - start + 1) as usize];
    for expense in &snapshot.history {
        let expense_day = day(&expense.date)?;
        if expense_day < start {
            continue;
        }
        daily[(expense_day - start) as usize] += expense.amount as i128;
        let mut remaining = expense.amount;
        for refund in &expense.refunds {
            let netted = refund.amount.min(remaining);
            remaining -= netted;
            let refund_day = day(&refund.date)?.max(start);
            if refund_day <= as_of {
                daily[(refund_day - start) as usize] -= netted as i128;
            }
        }
    }
    let mut cumulative = 0i128;
    let mut daily_cumulative = Vec::with_capacity(daily.len());
    for (offset, amount) in daily.into_iter().enumerate() {
        cumulative += amount;
        daily_cumulative.push(DailyCumulative { date: days_to_iso(start + offset as i64), cumulative: safe(cumulative)? });
    }
    let spend = safe(cumulative)?;
    Ok(ForecastTimeline {
        interval_start: days_to_iso(start), provisional, interval_spend_to_date: spend, daily_cumulative,
        reference: safe(spend as i128 + available as i128)?, predicted_additional: None, projected_endpoint: None,
    })
}

pub fn calculate_available(snapshot: &ForecastSnapshot) -> DbResult<ForecastResult> {
    let deductions = collect_deductions(snapshot);
    let balance = safe(snapshot.balances.iter().map(|b| b.amount as i128).sum())?;
    let committed = safe(deductions.iter().map(|d| d.amount as i128).sum())?;
    let protected = safe(protected_amounts(snapshot, &deductions).iter().map(|r| r.2 as i128).sum())?;
    let buffer = snapshot.state.settings.buffer;
    let mut context = snapshot.context.clone();
    if !snapshot.unbacked_reserve_ids.is_empty() {
        context.reason = ForecastReason::Conflict;
    }
    let total = safe(balance as i128 - committed as i128 - protected as i128 - buffer as i128)?;
    let ready = matches!(context.reason, ForecastReason::Ready | ForecastReason::HistoryIncomplete);
    let (available, timeline) = if ready { (Some(total), Some(timeline(snapshot, total)?)) } else { (None, None) };
    Ok(ForecastResult {
        context, balances: snapshot.balances.clone(), obligations: deductions, protected_reserves: protected, buffer,
        available, predicted_additional: None, predicted_remainder: None, median_weekly_twice: None, baseline_interval: None,
        sample_weeks: 0, bucket_breakdown: Vec::new(), notices: Vec::new(), timeline,
    })
}
