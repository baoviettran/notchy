//! Section 9 draft scenario: an in-memory copy of the snapshot is adjusted
//! and re-evaluated; nothing is written. Drafts that cannot be valued, or that
//! compete for one original, bill or reserve, are reported instead of guessed.
use std::collections::{BTreeMap, BTreeSet, HashSet};

use crate::database::domains::drafts::amount;
use crate::database::domains::drafts::{DraftMode, DraftPayloadEnvelope, DraftPayloadV1, DraftTreatment};
use crate::database::types::{IsoDate, Transaction, TransactionKind};
use crate::database::DbResult;

use super::types::*;
use super::evaluate_snapshot;

enum Phase {
    /// Dated today or earlier: simulate as posted.
    Incurred,
    /// After today, by the horizon: a temporary commitment.
    Future,
    /// After the horizon: outside this interval.
    Later,
}

struct Effect {
    draft_id: String,
    /// Edited original transaction, if any.
    original: Option<Transaction>,
    replacement: Option<Replacement>,
}

struct Replacement {
    account_id: String,
    transfer_account_id: Option<String>,
    date: String,
    amount: i64,
    outflow: bool,
    phase: Phase,
    bucket_id: Option<String>,
    exceptional: bool,
    obligation_id: Option<String>,
    reserve: Option<(String, i64)>,
}

fn kind_of(payload: &DraftPayloadV1) -> Option<TransactionKind> {
    serde_json::from_value(serde_json::Value::String(payload.kind.clone())).ok()
}

/// `None` means the draft cannot be valued.
fn effect(snapshot: &ForecastSnapshot, id: &str, payload: &DraftPayloadV1, selected: &HashSet<&str>, through: &str) -> Option<Effect> {
    let original = match payload.mode {
        DraftMode::New => None,
        DraftMode::Edit => {
            let saved = payload.base_transaction.as_ref()?;
            // Never reverse an original that changed since the draft baseline.
            if !snapshot.draft_baselines.contains(saved) || snapshot.linked_transaction_ids.contains(&saved.transaction.id) {
                return None;
            }
            Some(saved.transaction.clone())
        }
    };
    let kind = kind_of(payload)?;
    let amount = amount::parse(&payload.amount, &payload.parsing_locale, &payload.currency)?;
    IsoDate::parse(&payload.date).ok()?;
    if !snapshot.account_ids.contains(&payload.account_id) {
        return None;
    }
    let destination = (!payload.transfer_account_id.is_empty()).then(|| payload.transfer_account_id.clone());
    if kind == TransactionKind::Transfer && destination.as_ref().map_or(true, |to| !snapshot.account_ids.contains(to)) {
        return None;
    }
    let outflow = selected.contains(payload.account_id.as_str())
        && match kind {
            TransactionKind::Expense => true,
            TransactionKind::Transfer => destination.as_deref().is_some_and(|to| !selected.contains(to)),
            _ => false,
        };
    let links = payload.forecast_links.as_ref();
    let obligation_id = links.and_then(|l| l.obligation_id.clone());
    let reserve = match links.and_then(|l| l.reserve_id.clone()) {
        Some(reserve_id) => {
            let allocated = amount::parse(&links?.allocated_amount, &payload.parsing_locale, &payload.currency)?;
            let backing = snapshot.state.reserves.iter().find(|r| r.id == reserve_id)?;
            if allocated > amount || backing.account_id != payload.account_id || obligation_id.is_some() {
                return None;
            }
            Some((reserve_id, allocated))
        }
        None => None,
    };
    if let Some(bill_id) = &obligation_id {
        let bill = snapshot.state.obligations.iter().find(|o| o.id == *bill_id)?;
        let matches_kind = matches!((bill.kind, kind), (ObligationKind::Expense, TransactionKind::Expense) | (ObligationKind::Transfer, TransactionKind::Transfer));
        if bill.status != ObligationStatus::Open || !matches_kind || bill.account_id != payload.account_id || bill.transfer_account_id != destination {
            return None;
        }
    }
    let phase = if payload.date.as_str() <= snapshot.as_of.as_str() {
        Phase::Incurred
    } else if payload.date.as_str() <= through {
        Phase::Future
    } else {
        Phase::Later
    };
    let bucket_id = (kind == TransactionKind::Expense)
        .then(|| snapshot.tag_buckets.get(&payload.tag_id).cloned())
        .flatten();
    Some(Effect {
        draft_id: id.to_owned(),
        original,
        replacement: Some(Replacement {
            account_id: payload.account_id.clone(), transfer_account_id: destination, date: payload.date.clone(), amount,
            outflow, phase, bucket_id, exceptional: kind == TransactionKind::Expense && links.is_some_and(|l| l.treatment == DraftTreatment::Exceptional),
            obligation_id, reserve,
        }),
    })
}

