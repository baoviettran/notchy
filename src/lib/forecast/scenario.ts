// Twin of src-tauri/src/database/domains/forecast/scenario.rs: an in-memory copy
// of the snapshot is adjusted and re-evaluated; nothing is written.
import type {
	ForecastEvaluation,
	ForecastSnapshot,
	KnownFutureOutflow,
	OutflowTreatment,
	PendingAllocation
} from './types';
import type { Transaction } from '$lib/native/contracts.generated';
import type { DraftPayloadV1 } from '$lib/drafts/types';
import { parseDraftAmount } from '$lib/drafts/amount';
import { evaluateSnapshot } from './median';

type Phase = 'incurred' | 'future' | 'later';

interface ReserveClaim {
	reserveId: string;
	allocated: number;
}

interface Replacement {
	accountId: string;
	transferAccountId: string | null;
	date: string;
	amount: number;
	outflow: boolean;
	phase: Phase;
	bucketId: string | null;
	exceptional: boolean;
	obligationId: string | null;
	reserve: ReserveClaim | null;
}

interface Effect {
	draftId: string;
	original: Transaction | null;
	replacement: Replacement | null;
}

const KINDS = ['expense', 'income', 'transfer', 'refund', 'adjustment'];

function kindOf(value: string): Transaction['kind'] | null {
	return KINDS.includes(value) ? (value as Transaction['kind']) : null;
}

