import type { DatabaseService } from '../service';
import type {
	AccountBalance,
	ForecastContext,
	ForecastSnapshot,
	ForecastState,
	HistoryExpense,
	HistoryRefund,
	KnownFutureOutflow,
	OutflowTreatment,
	PendingAllocation,
	ScheduledExpansion,
	ScheduledObligation
} from '$lib/forecast/types';
import type { ScheduleFrequency } from '$lib/utils/schedule_next_due';
import { isoToDays } from '$lib/forecast/civil';
import { nextDueDate } from '$lib/utils/schedule_next_due';
import { getBalanceAsOf } from './accounts';
import { loadForecastState } from './forecast';
import { baseline, listDrafts } from './drafts';
import type { DraftBaseline } from '$lib/drafts/types';

// Daily frequencies stay far below this; hitting it means the expansion is partial.
const MAX_SCHEDULED_OCCURRENCES = 366;

// Twin of native resolve_horizon: eligibility is recomputed from settings, not loaded state.
function resolveHorizon(state: ForecastState, asOf: string): ForecastContext {
	const selected = new Set(state.settings.selectedAccountIds);
	const eligible = new Set(
		state.sources.filter((s) => s.enabled && s.fundsSpending && selected.has(s.accountId)).map((s) => s.id)
	);
	const paused = (reason: ForecastContext['reason']): ForecastContext => ({ asOf, horizon: null, days: 0, reason });
	let nearest: string | null = null;
	for (const occurrence of state.occurrences) {
		if (occurrence.status !== 'expected' || !eligible.has(occurrence.sourceId)) continue;
		if (occurrence.expectedDate <= asOf) return paused('receipt-due');
		if (nearest === null || occurrence.expectedDate < nearest) nearest = occurrence.expectedDate;
	}
	if (nearest === null) return paused('no-source');
	return { asOf, horizon: nearest, days: isoToDays(nearest) - isoToDays(asOf), reason: 'ready' };
}

interface ScheduleRow {
	id: string;
	kind: 'expense' | 'transfer';
	account_id: string;
	transfer_account_id: string | null;
	amount: number;
	frequency: ScheduleFrequency;
	first: string;
	end_date: string | null;
	bucket_id: string | null;
}

// Twin of native expand_scheduled_obligations: expand in memory so a skipped
// occurrence is the only thing that disappears, not the whole backlog.
async function expandScheduledObligations(tx: DatabaseService, horizon: string): Promise<ScheduledExpansion> {
	const schedules = await tx.query<ScheduleRow>(
		`SELECT s.id, s.kind, s.account_id, s.transfer_account_id, s.amount, s.frequency,
		        COALESCE(s.next_due_date, s.start_date) AS first, s.end_date, g.type_id AS bucket_id
		 FROM schedules s LEFT JOIN category_tags g ON g.id = s.tag_id
		 WHERE s.deleted_at IS NULL AND s.enabled = 1 AND s.completed = 0 AND s.kind IN ('expense', 'transfer')
		 ORDER BY s.id`
	);
	const items: ScheduledObligation[] = [];
	let incomplete = false;
	schedules: for (const schedule of schedules) {
		let date = schedule.first;
		while (date <= horizon) {
			if (schedule.end_date !== null && date > schedule.end_date) break;
			const [posted] = await tx.query(
				'SELECT 1 FROM schedule_occurrence_links WHERE schedule_id = ? AND original_date = ? AND transaction_id IS NOT NULL',
				[schedule.id, date]
			);
			if (!posted) {
				if (items.length === MAX_SCHEDULED_OCCURRENCES) {
					incomplete = true;
					break schedules;
				}
				items.push({
					scheduleId: schedule.id,
					originalDate: date,
					kind: schedule.kind,
					accountId: schedule.account_id,
					transferAccountId: schedule.transfer_account_id,
					amount: schedule.amount,
					bucketId: schedule.bucket_id
				});
			}
			date = nextDueDate(date, schedule.frequency);
		}
	}
	items.sort((a, b) =>
		a.originalDate !== b.originalDate
			? a.originalDate < b.originalDate ? -1 : 1
			: a.scheduleId < b.scheduleId ? -1 : a.scheduleId > b.scheduleId ? 1 : 0
	);
	return { items, incomplete };
}

interface OutflowRow {
	id: string;
	date: string;
	account_id: string;
	transfer_account_id: string | null;
	amount: number;
	kind: string;
	type_id: string | null;
	obligation_id: string | null;
	settled_amount: number | null;
	schedule_occurrence_id: string | null;
	exceptional: number;
}