fn adjust_balance(snapshot: &mut ForecastSnapshot, account: &str, delta: i64) {
    if let Some(balance) = snapshot.balances.iter_mut().find(|b| b.account_id == account) {
        balance.amount += delta;
    }
}

/// Reverse an edited original's posted or committed cash effect.
fn reverse(snapshot: &mut ForecastSnapshot, original: &Transaction, selected: &HashSet<String>) {
    let leaves = selected.contains(&original.account_id)
        && match original.kind {
            TransactionKind::Expense => true,
            TransactionKind::Transfer => original.transfer_account_id.as_ref().is_some_and(|to| !selected.contains(to)),
            _ => false,
        };
    if original.date.as_str() > snapshot.as_of.as_str() {
        snapshot.future_outflows.retain(|f| f.transaction_id != original.id);
        return;
    }
    match original.kind {
        _ if leaves => adjust_balance(snapshot, &original.account_id, original.amount),
        TransactionKind::Income | TransactionKind::Refund => adjust_balance(snapshot, &original.account_id, -original.amount),
        TransactionKind::Transfer => {
            if let Some(to) = &original.transfer_account_id {
                if selected.contains(to) && !selected.contains(&original.account_id) {
                    adjust_balance(snapshot, to, -original.amount);
                }
            }
        }
        _ => {}
    }
}

fn apply(snapshot: &mut ForecastSnapshot, draft_id: &str, change: &Replacement) {
    if !change.outflow {
        return;
    }
    match change.phase {
        Phase::Later => {}
        Phase::Incurred => {
            adjust_balance(snapshot, &change.account_id, -change.amount);
            if let Some(bill_id) = &change.obligation_id {
                if let Some(bill) = snapshot.state.obligations.iter_mut().find(|o| o.id == *bill_id) {
                    bill.remaining_amount -= change.amount.min(bill.remaining_amount);
                }
                // The bill's hold is consumed with the payment, as on submit.
                if let Some(hold) = snapshot.state.bill_earmarks.iter_mut().find(|e| e.obligation_id == *bill_id && e.status == EarmarkStatus::Active) {
                    let funded = change.amount.min(hold.held_amount);
                    hold.held_amount -= funded;
                    hold.consumed_amount += funded;
                    if let Some(reserve) = snapshot.state.reserves.iter_mut().find(|r| r.id == hold.reserve_id) {
                        reserve.remaining_amount -= funded;
                    }
                }
            }
            if let Some((reserve_id, allocated)) = &change.reserve {
                if let Some(reserve) = snapshot.state.reserves.iter_mut().find(|r| r.id == *reserve_id) {
                    reserve.remaining_amount -= allocated;
                }
            }
        }
        Phase::Future => {
            let transaction_id = format!("draft:{draft_id}");
            let treatment = if change.exceptional {
                OutflowTreatment::Exceptional
            } else if change.bucket_id.is_some() {
                OutflowTreatment::Ordinary
            } else {
                OutflowTreatment::Unclassified
            };
            // Submit settles at most what the bill still needs.
            let settled_amount = change.obligation_id.as_ref().map(|bill_id| {
                snapshot.state.obligations.iter().find(|o| o.id == *bill_id).map_or(0, |bill| change.amount.min(bill.remaining_amount))
            });
            snapshot.future_outflows.push(KnownFutureOutflow {
                transaction_id: transaction_id.clone(), effective_date: change.date.clone(), account_id: change.account_id.clone(),
                transfer_account_id: change.transfer_account_id.clone(), amount: change.amount, bucket_id: change.bucket_id.clone(),
                treatment, obligation_id: change.obligation_id.clone(), settled_amount, schedule_occurrence_id: None,
            });
            let hold = change.obligation_id.as_ref().and_then(|bill_id| {
                snapshot.state.bill_earmarks.iter().find(|e| e.obligation_id == *bill_id && e.status == EarmarkStatus::Active)
            });
            let pending = match (hold, &change.reserve) {
                (Some(hold), _) => Some((hold.reserve_id.clone(), Some(hold.id.clone()), change.amount.min(hold.held_amount))),
                (None, Some((reserve_id, allocated))) => Some((reserve_id.clone(), None, *allocated)),
                (None, None) => None,
            };
            if let Some((reserve_id, earmark_id, amount)) = pending {
                snapshot.pending_allocations.push(PendingAllocation {
                    transaction_id, reserve_id, earmark_id, effective_date: change.date.clone(), amount,
                });
            }
        }
    }
}

