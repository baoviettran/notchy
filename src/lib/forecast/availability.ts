import type {
	ForecastDeduction, ForecastResult, ForecastSnapshot, ForecastTimeline, KnownFutureOutflow, OutflowTreatment
} from './types';
import { NativeAppError } from '$lib/errors';
import { daysToIso, isoToDays } from './civil';

// Twin of src-tauri/src/database/domains/forecast/availability.rs; the shared
// fixture src/tests/fixtures/forecast-calculation.json keeps them identical.
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

export function safe(value: bigint): number {
	if (value > MAX_SAFE || value < -MAX_SAFE) throw new NativeAppError('amount_out_of_range');
	return Number(value);
}

const byDateThenId = (a: { date: string; id: string }, b: { date: string; id: string }) =>
	a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

const settledPart = (outflow: KnownFutureOutflow) => Math.min(outflow.settledAmount ?? outflow.amount, outflow.amount);

export function collectDeductions(snapshot: ForecastSnapshot): ForecastDeduction[] {
	const through = snapshot.context.horizon ?? snapshot.asOf;
	const selected = new Set(snapshot.balances.map((b) => b.accountId));
	const leaves = (account: string, destination: string | null) => selected.has(account) && (destination === null || !selected.has(destination));
	const deductions: ForecastDeduction[] = [];
	const coveredBills = new Set<string>();
	for (const bill of snapshot.state.obligations) {
		if (bill.status !== 'open' || !leaves(bill.accountId, bill.transferAccountId)) continue;
		coveredBills.add(bill.id);
		const treatment: OutflowTreatment = bill.treatment;
		let amount: number, date: string;
		if (bill.dueDate <= through) {
			[amount, date] = [bill.remainingAmount, bill.dueDate];
		} else {
			const payments: KnownFutureOutflow[] = snapshot.futureOutflows.filter((f) => f.obligationId === bill.id);
			const paid = payments.reduce((sum, f) => sum + settledPart(f), 0);
			[amount, date] = [Math.min(paid, bill.remainingAmount), payments[0]?.effectiveDate ?? bill.dueDate];
		}
		if (amount > 0) deductions.push({ id: `bill:${bill.id}`, kind: 'bill', date, amount, bucketId: bill.bucketId, treatment });
	}
	for (const item of snapshot.scheduled.items) {
		if (!leaves(item.accountId, item.transferAccountId)) continue;
		deductions.push({ id: `schedule:${item.scheduleId}:${item.originalDate}`, kind: 'schedule', date: item.originalDate, amount: item.amount, bucketId: item.bucketId, treatment: 'scheduled' });
	}
	for (const outflow of snapshot.futureOutflows) {
		// A covered bill already counts the settled part; only the surplus is new.
		const covered = outflow.obligationId !== null && coveredBills.has(outflow.obligationId);
		const amount = covered ? outflow.amount - settledPart(outflow) : outflow.amount;
		if (amount <= 0) continue;
		deductions.push({ id: `transaction:${outflow.transactionId}`, kind: 'transaction', date: outflow.effectiveDate, amount, bucketId: outflow.bucketId, treatment: outflow.treatment });
	}
	return deductions.sort(byDateThenId);
}

export function protectedAmounts(snapshot: ForecastSnapshot, deductions: ForecastDeduction[]): Array<{ reserveId: string; bucketId: string | null; amount: number }> {
	const through = snapshot.context.horizon ?? snapshot.asOf;
	const deductionIds = new Set(deductions.map((d) => d.id));
	const billsInC = new Set(snapshot.state.obligations.filter((o) => o.dueDate <= through && deductionIds.has(`bill:${o.id}`)).map((o) => o.id));
	const earmarksInC = new Set(snapshot.state.billEarmarks.filter((e) => e.status === 'active' && billsInC.has(e.obligationId)).map((e) => e.id));
	return snapshot.state.reserves.map((reserve) => {
		const heldInC = snapshot.state.billEarmarks.filter((e) => e.reserveId === reserve.id && earmarksInC.has(e.id)).reduce((sum, e) => sum + e.heldAmount, 0);
		const pending = snapshot.pendingAllocations
			.filter((a) => a.reserveId === reserve.id && a.effectiveDate <= through && (a.earmarkId === null || !earmarksInC.has(a.earmarkId)))
			.reduce((sum, a) => sum + a.amount, 0);
		return { reserveId: reserve.id, bucketId: reserve.bucketId, amount: Math.max(reserve.remainingAmount - heldInC - pending, 0) };
	});
}

function timeline(snapshot: ForecastSnapshot, available: number): ForecastTimeline {
	const asOf = isoToDays(snapshot.asOf);
	let start: number, provisional: boolean;
	if (snapshot.lastReceiptDate !== null) {
		[start, provisional] = [isoToDays(snapshot.lastReceiptDate), false];
	} else {
		const first = snapshot.history.reduce<number | null>((min, e) => { const d = isoToDays(e.date); return min === null || d < min ? d : min; }, null);
		[start, provisional] = [first === null ? asOf - 30 : Math.min(first, asOf - 30), true];
	}
	const daily = Array.from({ length: asOf - start + 1 }, () => 0n);
	for (const expense of snapshot.history) {
		const expenseDay = isoToDays(expense.date);
		if (expenseDay < start) continue;
		daily[expenseDay - start] += BigInt(expense.amount);
		let remaining = expense.amount;
		for (const refund of expense.refunds) {
			const netted = Math.min(refund.amount, remaining);
			remaining -= netted;
			const refundDay = Math.max(isoToDays(refund.date), start);
			if (refundDay <= asOf) daily[refundDay - start] -= BigInt(netted);
		}
	}
	let cumulative = 0n;
	const dailyCumulative = daily.map((amount, offset) => {
		cumulative += amount;
		return { date: daysToIso(start + offset), cumulative: safe(cumulative) };
	});
	const spend = safe(cumulative);
	return {
		intervalStart: daysToIso(start), provisional, intervalSpendToDate: spend, dailyCumulative,
		reference: safe(BigInt(spend) + BigInt(available)), predictedAdditional: null, projectedEndpoint: null
	};
}

export function calculateAvailable(snapshot: ForecastSnapshot): ForecastResult {
	const deductions = collectDeductions(snapshot);
	const sum = (values: number[]) => values.reduce((total, v) => total + BigInt(v), 0n);
	const balance = safe(sum(snapshot.balances.map((b) => b.amount)));
	const committed = safe(sum(deductions.map((d) => d.amount)));
	const protectedReserves = safe(sum(protectedAmounts(snapshot, deductions).map((r) => r.amount)));
	const buffer = snapshot.state.settings.buffer;
	const context = { ...snapshot.context };
	if (snapshot.unbackedReserveIds.length > 0) context.reason = 'conflict';
	const total = safe(BigInt(balance) - BigInt(committed) - BigInt(protectedReserves) - BigInt(buffer));
	const ready = context.reason === 'ready' || context.reason === 'history-incomplete';
	return {
		context, balances: snapshot.balances, obligations: deductions, protectedReserves, buffer,
		available: ready ? total : null, predictedAdditional: null, predictedRemainder: null, medianWeeklyTwice: null,
		baselineInterval: null, sampleWeeks: 0, bucketBreakdown: [], notices: [], timeline: ready ? timeline(snapshot, total) : null
	};
}
