//! Section 8: the aggregate weekly median drives the baseline; bucket shares
//! only attribute it. All intermediates are exact (i128 numerators over the
//! common denominator 14·W) and round once.
use std::collections::{BTreeMap, HashSet};

use crate::database::domains::civil_date::iso_to_days;
use crate::database::types::IsoDate;
use crate::database::{DbError, DbResult, ErrorCode};

use super::availability::{protected_amounts, safe};
use super::types::*;

const SAMPLE_WINDOW_WEEKS: i64 = 12;
const MIN_SAMPLE_WEEKS: i64 = 8;
pub const ZERO_MEDIAN_NOTICE: &str = "zero-median-with-spending";

fn day(value: &str) -> DbResult<i64> {
    Ok(iso_to_days(&IsoDate::parse(value).map_err(DbError::new)?))
}

/// Monday of the civil week containing `days` (1970-01-01 was a Thursday).
fn week_start(days: i64) -> i64 {
    days - (days + 3).rem_euclid(7)
}

fn covered_weeks(state: &ForecastState, current_week: i64) -> DbResult<Vec<i64>> {
    let mut ranges = Vec::new();
    for range in &state.coverage {
        ranges.push((day(&range.from)?, day(&range.through)?, range.complete));
    }
    let covered = |d: i64| {
        ranges.iter().any(|&(from, through, complete)| complete && from <= d && d <= through)
            && !ranges.iter().any(|&(from, through, complete)| !complete && from <= d && d <= through)
    };
    Ok((1..=SAMPLE_WINDOW_WEEKS)
        .map(|k| current_week - 7 * k)
        .filter(|&start| (start..start + 7).all(covered))
        .collect())
}

fn ceil_div(numerator: i128, denominator: i128) -> i128 {
    (numerator + denominator - 1).div_euclid(denominator)
}

/// Bucket order for display ties: stable id ascending, uncategorized last.
fn bucket_order(a: &Option<String>, b: &Option<String>) -> std::cmp::Ordering {
    match (a, b) {
        (Some(x), Some(y)) => x.cmp(y),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => std::cmp::Ordering::Equal,
    }
}

pub fn predict_weekly_spending(snapshot: &ForecastSnapshot, mut result: ForecastResult) -> DbResult<ForecastResult> {
    let Some(available) = result.available else { return Ok(result) };
    let as_of = day(&snapshot.as_of)?;
    let weeks = covered_weeks(&snapshot.state, week_start(as_of))?;
    result.sample_weeks = weeks.len() as i64;
    if result.sample_weeks < MIN_SAMPLE_WEEKS {
        result.context.reason = ForecastReason::HistoryIncomplete;
        return Ok(result);
    }
    let included: HashSet<i64> = weeks.iter().copied().collect();
    let mut weekly: BTreeMap<i64, i128> = weeks.iter().map(|&w| (w, 0)).collect();
    let mut by_bucket: BTreeMap<Option<String>, i128> = BTreeMap::new();
    for expense in &snapshot.history {
        let week = week_start(day(&expense.date)?);
        if !included.contains(&week) {
            continue;
        }
        // A linked refund lowers its own expense, never below zero.
        let refunded: i128 = expense.refunds.iter().map(|r| r.amount as i128).sum();
        let net = (expense.amount as i128 - refunded).max(0);
        *weekly.get_mut(&week).expect("included week") += net;
        *by_bucket.entry(expense.bucket_id.clone()).or_default() += net;
    }
    let mut totals: Vec<i128> = weekly.into_values().collect();
    totals.sort_unstable();
    let n = totals.len();
    let median_twice = if n % 2 == 0 { totals[n / 2 - 1] + totals[n / 2] } else { 2 * totals[n / 2] };
    let days = result.context.days as i128;
    let baseline = ceil_div(median_twice * days, 14);
    let total_weight: i128 = by_bucket.values().sum();

    let horizon = result.context.horizon.clone().ok_or_else(|| DbError::new(ErrorCode::InvalidInput))?;
    let reserves = protected_amounts(snapshot, &result.obligations);
    let mut additional = 0i128;
    let mut breakdown = Vec::new();
    if total_weight > 0 {
        let denominator = 14 * total_weight;
        let mut numerators = Vec::new();
        for (bucket, weight) in &by_bucket {
            let reserve_offset: i64 = reserves.iter().filter(|r| r.1.is_some() && r.1 == *bucket).map(|r| r.2).sum();
            // Only ordinary items from today through the day before receipt offset a share.
            let obligation_offset: i64 = result.obligations.iter()
                .filter(|d| d.treatment == OutflowTreatment::Ordinary && d.bucket_id.is_some() && d.bucket_id == *bucket
                    && d.date.as_str() >= snapshot.as_of.as_str() && d.date < horizon)
                .map(|d| d.amount)
                .sum();
            let interval = median_twice * days * weight;
            let numerator = (interval - denominator * (reserve_offset as i128 + obligation_offset as i128)).max(0);
            numerators.push((bucket.clone(), *weight, interval, numerator, reserve_offset, obligation_offset));
        }
        additional = ceil_div(numerators.iter().map(|x| x.3).sum(), denominator);
        // Largest remainder: display shares sum to U, never feed back into it.
        let mut shares: Vec<i128> = numerators.iter().map(|x| x.3 / denominator).collect();
        let mut order: Vec<usize> = (0..numerators.len()).collect();
        order.sort_by(|&a, &b| (numerators[b].3 % denominator).cmp(&(numerators[a].3 % denominator)).then_with(|| bucket_order(&numerators[a].0, &numerators[b].0)));
        let deficit = (additional - shares.iter().sum::<i128>()) as usize;
        for &index in order.iter().take(deficit) {
            shares[index] += 1;
        }
        let mut sorted: Vec<usize> = (0..numerators.len()).collect();
        sorted.sort_by(|&a, &b| bucket_order(&numerators[a].0, &numerators[b].0));
        for index in sorted {
            let (bucket, weight, interval, _, reserve_offset, obligation_offset) = &numerators[index];
            breakdown.push(BucketShare {
                bucket_id: bucket.clone(), historical_weight: weight.to_string(), interval_numerator: interval.to_string(),
                denominator: denominator.to_string(), reserve_offset: *reserve_offset, obligation_offset: *obligation_offset,
                additional: safe(shares[index])?,
            });
        }
    }
    if median_twice == 0 && total_weight > 0 {
        result.notices.push(ZERO_MEDIAN_NOTICE.to_owned());
    }
    let additional = safe(additional)?;
    result.median_weekly_twice = Some(median_twice.to_string());
    result.baseline_interval = Some(safe(baseline)?);
    result.predicted_additional = Some(additional);
    result.predicted_remainder = Some(safe(available as i128 - additional as i128)?);
    result.bucket_breakdown = breakdown;
    if let Some(timeline) = result.timeline.as_mut() {
        timeline.predicted_additional = Some(additional);
        timeline.projected_endpoint = Some(safe(timeline.interval_spend_to_date as i128 + additional as i128)?);
    }
    Ok(result)
}