/// Official result plus, when requested, the draft scenario from the same snapshot.
pub fn evaluate_with_drafts(snapshot: &ForecastSnapshot, include_drafts: bool) -> DbResult<ForecastEvaluation> {
    let official = evaluate_snapshot(snapshot)?;
    let source_revision = snapshot.content_revision;
    if !include_drafts {
        return Ok(ForecastEvaluation { official, draft_scenario: None, unquantified_draft_ids: Vec::new(), source_revision });
    }
    let selected: HashSet<&str> = snapshot.balances.iter().map(|b| b.account_id.as_str()).collect();
    let through = snapshot.context.horizon.clone().unwrap_or_else(|| snapshot.as_of.clone());
    let mut unquantified: BTreeSet<String> = BTreeSet::new();
    let mut effects = Vec::new();
    for draft in &snapshot.drafts {
        match &draft.payload {
            DraftPayloadEnvelope::Supported { payload, .. } => match effect(snapshot, &draft.id, payload, &selected, &through) {
                Some(effect) => effects.push(effect),
                None => { unquantified.insert(draft.id.clone()); }
            },
            _ => { unquantified.insert(draft.id.clone()); }
        }
    }
    // Competing claims are not resolved by array order.
    let mut by_original: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut by_bill: BTreeMap<String, (i64, Vec<String>)> = BTreeMap::new();
    let mut by_reserve: BTreeMap<String, (i64, Vec<String>)> = BTreeMap::new();
    for effect in &effects {
        if let Some(original) = &effect.original {
            by_original.entry(original.id.clone()).or_default().push(effect.draft_id.clone());
        }
        if let Some(change) = &effect.replacement {
            if let Some(bill) = &change.obligation_id {
                let entry = by_bill.entry(bill.clone()).or_default();
                entry.0 += change.amount;
                entry.1.push(effect.draft_id.clone());
            }
            if let Some((reserve, allocated)) = &change.reserve {
                let entry = by_reserve.entry(reserve.clone()).or_default();
                entry.0 += allocated;
                entry.1.push(effect.draft_id.clone());
            }
        }
    }
    for ids in by_original.values().filter(|ids| ids.len() > 1) {
        unquantified.extend(ids.iter().cloned());
    }
    for (bill_id, (total, ids)) in &by_bill {
        let remaining = snapshot.state.obligations.iter().find(|o| o.id == *bill_id).map_or(0, |o| o.remaining_amount);
        if *total > remaining {
            unquantified.extend(ids.iter().cloned());
        }
    }
    for (reserve_id, (total, ids)) in &by_reserve {
        let reserve = snapshot.state.reserves.iter().find(|r| r.id == *reserve_id);
        let held: i64 = snapshot.state.bill_earmarks.iter()
            .filter(|e| e.reserve_id == *reserve_id && e.status == EarmarkStatus::Active)
            .map(|e| e.held_amount)
            .sum();
        if *total > reserve.map_or(0, |r| r.remaining_amount - held) {
            unquantified.extend(ids.iter().cloned());
        }
    }

    let mut scenario_snapshot = snapshot.clone();
    let selected_owned: HashSet<String> = selected.iter().map(|s| s.to_string()).collect();
    for effect in effects.iter().filter(|e| !unquantified.contains(&e.draft_id)) {
        if let Some(original) = &effect.original {
            reverse(&mut scenario_snapshot, original, &selected_owned);
        }
        if let Some(change) = &effect.replacement {
            apply(&mut scenario_snapshot, &effect.draft_id, change);
        }
    }
    let mut scenario = evaluate_snapshot(&scenario_snapshot)?;
    // An unconfirmed positive delta never makes more money spendable.
    if let (Some(simulated), Some(posted)) = (scenario.available, official.available) {
        scenario.available = Some(simulated.min(posted));
    }
    if let (Some(simulated), Some(posted)) = (scenario.predicted_remainder, official.predicted_remainder) {
        scenario.predicted_remainder = Some(simulated.min(posted));
    }
    // Draft previews stay in the numeric readouts; the chart is official only.
    scenario.timeline = None;
    Ok(ForecastEvaluation { official, draft_scenario: Some(scenario), unquantified_draft_ids: unquantified.into_iter().collect(), source_revision })
}