interface ExpenseRow {
	id: string;
	date: string;
	account_id: string;
	amount: number;
	type_id: string | null;
}

interface PendingAllocationRow {
	transaction_id: string;
	reserve_id: string;
	earmark_id: string | null;
	date: string;
	amount: number;
}

async function unbackedReserveIds(tx: DatabaseService, state: ForecastState): Promise<string[]> {
	const ids: string[] = [];
	for (const reserve of state.reserves) {
		const [active] = await tx.query(
			'SELECT 1 FROM accounts WHERE id = ? AND deleted_at IS NULL AND archived = 0',
			[reserve.accountId]
		);
		if (!active || !state.settings.selectedAccountIds.includes(reserve.accountId)) ids.push(reserve.id);
	}
	ids.sort();
	return ids;
}

/**
 * Twin of native load_forecast_snapshot. Every query runs inside one read
 * transaction so A and P never mix rows from different revisions.
 */
export async function loadForecastSnapshot(db: DatabaseService, asOf: string): Promise<ForecastSnapshot> {
	return db.transaction(async (tx) => {
		const state = await loadForecastState(tx, asOf);
		const context = resolveHorizon(state, asOf);
		const through = context.horizon ?? asOf;

		const live = new Set(
			(await tx.query<{ id: string }>('SELECT id FROM accounts WHERE deleted_at IS NULL AND archived = 0')).map((r) => r.id)
		);
		const selected = state.settings.selectedAccountIds.filter((id) => live.has(id)).sort();
		const selectedSet = new Set(selected);
		const isSelected = (id: string) => selectedSet.has(id);

		const balances: AccountBalance[] = [];
		for (const accountId of selected) balances.push({ accountId, amount: await getBalanceAsOf(tx, accountId, asOf) });

		const outflowRows = await tx.query<OutflowRow>(
			`SELECT t.id, t.date, t.account_id, t.transfer_account_id, t.amount, t.kind, g.type_id,
			        s.obligation_id, s.amount AS settled_amount,
			        CASE WHEN l.schedule_id IS NULL THEN NULL ELSE l.schedule_id || ':' || l.original_date END AS schedule_occurrence_id,
			        EXISTS (SELECT 1 FROM forecast_exceptional_transactions x WHERE x.transaction_id = t.id) AS exceptional
			 FROM transactions t
			 LEFT JOIN category_tags g ON g.id = t.tag_id
			 LEFT JOIN obligation_settlements s ON s.transaction_id = t.id
			 LEFT JOIN schedule_occurrence_links l ON l.transaction_id = t.id
			 WHERE t.deleted_at IS NULL AND t.kind IN ('expense', 'transfer') AND t.date > ? AND t.date <= ?
			 ORDER BY t.date, t.id`,
			[asOf, through]
		);
		const futureOutflows: KnownFutureOutflow[] = outflowRows
			.filter((row) => isSelected(row.account_id) && (row.transfer_account_id === null || !isSelected(row.transfer_account_id)))
			.map((row) => {
				const treatment: OutflowTreatment =
					row.exceptional === 1
						? 'exceptional'
						: row.schedule_occurrence_id !== null
							? 'scheduled'
							: row.kind === 'expense' && row.type_id !== null
								? 'ordinary'
								: 'unclassified';
				return {
					transactionId: row.id,
					effectiveDate: row.date,
					accountId: row.account_id,
					transferAccountId: row.transfer_account_id,
					amount: row.amount,
					bucketId: row.type_id,
					treatment,
					obligationId: row.obligation_id,
					settledAmount: row.settled_amount,
					scheduleOccurrenceId: row.schedule_occurrence_id
				};
			});

		const pendingAllocations: PendingAllocation[] = (
			await tx.query<PendingAllocationRow>(
				`SELECT a.transaction_id, a.reserve_id, a.earmark_id, t.date, a.amount FROM reserve_allocations a
				 JOIN transactions t ON t.id = a.transaction_id AND t.deleted_at IS NULL
				 WHERE t.date > ? ORDER BY t.date, a.transaction_id`,
				[asOf]
			)
		).map((row) => ({
			transactionId: row.transaction_id,
			reserveId: row.reserve_id,
			earmarkId: row.earmark_id,
			effectiveDate: row.date,
			amount: row.amount
		}));

		const eligibleSources = new Set(
			state.sources.filter((s) => s.enabled && s.fundsSpending && isSelected(s.accountId)).map((s) => s.id)
		);
		const receiptDates = new Map(
			(await tx.query<{ id: string; date: string }>(
				"SELECT id, date FROM transactions WHERE deleted_at IS NULL AND kind = 'income'"
			)).map((r) => [r.id, r.date])
		);
		let lastReceiptDate: string | null = null;
		for (const occurrence of state.occurrences) {
			if (occurrence.status !== 'received' || !eligibleSources.has(occurrence.sourceId)) continue;
			const received =
				occurrence.receivedTransactionId !== null ? receiptDates.get(occurrence.receivedTransactionId) : undefined;
			const date = received ?? occurrence.expectedDate;
			if (date <= asOf && (lastReceiptDate === null || date > lastReceiptDate)) lastReceiptDate = date;
		}

		// Section 8 eligibility: posted expenses from selected cash, excluding
		// exceptional purchases, linked schedule occurrences and exceptional bills.
		const expenses = await tx.query<ExpenseRow>(
			`SELECT t.id, t.date, t.account_id, t.amount, g.type_id FROM transactions t
			 LEFT JOIN category_tags g ON g.id = t.tag_id
			 WHERE t.deleted_at IS NULL AND t.kind = 'expense' AND t.date <= ?
			   AND NOT EXISTS (SELECT 1 FROM forecast_exceptional_transactions x WHERE x.transaction_id = t.id)
			   AND NOT EXISTS (SELECT 1 FROM schedule_occurrence_links l WHERE l.transaction_id = t.id)
			   AND NOT EXISTS (SELECT 1 FROM obligation_settlements s JOIN forecast_obligations o ON o.id = s.obligation_id
			                   WHERE s.transaction_id = t.id AND o.treatment = 'exceptional')
			 ORDER BY t.date, t.id`,
			[asOf]
		);
		const refunds = new Map<string, HistoryRefund[]>();
		const refundRows = await tx.query<{ refund_of_id: string; date: string; amount: number }>(
			`SELECT refund_of_id, date, amount FROM transactions
			 WHERE deleted_at IS NULL AND kind = 'refund' AND refund_of_id IS NOT NULL AND date <= ? ORDER BY date, id`,
			[asOf]
		);
		for (const row of refundRows) {
			const list = refunds.get(row.refund_of_id);
			if (list) list.push({ date: row.date, amount: row.amount });
			else refunds.set(row.refund_of_id, [{ date: row.date, amount: row.amount }]);
		}
		const history: HistoryExpense[] = expenses
			.filter((row) => isSelected(row.account_id))
			.map((row) => ({
				transactionId: row.id,
				date: row.date,
				amount: row.amount,
				bucketId: row.type_id,
				refunds: refunds.get(row.id) ?? []
			}));

		const drafts = (await listDrafts(tx)).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
		const draftBaselines: DraftBaseline[] = [];
		for (const draft of drafts) {
			const original = draft.decoding === 'supported' ? draft.payload.transactionId : null;
			if (original === null) continue;
			// A deleted original has no baseline; the scenario treats that edit as stale.
			const current = await baseline(tx, original).catch(() => null);
			if (current && !draftBaselines.some((b) => JSON.stringify(b) === JSON.stringify(current))) draftBaselines.push(current);
		}
		const linkedTransactionIds = (
			await tx.query<{ transaction_id: string }>(
				'SELECT transaction_id FROM obligation_settlements UNION SELECT transaction_id FROM reserve_allocations ORDER BY 1'
			)
		).map((r) => r.transaction_id);
		const tagBuckets: Record<string, string> = {};
		for (const row of await tx.query<{ id: string; type_id: string }>('SELECT id, type_id FROM category_tags WHERE deleted_at IS NULL'))
			tagBuckets[row.id] = row.type_id;
		const accountIds = (await tx.query<{ id: string }>('SELECT id FROM accounts WHERE deleted_at IS NULL ORDER BY id')).map((r) => r.id);

		const scheduled = await expandScheduledObligations(tx, through);
		const unbacked = await unbackedReserveIds(tx, state);

		return {
			asOf,
			context,
			state,
			balances,
			history,
			futureOutflows,
			scheduled,
			pendingAllocations,
			unbackedReserveIds: unbacked,
			lastReceiptDate,
			drafts,
			draftBaselines,
			linkedTransactionIds,
			tagBuckets,
			accountIds,
			contentRevision: state.contentRevision
		};
	});
}
