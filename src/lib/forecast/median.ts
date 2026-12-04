import type { BucketShare, ForecastResult, ForecastSnapshot } from './types';
import { NativeAppError } from '$lib/errors';
import { isoToDays } from './civil';
import { calculateAvailable, protectedAmounts, safe } from './availability';

// Twin of src-tauri/src/database/domains/forecast/median.rs (BigInt for its i128).
const SAMPLE_WINDOW_WEEKS = 12;
const MIN_SAMPLE_WEEKS = 8;
export const ZERO_MEDIAN_NOTICE = 'zero-median-with-spending';

const weekStart = (days: number) => days - (((days + 3) % 7) + 7) % 7;
const ceilDiv = (numerator: bigint, denominator: bigint) => (numerator + denominator - 1n) / denominator;

function bucketOrder(a: string | null, b: string | null): number {
	if (a !== null && b !== null) return a < b ? -1 : a > b ? 1 : 0;
	return a === null ? (b === null ? 0 : 1) : -1;
}

function coveredWeeks(snapshot: ForecastSnapshot, currentWeek: number): number[] {
	const ranges = snapshot.state.coverage.map((r) => ({ from: isoToDays(r.from), through: isoToDays(r.through), complete: r.complete }));
	const covered = (d: number) =>
		ranges.some((r) => r.complete && r.from <= d && d <= r.through) && !ranges.some((r) => !r.complete && r.from <= d && d <= r.through);
	const weeks: number[] = [];
	for (let k = 1; k <= SAMPLE_WINDOW_WEEKS; k++) {
		const start = currentWeek - 7 * k;
		if (Array.from({ length: 7 }, (_, i) => start + i).every(covered)) weeks.push(start);
	}
	return weeks;
}

export function predictWeeklySpending(snapshot: ForecastSnapshot, input: ForecastResult): ForecastResult {
	const result: ForecastResult = structuredClone(input);
	if (result.available === null) return result;
	const available = result.available;
	const weeks = coveredWeeks(snapshot, weekStart(isoToDays(snapshot.asOf)));
	result.sampleWeeks = weeks.length;
	if (weeks.length < MIN_SAMPLE_WEEKS) {
		result.context.reason = 'history-incomplete';
		return result;
	}
	const weekly = new Map<number, bigint>(weeks.map((w) => [w, 0n]));
	const byBucket = new Map<string | null, bigint>();
	for (const expense of snapshot.history) {
		const week = weekStart(isoToDays(expense.date));
		if (!weekly.has(week)) continue;
		const refunded = expense.refunds.reduce((sum, r) => sum + BigInt(r.amount), 0n);
		let net = BigInt(expense.amount) - refunded;
		if (net < 0n) net = 0n;
		weekly.set(week, weekly.get(week)! + net);
		byBucket.set(expense.bucketId, (byBucket.get(expense.bucketId) ?? 0n) + net);
	}
	const totals = [...weekly.values()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	const n = totals.length;
	const medianTwice = n % 2 === 0 ? totals[n / 2 - 1] + totals[n / 2] : 2n * totals[(n - 1) / 2];
	const days = BigInt(result.context.days);
	const baseline = ceilDiv(medianTwice * days, 14n);
	const totalWeight = [...byBucket.values()].reduce((sum, w) => sum + w, 0n);
	const horizon = result.context.horizon;
	if (horizon === null) throw new NativeAppError('invalid_input');
	const reserves = protectedAmounts(snapshot, result.obligations);
	let additional = 0n;
	const breakdown: BucketShare[] = [];
	if (totalWeight > 0n) {
		const denominator = 14n * totalWeight;
		const buckets = [...byBucket.keys()].sort(bucketOrder);
		const rows = buckets.map((bucketId) => {
			const weight = byBucket.get(bucketId)!;
			const reserveOffset = reserves.filter((r) => r.bucketId !== null && r.bucketId === bucketId).reduce((sum, r) => sum + r.amount, 0);
			const obligationOffset = result.obligations
				.filter((d) => d.treatment === 'ordinary' && d.bucketId !== null && d.bucketId === bucketId && d.date >= snapshot.asOf && d.date < horizon)
				.reduce((sum, d) => sum + d.amount, 0);
			const interval = medianTwice * days * weight;
			let numerator = interval - denominator * (BigInt(reserveOffset) + BigInt(obligationOffset));
			if (numerator < 0n) numerator = 0n;
			return { bucketId, weight, interval, numerator, reserveOffset, obligationOffset };
		});
		additional = ceilDiv(rows.reduce((sum, r) => sum + r.numerator, 0n), denominator);
		const shares = rows.map((r) => r.numerator / denominator);
		const order = rows.map((_, i) => i).sort((a, b) => {
			const ra = rows[a].numerator % denominator, rb = rows[b].numerator % denominator;
			return ra > rb ? -1 : ra < rb ? 1 : bucketOrder(rows[a].bucketId, rows[b].bucketId);
		});
		const deficit = Number(additional - shares.reduce((sum, s) => sum + s, 0n));
		for (const index of order.slice(0, deficit)) shares[index] += 1n;
		rows.forEach((r, i) => breakdown.push({
			bucketId: r.bucketId, historicalWeight: r.weight.toString(), intervalNumerator: r.interval.toString(),
			denominator: denominator.toString(), reserveOffset: r.reserveOffset, obligationOffset: r.obligationOffset, additional: safe(shares[i])
		}));
	}
	if (medianTwice === 0n && totalWeight > 0n) result.notices.push(ZERO_MEDIAN_NOTICE);
	const predicted = safe(additional);
	result.medianWeeklyTwice = medianTwice.toString();
	result.baselineInterval = safe(baseline);
	result.predictedAdditional = predicted;
	result.predictedRemainder = safe(BigInt(available) - BigInt(predicted));
	result.bucketBreakdown = breakdown;
	if (result.timeline) {
		result.timeline.predictedAdditional = predicted;
		result.timeline.projectedEndpoint = safe(BigInt(result.timeline.intervalSpendToDate) + BigInt(predicted));
	}
	return result;
}

/** A and P from the same snapshot, as native `evaluate_snapshot`. */
export function evaluateSnapshot(snapshot: ForecastSnapshot): ForecastResult {
	return predictWeeklySpending(snapshot, calculateAvailable(snapshot));
}