function validDate(value: string): boolean {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
	if (!match) return false;
	const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
	if (month < 1 || month > 12) return false;
	const maxDays = month === 2
		? (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28
		: [4, 6, 9, 11].includes(month) ? 30 : 31;
	return day >= 1 && day <= maxDays;
}

/** Native `DraftBaseline` equality is structural; JSON round-trips never share references. */
function deepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
	if (Array.isArray(a) !== Array.isArray(b)) return false;
	const aKeys = Object.keys(a), bKeys = Object.keys(b);
	if (aKeys.length !== bKeys.length) return false;
	return aKeys.every((key) => Object.hasOwn(b, key) && deepEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

function bucketOf(snapshot: ForecastSnapshot, tagId: string): string | null {
	return Object.hasOwn(snapshot.tagBuckets, tagId) ? snapshot.tagBuckets[tagId] : null;
}

/** `null` means the draft cannot be valued. */
function effect(snapshot: ForecastSnapshot, id: string, payload: DraftPayloadV1, selected: Set<string>, through: string): Effect | null {
	let original: Transaction | null = null;
	if (payload.mode === 'edit') {
		const saved = payload.baseTransaction;
		if (saved === null) return null;
		// Never reverse an original that changed since the draft baseline.
		if (!snapshot.draftBaselines.some((baseline) => deepEqual(baseline, saved)) || snapshot.linkedTransactionIds.includes(saved.transaction.id)) return null;
		original = saved.transaction;
	}
	const kind = kindOf(payload.kind);
	if (kind === null) return null;
	const amount = parseDraftAmount(payload.amount, payload.parsingLocale, payload.currency);
	if (amount === null || !validDate(payload.date) || !snapshot.accountIds.includes(payload.accountId)) return null;
	const destination = payload.transferAccountId !== '' ? payload.transferAccountId : null;
	if (kind === 'transfer' && (destination === null || !snapshot.accountIds.includes(destination))) return null;
	const outflow =
		selected.has(payload.accountId) &&
		(kind === 'expense' ? true : kind === 'transfer' ? destination !== null && !selected.has(destination) : false);
	const links = payload.forecastLinks ?? null;
	const obligationId = links?.obligationId ?? null;
	let reserve: ReserveClaim | null = null;
	if (links !== null && links.reserveId !== null) {
		const allocated = parseDraftAmount(links.allocatedAmount, payload.parsingLocale, payload.currency);
		if (allocated === null) return null;
		const backing = snapshot.state.reserves.find((r) => r.id === links.reserveId);
		if (!backing || allocated > amount || backing.accountId !== payload.accountId || obligationId !== null) return null;
		reserve = { reserveId: links.reserveId, allocated };
	}
	if (obligationId !== null) {
		const bill = snapshot.state.obligations.find((o) => o.id === obligationId);
		if (!bill) return null;
		const matchesKind = (bill.kind === 'expense' && kind === 'expense') || (bill.kind === 'transfer' && kind === 'transfer');
		if (bill.status !== 'open' || !matchesKind || bill.accountId !== payload.accountId || bill.transferAccountId !== destination) return null;
	}
	const phase: Phase = payload.date <= snapshot.asOf ? 'incurred' : payload.date <= through ? 'future' : 'later';
	return {
		draftId: id,
		original,
		replacement: {
			accountId: payload.accountId,
			transferAccountId: destination,
			date: payload.date,
			amount,
			outflow,
			phase,
			bucketId: kind === 'expense' ? bucketOf(snapshot, payload.tagId) : null,
			exceptional: kind === 'expense' && links !== null && links.treatment === 'exceptional',
			obligationId,
			reserve
		}
	};
}

function adjustBalance(snapshot: ForecastSnapshot, account: string, delta: number): void {
	const balance = snapshot.balances.find((b) => b.accountId === account);
	if (balance) balance.amount += delta;
}

/** Reverse an edited original's posted or committed cash effect. */
function reverse(snapshot: ForecastSnapshot, original: Transaction, selected: Set<string>): void {
	const leaves =
		selected.has(original.account_id) &&
		(original.kind === 'expense'
			? true
			: original.kind === 'transfer'
				? original.transfer_account_id !== null && !selected.has(original.transfer_account_id)
				: false);
	if (original.date > snapshot.asOf) {
		snapshot.futureOutflows = snapshot.futureOutflows.filter((f) => f.transactionId !== original.id);
		return;
	}
	if (leaves) adjustBalance(snapshot, original.account_id, original.amount);
	else if (original.kind === 'income' || original.kind === 'refund') adjustBalance(snapshot, original.account_id, -original.amount);
	else if (original.kind === 'transfer') {
		const to = original.transfer_account_id;
		if (to !== null && selected.has(to) && !selected.has(original.account_id)) adjustBalance(snapshot, to, -original.amount);
	}
}

function apply(snapshot: ForecastSnapshot, draftId: string, change: Replacement): void {
	if (!change.outflow || change.phase === 'later') return;
	if (change.phase === 'incurred') {
		adjustBalance(snapshot, change.accountId, -change.amount);
		if (change.obligationId !== null) {
			const bill = snapshot.state.obligations.find((o) => o.id === change.obligationId);
			if (bill) bill.remainingAmount -= Math.min(change.amount, bill.remainingAmount);
			// The bill's hold is consumed with the payment, as on submit.
			const hold = snapshot.state.billEarmarks.find((e) => e.obligationId === change.obligationId && e.status === 'active');
			if (hold) {
				const funded = Math.min(change.amount, hold.heldAmount);
				hold.heldAmount -= funded;
				hold.consumedAmount += funded;
				const reserve = snapshot.state.reserves.find((r) => r.id === hold.reserveId);
				if (reserve) reserve.remainingAmount -= funded;
			}
		}
		if (change.reserve !== null) {
			const claim = change.reserve;
			const reserve = snapshot.state.reserves.find((r) => r.id === claim.reserveId);
			if (reserve) reserve.remainingAmount -= claim.allocated;
		}
		return;
	}
	const transactionId = `draft:${draftId}`;
	const treatment: OutflowTreatment = change.exceptional ? 'exceptional' : change.bucketId !== null ? 'ordinary' : 'unclassified';
	// Submit settles at most what the bill still needs.
	const bill = change.obligationId !== null ? snapshot.state.obligations.find((o) => o.id === change.obligationId) : undefined;
	const settledAmount = change.obligationId !== null ? Math.min(change.amount, bill?.remainingAmount ?? 0) : null;
	const outflow: KnownFutureOutflow = {
		transactionId,
		effectiveDate: change.date,
		accountId: change.accountId,
		transferAccountId: change.transferAccountId,
		amount: change.amount,
		bucketId: change.bucketId,
		treatment,
		obligationId: change.obligationId,
		settledAmount,
		scheduleOccurrenceId: null
	};
	snapshot.futureOutflows.push(outflow);
	const hold = change.obligationId !== null
		? snapshot.state.billEarmarks.find((e) => e.obligationId === change.obligationId && e.status === 'active') ?? null
		: null;
	let pending: PendingAllocation | null = null;
	if (hold) pending = { transactionId, reserveId: hold.reserveId, earmarkId: hold.id, effectiveDate: change.date, amount: Math.min(change.amount, hold.heldAmount) };
	else if (change.reserve !== null) pending = { transactionId, reserveId: change.reserve.reserveId, earmarkId: null, effectiveDate: change.date, amount: change.reserve.allocated };
	if (pending) snapshot.pendingAllocations.push(pending);
}

/** Official result plus, when requested, the draft scenario from the same snapshot. */
export function evaluateWithDrafts(snapshot: ForecastSnapshot, includeDrafts: boolean): ForecastEvaluation {
	const official = evaluateSnapshot(snapshot);
	const sourceRevision = snapshot.contentRevision;
	if (!includeDrafts) return { official, draftScenario: null, unquantifiedDraftIds: [], sourceRevision };
	const selected = new Set(snapshot.balances.map((b) => b.accountId));
	const through = snapshot.context.horizon ?? snapshot.asOf;
	const unquantified = new Set<string>();
	const effects: Effect[] = [];
	for (const draft of snapshot.drafts) {
		if (draft.decoding !== 'supported') {
			unquantified.add(draft.id);
			continue;
		}
		const valued = effect(snapshot, draft.id, draft.payload, selected, through);
		if (valued) effects.push(valued);
		else unquantified.add(draft.id);
	}
	// Competing claims are not resolved by array order.
	const byOriginal = new Map<string, string[]>();
	const byBill = new Map<string, { total: number; ids: string[] }>();
	const byReserve = new Map<string, { total: number; ids: string[] }>();
	const claim = (map: Map<string, { total: number; ids: string[] }>, key: string, amount: number, draftId: string) => {
		const entry = map.get(key) ?? { total: 0, ids: [] };
		entry.total += amount;
		entry.ids.push(draftId);
		map.set(key, entry);
	};
	for (const item of effects) {
		if (item.original) {
			const ids = byOriginal.get(item.original.id) ?? [];
			ids.push(item.draftId);
			byOriginal.set(item.original.id, ids);
		}
		const replacement = item.replacement;
		if (replacement?.obligationId != null) claim(byBill, replacement.obligationId, replacement.amount, item.draftId);
		if (replacement?.reserve != null) claim(byReserve, replacement.reserve.reserveId, replacement.reserve.allocated, item.draftId);
	}
	for (const ids of byOriginal.values()) if (ids.length > 1) for (const id of ids) unquantified.add(id);
	for (const [billId, entry] of byBill) {
		const remaining = snapshot.state.obligations.find((o) => o.id === billId)?.remainingAmount ?? 0;
		if (entry.total > remaining) for (const id of entry.ids) unquantified.add(id);
	}
	for (const [reserveId, entry] of byReserve) {
		const reserve = snapshot.state.reserves.find((r) => r.id === reserveId);
		const held = snapshot.state.billEarmarks
			.filter((e) => e.reserveId === reserveId && e.status === 'active')
			.reduce((sum, e) => sum + e.heldAmount, 0);
		if (entry.total > (reserve ? reserve.remainingAmount - held : 0)) for (const id of entry.ids) unquantified.add(id);
	}

	const scenarioSnapshot = structuredClone(snapshot);
	for (const item of effects) {
		if (unquantified.has(item.draftId)) continue;
		if (item.original) reverse(scenarioSnapshot, item.original, selected);
		if (item.replacement) apply(scenarioSnapshot, item.draftId, item.replacement);
	}
	const scenario = evaluateSnapshot(scenarioSnapshot);
	// An unconfirmed positive delta never makes more money spendable.
	if (scenario.available !== null && official.available !== null) scenario.available = Math.min(scenario.available, official.available);
	if (scenario.predictedRemainder !== null && official.predictedRemainder !== null) {
		scenario.predictedRemainder = Math.min(scenario.predictedRemainder, official.predictedRemainder);
	}
	// Draft previews stay in the numeric readouts; the chart is official only.
	scenario.timeline = null;
	return { official, draftScenario: scenario, unquantifiedDraftIds: [...unquantified].sort(), sourceRevision };
}
