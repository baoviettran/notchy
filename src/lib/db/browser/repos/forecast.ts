import type { DatabaseService } from '../service';
import type { MutationOptions } from '$lib/native/mutation-intent';
import type { NewTransaction as ContractNewTransaction, ScheduleFrequency } from '$lib/native/contracts.generated';
import type {
	ForecastMutation,
	ForecastMutationResult,
	ForecastState,
	SaveSettingsInput,
	SaveCoverageInput,
	SetExceptionalInput,
	SaveSourceInput,
	IncomeResolution,
	SaveObligationInput,
	SettleObligationInput,
	SaveReserveInput,
	AllocateReserveInput,
	SaveBillEarmarkInput
} from '$lib/forecast/types';
import { AppError, NativeAppError } from '$lib/errors';
import type { ErrorCode } from '$lib/native/contracts.generated';
import { ulid } from '$lib/utils/id';
import { createTransaction, type NewTransaction } from './transactions';
import { daysToIso, isoToDays } from '$lib/forecast/civil';

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
export const MAX_AMOUNT = 999_999_999_999;
const MAX_COVERAGE_RANGES = 1_000;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i;

function fail(code: ErrorCode = 'invalid_input'): never {
	throw new NativeAppError(code);
}

function requireUlid(value: string): string {
	if (!ULID.test(value)) fail('invalid_ulid');
	return value;
}

function validName(name: string): boolean {
	const length = [...name].length;
	return length >= 1 && length <= 64 && name.trim().length > 0;
}

function validAmount(amount: number): boolean {
	return Number.isInteger(amount) && amount >= 1 && amount <= MAX_AMOUNT;
}

function validRevision(value: number): boolean {
	return Number.isSafeInteger(value) && value >= 0;
}

// --- Civil dates -----------------------------------------------------------

function daysInMonth(year: number, month: number): number {
	if (month === 2) return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
	return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function isValidIsoDate(value: string): boolean {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
	if (!match) return false;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	if (month < 1 || month > 12) return false;
	return day >= 1 && day <= daysInMonth(year, month);
}

function parseIso(value: string): string {
	if (!isValidIsoDate(value)) fail('invalid_date');
	return value;
}

function ymd(value: string): [number, number, number] {
	const [year, month, day] = value.split('-').map(Number);
	return [year, month, day];
}

function nthOccurrenceDate(anchor: string, frequency: ScheduleFrequency, n: number): string {
	if (frequency === 'weekly' || frequency === 'biweekly') {
		const step = frequency === 'weekly' ? 7 : 14;
		return daysToIso(isoToDays(anchor) + step * n);
	}
	const [year, month, day] = ymd(anchor);
	const months = frequency === 'monthly' ? n : 12 * n;
	const total = year * 12 + (month - 1) + months;
	const nextYear = Math.floor(total / 12);
	const nextMonth = ((total % 12) + 12) % 12 + 1;
	return `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}-${String(Math.min(day, daysInMonth(nextYear, nextMonth))).padStart(2, '0')}`;
}

// --- Settings and state ----------------------------------------------------

interface SettingsRow {
	buffer: number;
	accounts_configured: number;
	revision: number;
}

interface StoredSource {
	id: string;
	name: string;
	amount: number;
	account_id: string;
	frequency: ScheduleFrequency;
	anchor_date: string;
	end_date: string | null;
	enabled: number;
	funds_spending: number;
	schedule_id: string | null;
}

async function contentRevision(db: DatabaseService): Promise<number> {
	const [row] = await db.query<{ content_revision: number }>('SELECT content_revision FROM forecast_settings WHERE id = 1');
	return row.content_revision;
}

async function loadSettings(db: DatabaseService) {
	const [row] = await db.query<SettingsRow>('SELECT buffer, accounts_configured, revision FROM forecast_settings WHERE id = 1');
	const selectedAccountIds = row.accounts_configured
		? (await db.query<{ account_id: string }>('SELECT account_id FROM forecast_accounts ORDER BY account_id')).map((r) => r.account_id)
		: (
				await db.query<{ id: string }>(
					"SELECT id FROM accounts WHERE deleted_at IS NULL AND archived = 0 AND type IN ('cash', 'checking') ORDER BY id"
				)
			).map((r) => r.id);
	return { selectedAccountIds, buffer: row.buffer, revision: row.revision };
}

async function loadSource(db: DatabaseService, id: string): Promise<StoredSource | null> {
	const [row] = await db.query<StoredSource>(
		`SELECT id, name, amount, account_id, frequency, anchor_date, end_date, enabled, funds_spending, schedule_id
		 FROM income_sources WHERE id = ?`,
		[id]
	);
	return row ?? null;
}

export async function loadForecastState(db: DatabaseService, asOf: string): Promise<ForecastState> {
	const sources = await db.query<{
		id: string;
		name: string;
		amount: number;
		account_id: string;
		frequency: ScheduleFrequency;
		anchor_date: string;
		end_date: string | null;
		enabled: number;
		funds_spending: number;
		schedule_id: string | null;
	}>(
		`SELECT id, name, amount, account_id, frequency, anchor_date, end_date, enabled, funds_spending, schedule_id
		 FROM income_sources ORDER BY anchor_date, id`
	);
	const occurrences = await db.query<{
		id: string;
		source_id: string;
		original_date: string;
		expected_date: string;
		status: 'expected' | 'received' | 'skipped';
		received_transaction_id: string | null;
	}>(
		`SELECT id, source_id, original_date, expected_date, status, received_transaction_id
		 FROM income_occurrences ORDER BY expected_date, source_id, original_date`
	);
	const obligations = await db.query<{
		id: string;
		name: string;
		kind: 'expense' | 'transfer';
		account_id: string;
		transfer_account_id: string | null;
		amount: number;
		remaining_amount: number;
		due_date: string;
		bucket_id: string | null;
		treatment: 'ordinary' | 'exceptional' | 'scheduled';
		status: 'open' | 'cancelled' | 'settled';
		schedule_occurrence_id: string | null;
	}>(
		`SELECT o.id, o.name, o.kind, o.account_id, o.transfer_account_id, o.amount,
		        MAX(o.amount - COALESCE((SELECT SUM(MAX(s.amount - COALESCE((SELECT SUM(r.amount) FROM transactions r WHERE r.refund_of_id = t.id AND r.kind = 'refund' AND r.deleted_at IS NULL AND r.date <= ?), 0), 0)) FROM obligation_settlements s
		            JOIN transactions t ON t.id = s.transaction_id AND t.deleted_at IS NULL AND t.date <= ?
		            WHERE s.obligation_id = o.id), 0), 0) AS remaining_amount,
		        o.due_date, o.bucket_id, o.treatment, o.status, o.schedule_occurrence_id
		 FROM forecast_obligations o ORDER BY o.due_date, o.id`,
		[asOf, asOf]
	);
	const reserves = await db.query<{
		id: string;
		name: string;
		account_id: string;
		bucket_id: string | null;
		amount: number;
		remaining_amount: number;
		revision: number;
	}>(
		`SELECT v.id, v.name, v.account_id, v.bucket_id, v.amount,
		        MAX(v.amount - COALESCE((SELECT SUM(MAX(a.amount - COALESCE((SELECT SUM(r.amount) FROM transactions r WHERE r.refund_of_id = t.id AND r.kind = 'refund' AND r.deleted_at IS NULL AND r.date <= ?), 0), 0)) FROM reserve_allocations a
		            JOIN transactions t ON t.id = a.transaction_id AND t.deleted_at IS NULL AND t.date <= ?
		            WHERE a.reserve_id = v.id), 0), 0) AS remaining_amount,
		        v.revision
		 FROM forecast_reserves v ORDER BY v.name, v.id`,
		[asOf, asOf]
	);
	const earmarks = await db.query<{
		id: string;
		reserve_id: string;
		obligation_id: string;
		amount: number;
		consumed_amount: number;
		status: 'active' | 'released';
		revision: number;
	}>(
		`SELECT e.id, e.reserve_id, e.obligation_id, e.amount,
		        COALESCE((SELECT SUM(MAX(a.amount - COALESCE((SELECT SUM(r.amount) FROM transactions r WHERE r.refund_of_id = t.id AND r.kind = 'refund' AND r.deleted_at IS NULL AND r.date <= ?), 0), 0)) FROM reserve_allocations a
		            JOIN transactions t ON t.id = a.transaction_id AND t.deleted_at IS NULL AND t.date <= ?
		            WHERE a.earmark_id = e.id), 0) AS consumed_amount,
		        e.status, e.revision
		 FROM bill_earmarks e ORDER BY e.obligation_id, e.id`,
		[asOf, asOf]
	);
	const coverage = await db.query<{ from_date: string; through_date: string; complete: number }>(
		'SELECT from_date, through_date, complete FROM forecast_coverage ORDER BY from_date'
	);
	const exceptional = await db.query<{ transaction_id: string }>(
		'SELECT transaction_id FROM forecast_exceptional_transactions ORDER BY transaction_id'
	);
	return {
		settings: await loadSettings(db),
		sources: sources.map((r) => ({
			id: r.id,
			name: r.name,
			amount: r.amount,
			accountId: r.account_id,
			frequency: r.frequency,
			anchorDate: r.anchor_date,
			endDate: r.end_date,
			enabled: r.enabled === 1,
			fundsSpending: r.funds_spending === 1,
			scheduleId: r.schedule_id
		})),
		occurrences: occurrences.map((r) => ({
			id: r.id,
			sourceId: r.source_id,
			originalDate: r.original_date,
			expectedDate: r.expected_date,
			status: r.status,
			receivedTransactionId: r.received_transaction_id
		})),
		obligations: obligations.map((r) => ({
			id: r.id,
			name: r.name,
			kind: r.kind,
			accountId: r.account_id,
			transferAccountId: r.transfer_account_id,
			amount: r.amount,
			remainingAmount: r.remaining_amount,
			dueDate: r.due_date,
			bucketId: r.bucket_id,
			treatment: r.treatment,
			status: r.status === 'open' && r.remaining_amount === 0 ? 'settled' : r.status,
			scheduleOccurrenceId: r.schedule_occurrence_id
		})),
		reserves: reserves.map((r) => ({
			id: r.id,
			name: r.name,
			accountId: r.account_id,
			bucketId: r.bucket_id,
			amount: r.amount,
			remainingAmount: r.remaining_amount,
			revision: r.revision
		})),
		billEarmarks: earmarks.map((r) => ({
			id: r.id,
			reserveId: r.reserve_id,
			obligationId: r.obligation_id,
			amount: r.amount,
			heldAmount: r.status === 'active' ? Math.max(r.amount - r.consumed_amount, 0) : 0,
			consumedAmount: r.consumed_amount,
			status: r.status,
			revision: r.revision
		})),
		coverage: coverage.map((r) => ({ from: r.from_date, through: r.through_date, complete: r.complete === 1 })),
		exceptionalTransactionIds: exceptional.map((r) => r.transaction_id),
		contentRevision: await contentRevision(db)
	};
}

// --- Receipts --------------------------------------------------------------

function canonical(value: unknown): string {
	if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
	if (value && typeof value === 'object')
		return (
			'{' +
			Object.entries(value as Record<string, unknown>)
				.filter(([, v]) => v !== undefined)
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
				.map(([k, v]) => JSON.stringify(k) + ':' + canonical(v))
				.join(',') +
			'}'
		);
	return JSON.stringify(value);
}

async function hash(value: unknown): Promise<string> {
	const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(value)));
	return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function replay<T>(tx: DatabaseService, operationId: string, requestHash: string): Promise<{ result: T } | null> {
	const [row] = await tx.query<{ request_hash: string; result: string }>(
		'SELECT request_hash, result FROM forecast_mutation_receipts WHERE operation_id = ?',
		[operationId]
	);
	if (!row) return null;
	if (row.request_hash !== requestHash) fail('operation_id_conflict');
	return { result: JSON.parse(row.result) as T };
}

// --- Settings, coverage, exceptional --------------------------------------

async function saveSettings(tx: DatabaseService, input: SaveSettingsInput): Promise<void> {
	if (!validRevision(input.buffer)) fail();
	const seen = new Set<string>();
	for (const id of input.selectedAccountIds) {
		if (seen.has(id)) fail();
		seen.add(id);
		const [eligible] = await tx.query(
			`SELECT 1 FROM accounts WHERE id = ? AND deleted_at IS NULL AND archived = 0
			 AND type IN ('cash', 'checking', 'savings')`,
			[id]
		);
		if (!eligible) fail();
	}
	const backing = await tx.query<{ account_id: string }>('SELECT DISTINCT account_id FROM forecast_reserves');
	if (backing.some((row) => !seen.has(row.account_id))) fail('forecast_backing_conflict');
	await tx.execute('DELETE FROM forecast_accounts');
	for (const id of input.selectedAccountIds) await tx.execute('INSERT INTO forecast_accounts (account_id) VALUES (?)', [id]);
	await tx.execute('UPDATE forecast_settings SET buffer = ?, accounts_configured = 1, revision = revision + 1 WHERE id = 1', [
		input.buffer
	]);
}

function normalizeCoverage(ranges: SaveCoverageInput['ranges']): SaveCoverageInput['ranges'] {
	if (ranges.length > MAX_COVERAGE_RANGES) fail();
	const spans = ranges.map((range) => {
		const from = parseIso(range.from);
		const through = parseIso(range.through);
		const start = isoToDays(from);
		const end = isoToDays(through);
		if (start > end) fail();
		return { from: start, through: end, complete: range.complete };
	});
	const points = [...new Set(spans.flatMap((span) => [span.from, span.through + 1]))].sort((a, b) => a - b);
	const normalized: { from: number; through: number; complete: boolean }[] = [];
	for (let i = 0; i + 1 < points.length; i++) {
		const start = points[i];
		const end = points[i + 1] - 1;
		const covering = spans.filter((span) => span.from <= start && start <= span.through);
		if (covering.length === 0) continue;
		const complete = covering.every((span) => span.complete);
		const last = normalized[normalized.length - 1];
		if (last && last.through + 1 === start && last.complete === complete) last.through = end;
		else normalized.push({ from: start, through: end, complete });
	}
	return normalized.map((span) => ({ from: daysToIso(span.from), through: daysToIso(span.through), complete: span.complete }));
}

async function saveCoverage(tx: DatabaseService, input: SaveCoverageInput): Promise<void> {
	const normalized = normalizeCoverage(input.ranges);
	await tx.execute('DELETE FROM forecast_coverage');
	for (const range of normalized)
		await tx.execute('INSERT INTO forecast_coverage (from_date, through_date, complete) VALUES (?, ?, ?)', [
			range.from,
			range.through,
			range.complete ? 1 : 0
		]);
}

async function setExceptional(tx: DatabaseService, input: SetExceptionalInput): Promise<void> {
	const [live] = await tx.query(
		"SELECT 1 FROM transactions WHERE id = ? AND deleted_at IS NULL AND kind = 'expense'",
		[input.transactionId]
	);
	if (!live) fail();
	await tx.execute(
		input.exceptional
			? 'INSERT OR IGNORE INTO forecast_exceptional_transactions (transaction_id) VALUES (?)'
			: 'DELETE FROM forecast_exceptional_transactions WHERE transaction_id = ?',
		[input.transactionId]
	);
}

// --- Income ----------------------------------------------------------------

async function requireLiveAccount(tx: DatabaseService, id: string): Promise<void> {
	const [row] = await tx.query('SELECT 1 FROM accounts WHERE id = ? AND deleted_at IS NULL', [id]);
	if (!row) fail();
}

async function lastResolved(tx: DatabaseService, sourceId: string): Promise<string | null> {
	const [row] = await tx.query<{ last: string | null }>(
		"SELECT MAX(original_date) AS last FROM income_occurrences WHERE source_id = ? AND status <> 'expected'",
		[sourceId]
	);
	return row?.last ?? null;
}

function firstAfter(source: StoredSource, after: string | null): string | null {
	const anchor = source.anchor_date;
	let n = 0;
	if (after !== null && after >= anchor) {
		let estimate: number;
		if (source.frequency === 'weekly') estimate = Math.trunc((isoToDays(after) - isoToDays(anchor)) / 7);
		else if (source.frequency === 'biweekly') estimate = Math.trunc((isoToDays(after) - isoToDays(anchor)) / 14);
		else {
			const [anchorYear, anchorMonth] = ymd(anchor);
			const [year, month] = ymd(after);
			const months = (year - anchorYear) * 12 + month - anchorMonth;
			estimate = source.frequency === 'yearly' ? Math.trunc(months / 12) : months;
		}
		n = Math.max(0, estimate);
	}
	let date = nthOccurrenceDate(anchor, source.frequency, n);
	while (after !== null && date <= after) {
		n += 1;
		date = nthOccurrenceDate(anchor, source.frequency, n);
	}
	if (source.end_date !== null && date > source.end_date) return null;
	return date;
}

async function materialize(tx: DatabaseService, source: StoredSource, after: string | null): Promise<void> {
	const date = firstAfter(source, after);
	if (date === null) return;
	const now = new Date().toISOString();
	await tx.execute(
		`INSERT OR IGNORE INTO income_occurrences
		    (id, source_id, original_date, expected_date, status, created_at, updated_at)
		 VALUES (?, ?, ?, ?, 'expected', ?, ?)`,
		[ulid(), source.id, date, date, now, now]
	);
}

async function saveSourceIn(tx: DatabaseService, input: SaveSourceInput): Promise<string> {
	requireUlid(input.id);
	if (!validName(input.name) || !validAmount(input.amount)) fail();
	await requireLiveAccount(tx, input.accountId);
	parseIso(input.anchorDate);
	if (input.endDate !== null) {
		parseIso(input.endDate);
		if (input.endDate < input.anchorDate) fail();
	}
	const existing = await loadSource(tx, input.id);
	const now = new Date().toISOString();
	await tx.execute(
		`INSERT INTO income_sources
		    (id, name, amount, account_id, frequency, anchor_date, end_date, enabled, funds_spending, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(id) DO UPDATE SET name = ?, amount = ?, account_id = ?, frequency = ?,
		    anchor_date = ?, end_date = ?, enabled = ?, funds_spending = ?, updated_at = ?`,
		[
			input.id,
			input.name,
			input.amount,
			input.accountId,
			input.frequency,
			input.anchorDate,
			input.endDate,
			input.enabled ? 1 : 0,
			input.fundsSpending ? 1 : 0,
			now,
			now,
			input.name,
			input.amount,
			input.accountId,
			input.frequency,
			input.anchorDate,
			input.endDate,
			input.enabled ? 1 : 0,
			input.fundsSpending ? 1 : 0,
			now
		]
	);
	const source = await loadSource(tx, input.id);
	if (!source) fail('database_corrupt');
	const changed =
		!existing ||
		existing.anchor_date !== source.anchor_date ||
		existing.frequency !== source.frequency ||
		existing.end_date !== source.end_date;
	if (changed) {
		await tx.execute("DELETE FROM income_occurrences WHERE source_id = ? AND status = 'expected'", [source.id]);
		let after = await lastResolved(tx, source.id);
		if (after !== null && after < source.anchor_date) after = null;
		await materialize(tx, source, after);
	}
	return source.id;
}

async function enrollScheduleIn(tx: DatabaseService, scheduleId: string, fundsSpending: boolean): Promise<string> {
	const [schedule] = await tx.query<{
		name: string;
		amount: number;
		account_id: string;
		frequency: ScheduleFrequency;
		anchor_date: string;
		end_date: string | null;
	}>(
		`SELECT name, amount, account_id, frequency, COALESCE(next_due_date, start_date) AS anchor_date, end_date
		 FROM schedules WHERE id = ? AND deleted_at IS NULL AND kind = 'income' AND completed = 0
		   AND NOT EXISTS (SELECT 1 FROM income_sources WHERE schedule_id = ?)`,
		[scheduleId, scheduleId]
	);
	if (!schedule) fail();
	if (schedule.end_date !== null && schedule.end_date < schedule.anchor_date) fail();
	const id = ulid();
	const now = new Date().toISOString();
	await tx.execute(
		`INSERT INTO income_sources
		    (id, name, amount, account_id, frequency, anchor_date, end_date, enabled, funds_spending, schedule_id, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
		[
			id,
			schedule.name,
			schedule.amount,
			schedule.account_id,
			schedule.frequency,
			schedule.anchor_date,
			schedule.end_date,
			fundsSpending ? 1 : 0,
			scheduleId,
			now,
			now
		]
	);
	await tx.execute('UPDATE schedules SET posts_transaction = 0, updated_at = ? WHERE id = ?', [now, scheduleId]);
	const source = await loadSource(tx, id);
	if (!source) fail('database_corrupt');
	await materialize(tx, source, null);
	return id;
}

async function insertLedgerTransaction(tx: DatabaseService, input: ContractNewTransaction): Promise<string> {
	await requireLiveAccount(tx, input.account_id);
	if (Math.abs(input.amount) > MAX_AMOUNT) fail('amount_out_of_range');
	if (input.kind === 'transfer') {
		if (!input.transfer_account_id || input.transfer_account_id === input.account_id) fail();
		await requireLiveAccount(tx, input.transfer_account_id);
	}
	const transaction: NewTransaction = {
		kind: input.kind,
		date: input.date,
		amount: input.amount,
		account_id: input.account_id,
		transfer_account_id: input.transfer_account_id ?? undefined,
		refund_of_id: input.refund_of_id ?? undefined,
		tag_id: input.tag_id,
		payee: input.payee,
		description: input.description
	};
	try {
		return await createTransaction(tx, transaction);
	} catch (error) {
		if (error instanceof AppError) fail();
		throw error;
	}
}

async function requireReceivable(
	tx: DatabaseService,
	transactionId: string,
	source: StoredSource,
	today: string
): Promise<void> {
	const [ok] = await tx.query(
		`SELECT 1 FROM transactions
		 WHERE id = ? AND deleted_at IS NULL AND kind = 'income' AND account_id = ? AND date <= ?
		   AND NOT EXISTS (SELECT 1 FROM income_occurrences WHERE received_transaction_id = ?)`,
		[transactionId, source.account_id, today, transactionId]
	);
	if (!ok) fail();
}

async function resolveIncomeIn(
	tx: DatabaseService,
	input: IncomeResolution,
	today: string
): Promise<{ entityId: string | null; transactionId: string | null }> {
	const [occurrence] = await tx.query<{ source_id: string; original_date: string }>(
		"SELECT source_id, original_date FROM income_occurrences WHERE id = ? AND status = 'expected'",
		[input.occurrenceId]
	);
	if (!occurrence) fail();
	const source = await loadSource(tx, occurrence.source_id);
	if (!source) fail('database_corrupt');
	const now = new Date().toISOString();
	let received: string | null;
	switch (input.action) {
		case 'received-create': {
			const actual = input.actualTransaction;
			if (!actual) fail();
			parseIso(actual.date);
			if (actual.kind !== 'income' || actual.account_id !== source.account_id || actual.date > today) fail();
			received = await insertLedgerTransaction(tx, actual);
			break;
		}
		case 'received-link': {
			const id = input.transactionId;
			if (!id) fail();
			await requireReceivable(tx, id, source, today);
			received = id;
			break;
		}
		case 'reschedule': {
			const expected = input.expectedDate;
			if (!expected) fail();
			parseIso(expected);
			await tx.execute('UPDATE income_occurrences SET expected_date = ?, updated_at = ? WHERE id = ?', [
				expected,
				now,
				input.occurrenceId
			]);
			return { entityId: input.occurrenceId, transactionId: null };
		}
		case 'skip':
			received = null;
			break;
		default:
			return fail();
	}
	await tx.execute('UPDATE income_occurrences SET status = ?, received_transaction_id = ?, updated_at = ? WHERE id = ?', [
		received !== null ? 'received' : 'skipped',
		received,
		now,
		input.occurrenceId
	]);
	await materialize(tx, source, occurrence.original_date);
	return { entityId: input.occurrenceId, transactionId: received };
}

// --- Obligations -----------------------------------------------------------

interface StoredObligation {
	kind: 'expense' | 'transfer';
	account_id: string;
	transfer_account_id: string | null;
	amount: number;
	treatment: 'ordinary' | 'exceptional' | 'scheduled';
	status: 'open' | 'cancelled' | 'settled';
}

async function loadObligation(tx: DatabaseService, id: string): Promise<StoredObligation | null> {
	const [row] = await tx.query<StoredObligation>(
		'SELECT kind, account_id, transfer_account_id, amount, treatment, status FROM forecast_obligations WHERE id = ?',
		[id]
	);
	return row ?? null;
}

async function settledTotal(tx: DatabaseService, obligationId: string): Promise<number> {
	const [row] = await tx.query<{ total: number }>(
		`SELECT COALESCE(SUM(MAX(s.amount - COALESCE((SELECT SUM(r.amount) FROM transactions r WHERE r.refund_of_id = t.id AND r.kind = 'refund' AND r.deleted_at IS NULL), 0), 0)), 0) AS total FROM obligation_settlements s
		 JOIN transactions t ON t.id = s.transaction_id AND t.deleted_at IS NULL
		 WHERE s.obligation_id = ?`,
		[obligationId]
	);
	return row?.total ?? 0;
}

async function saveObligationIn(tx: DatabaseService, input: SaveObligationInput): Promise<string> {
	requireUlid(input.id);
	if (!validName(input.name) || !validAmount(input.amount)) fail();
	parseIso(input.dueDate);
	await requireLiveAccount(tx, input.accountId);
	if (input.kind === 'expense') {
		if (input.transferAccountId !== null) fail();
	} else if (input.kind === 'transfer') {
		if (!input.transferAccountId || input.transferAccountId === input.accountId) fail();
		await requireLiveAccount(tx, input.transferAccountId);
	} else fail();
	if (input.treatment === 'scheduled') fail();
	if (input.treatment === 'ordinary' && input.bucketId === null) fail();
	if (input.bucketId !== null) {
		const [bucket] = await tx.query('SELECT 1 FROM category_types WHERE id = ? AND deleted_at IS NULL', [input.bucketId]);
		if (!bucket) fail();
	}
	const existing = await loadObligation(tx, input.id);
	if (existing) {
		if (
			existing.status !== 'open' ||
			existing.treatment === 'scheduled' ||
			input.amount < (await settledTotal(tx, input.id))
		)
			fail();
	}
	const now = new Date().toISOString();
	await tx.execute(
		`INSERT INTO forecast_obligations
		    (id, name, kind, account_id, transfer_account_id, amount, due_date, bucket_id, treatment, status, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
		 ON CONFLICT(id) DO UPDATE SET name = ?, kind = ?, account_id = ?, transfer_account_id = ?,
		    amount = ?, due_date = ?, bucket_id = ?, treatment = ?, updated_at = ?`,
		[
			input.id,
			input.name,
			input.kind,
			input.accountId,
			input.transferAccountId,
			input.amount,
			input.dueDate,
			input.bucketId,
			input.treatment,
			now,
			now,
			input.name,
			input.kind,
			input.accountId,
			input.transferAccountId,
			input.amount,
			input.dueDate,
			input.bucketId,
			input.treatment,
			now
		]
	);
	return input.id;
}

/** What the bill can still take before it is fully settled. */
export async function obligationRemainingIn(tx: DatabaseService, obligationId: string): Promise<number> {
	const bill = await loadObligation(tx, obligationId);
	if (!bill) fail();
	return bill.amount - (await settledTotal(tx, obligationId));
}

export async function settleObligationIn(tx: DatabaseService, input: SettleObligationInput): Promise<string> {
	const bill = await loadObligation(tx, input.obligationId);
	if (!bill) fail();
	const settled = await settledTotal(tx, input.obligationId);
	if (bill.status !== 'open' || input.amount <= 0 || input.amount > bill.amount - settled) fail();
	const expectedKind = bill.kind === 'expense' ? 'expense' : 'transfer';
	let transactionId: string;
	if (input.transactionId === null && input.transaction !== null) {
		const transaction = input.transaction;
		parseIso(transaction.date);
		if (
			transaction.kind !== expectedKind ||
			transaction.account_id !== bill.account_id ||
			(transaction.transfer_account_id ?? null) !== bill.transfer_account_id ||
			transaction.amount < input.amount
		)
			fail();
		transactionId = await insertLedgerTransaction(tx, transaction);
	} else if (input.transactionId !== null && input.transaction === null) {
		const id = input.transactionId;
		const [matches] = await tx.query(
			`SELECT 1 FROM transactions
			 WHERE id = ? AND deleted_at IS NULL AND kind = ? AND account_id = ?
			   AND transfer_account_id IS ? AND amount >= ?`,
			[id, expectedKind, bill.account_id, bill.transfer_account_id, input.amount]
		);
		if (!matches) fail();
		transactionId = id;
	} else return fail();
	const [attributed] = await tx.query('SELECT 1 FROM obligation_settlements WHERE transaction_id = ?', [transactionId]);
	if (attributed) fail();
	await tx.execute('INSERT INTO obligation_settlements (transaction_id, obligation_id, amount, created_at) VALUES (?, ?, ?, ?)', [
		transactionId,
		input.obligationId,
		input.amount,
		new Date().toISOString()
	]);
	await consumeHoldIn(tx, input.obligationId, transactionId, input.amount);
	return transactionId;
}

async function cancelObligationIn(tx: DatabaseService, id: string): Promise<void> {
	const bill = await loadObligation(tx, id);
	if (!bill || bill.status !== 'open') fail();
	await tx.execute("UPDATE forecast_obligations SET status = 'cancelled', updated_at = ? WHERE id = ?", [
		new Date().toISOString(),
		id
	]);
	await releaseObligationHoldsIn(tx, id);
}

// --- Reserves --------------------------------------------------------------

async function liveSum(tx: DatabaseService, column: 'reserve_id' | 'earmark_id', id: string): Promise<number> {
	const [row] = await tx.query<{ total: number }>(
		`SELECT COALESCE(SUM(MAX(a.amount - COALESCE((SELECT SUM(r.amount) FROM transactions r WHERE r.refund_of_id = t.id AND r.kind = 'refund' AND r.deleted_at IS NULL), 0), 0)), 0) AS total FROM reserve_allocations a
		 JOIN transactions t ON t.id = a.transaction_id AND t.deleted_at IS NULL WHERE a.${column} = ?`,
		[id]
	);
	return row?.total ?? 0;
}

async function earmarkConsumed(tx: DatabaseService, earmarkId: string): Promise<number> {
	return liveSum(tx, 'earmark_id', earmarkId);
}

async function freeCapacity(tx: DatabaseService, reserveId: string, exceptEarmark: string | null): Promise<number> {
	const [reserve] = await tx.query<{ amount: number }>('SELECT amount FROM forecast_reserves WHERE id = ?', [reserveId]);
	if (!reserve) fail();
	const consumed = await liveSum(tx, 'reserve_id', reserveId);
	const holds = await tx.query<{ id: string; amount: number }>(
		"SELECT id, amount FROM bill_earmarks WHERE reserve_id = ? AND status = 'active'",
		[reserveId]
	);
	let held = 0;
	for (const hold of holds) {
		if (hold.id !== exceptEarmark) held += Math.max(hold.amount - (await earmarkConsumed(tx, hold.id)), 0);
	}
	return reserve.amount - consumed - held;
}

async function selectedAccount(tx: DatabaseService, accountId: string): Promise<boolean> {
	const settings = await loadSettings(tx);
	return settings.selectedAccountIds.includes(accountId);
}

async function saveReserveIn(tx: DatabaseService, input: SaveReserveInput): Promise<string> {
	requireUlid(input.id);
	if (!validName(input.name) || !validAmount(input.amount)) fail();
	const [live] = await tx.query('SELECT 1 FROM accounts WHERE id = ? AND deleted_at IS NULL AND archived = 0', [
		input.accountId
	]);
	if (!live || !(await selectedAccount(tx, input.accountId))) fail();
	if (input.bucketId !== null) {
		const [bucket] = await tx.query('SELECT 1 FROM category_types WHERE id = ? AND deleted_at IS NULL', [input.bucketId]);
		if (!bucket) fail();
	}
	const [existing] = await tx.query<{ account_id: string; amount: number }>(
		'SELECT account_id, amount FROM forecast_reserves WHERE id = ?',
		[input.id]
	);
	if (existing && input.amount < existing.amount - (await freeCapacity(tx, input.id, null))) fail();
	const now = new Date().toISOString();
	await tx.execute(
		`INSERT INTO forecast_reserves (id, name, account_id, bucket_id, amount, revision, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, 1, ?, ?)
		 ON CONFLICT(id) DO UPDATE SET name = ?, account_id = ?, bucket_id = ?, amount = ?,
		    revision = revision + 1, updated_at = ?`,
		[input.id, input.name, input.accountId, input.bucketId, input.amount, now, now, input.name, input.accountId, input.bucketId, input.amount, now]
	);
	return input.id;
}

export async function allocateReserveIn(tx: DatabaseService, input: AllocateReserveInput): Promise<void> {
	const [reserve] = await tx.query<{ account_id: string }>('SELECT account_id FROM forecast_reserves WHERE id = ?', [
		input.reserveId
	]);
	if (!reserve) fail();
	const [outflow] = await tx.query(
		`SELECT 1 FROM transactions WHERE id = ? AND deleted_at IS NULL AND kind IN ('expense', 'transfer')
		   AND account_id = ? AND amount >= ?
		   AND NOT EXISTS (SELECT 1 FROM reserve_allocations WHERE transaction_id = ?)`,
		[input.transactionId, reserve.account_id, input.amount, input.transactionId]
	);
	if (!outflow || input.amount <= 0 || input.amount > (await freeCapacity(tx, input.reserveId, null))) fail();
	await tx.execute(
		'INSERT INTO reserve_allocations (transaction_id, reserve_id, earmark_id, amount, created_at) VALUES (?, ?, NULL, ?, ?)',
		[input.transactionId, input.reserveId, input.amount, new Date().toISOString()]
	);
}

async function setBillEarmarkIn(tx: DatabaseService, input: SaveBillEarmarkInput): Promise<string> {
	requireUlid(input.id);
	if (!validAmount(input.amount)) fail();
	const [openBill] = await tx.query("SELECT 1 FROM forecast_obligations WHERE id = ? AND status = 'open'", [
		input.obligationId
	]);
	if (!openBill) fail();
	const [existing] = await tx.query<{ reserve_id: string; obligation_id: string; status: string }>(
		'SELECT reserve_id, obligation_id, status FROM bill_earmarks WHERE id = ?',
		[input.id]
	);
	const consumed = await earmarkConsumed(tx, input.id);
	if (existing) {
		if (
			existing.status !== 'active' ||
			existing.obligation_id !== input.obligationId ||
			input.amount < consumed ||
			(existing.reserve_id !== input.reserveId && consumed > 0)
		)
			fail();
	}
	const [competing] = await tx.query(
		"SELECT 1 FROM bill_earmarks WHERE obligation_id = ? AND status = 'active' AND id <> ?",
		[input.obligationId, input.id]
	);
	if (competing || input.amount - consumed > (await freeCapacity(tx, input.reserveId, input.id))) fail();
	const now = new Date().toISOString();
	await tx.execute(
		`INSERT INTO bill_earmarks (id, reserve_id, obligation_id, amount, status, revision, created_at, updated_at)
		 VALUES (?, ?, ?, ?, 'active', 1, ?, ?)
		 ON CONFLICT(id) DO UPDATE SET reserve_id = ?, amount = ?, revision = revision + 1, updated_at = ?`,
		[input.id, input.reserveId, input.obligationId, input.amount, now, now, input.reserveId, input.amount, now]
	);
	return input.id;
}

async function releaseBillEarmarkIn(tx: DatabaseService, id: string): Promise<void> {
	const { rowsAffected } = await tx.execute(
		"UPDATE bill_earmarks SET status = 'released', revision = revision + 1, updated_at = ? WHERE id = ? AND status = 'active'",
		[new Date().toISOString(), id]
	);
	if (rowsAffected === 0) fail();
}

async function consumeHoldIn(
	tx: DatabaseService,
	obligationId: string,
	transactionId: string,
	amount: number
): Promise<void> {
	const [hold] = await tx.query<{ id: string; reserve_id: string; amount: number }>(
		"SELECT id, reserve_id, amount FROM bill_earmarks WHERE obligation_id = ? AND status = 'active'",
		[obligationId]
	);
	if (!hold) return;
	const remaining = hold.amount - (await earmarkConsumed(tx, hold.id));
	if (remaining <= 0) return;
	const [owned] = await tx.query('SELECT 1 FROM reserve_allocations WHERE transaction_id = ?', [transactionId]);
	if (owned) fail();
	await tx.execute(
		'INSERT INTO reserve_allocations (transaction_id, reserve_id, earmark_id, amount, created_at) VALUES (?, ?, ?, ?, ?)',
		[transactionId, hold.reserve_id, hold.id, Math.min(amount, remaining), new Date().toISOString()]
	);
}

async function releaseObligationHoldsIn(tx: DatabaseService, obligationId: string): Promise<void> {
	await tx.execute(
		"UPDATE bill_earmarks SET status = 'released', revision = revision + 1, updated_at = ? WHERE obligation_id = ? AND status = 'active'",
		[new Date().toISOString(), obligationId]
	);
}

// --- Mutation dispatch -----------------------------------------------------

const NONE = { entityId: null, transactionId: null };

async function dispatch(
	tx: DatabaseService,
	input: ForecastMutation,
	today: string
): Promise<{ entityId: string | null; transactionId: string | null }> {
	switch (input.kind) {
		case 'save-settings':
			await saveSettings(tx, input.payload);
			return NONE;
		case 'save-coverage':
			await saveCoverage(tx, input.payload);
			return NONE;
		case 'set-exceptional':
			await setExceptional(tx, input.payload);
			return { entityId: input.payload.transactionId, transactionId: null };
		case 'save-source':
			return { entityId: await saveSourceIn(tx, input.payload), transactionId: null };
		case 'enroll-schedule':
			return {
				entityId: await enrollScheduleIn(tx, input.payload.scheduleId, input.payload.fundsSpending),
				transactionId: null
			};
		case 'resolve-income':
			return resolveIncomeIn(tx, input.payload, today);
		case 'save-obligation':
			return { entityId: await saveObligationIn(tx, input.payload), transactionId: null };
		case 'settle-obligation':
			return {
				entityId: input.payload.obligationId,
				transactionId: await settleObligationIn(tx, input.payload)
			};
		case 'cancel-obligation':
			await cancelObligationIn(tx, input.payload.id);
			return { entityId: input.payload.id, transactionId: null };
		case 'save-reserve':
			return { entityId: await saveReserveIn(tx, input.payload), transactionId: null };
		case 'allocate-reserve':
			await allocateReserveIn(tx, input.payload);
			return { entityId: input.payload.reserveId, transactionId: input.payload.transactionId };
		case 'set-bill-earmark':
			return { entityId: await setBillEarmarkIn(tx, input.payload), transactionId: null };
		case 'release-bill-earmark':
			await releaseBillEarmarkIn(tx, input.payload.id);
			return { entityId: input.payload.id, transactionId: null };
		default:
			return fail();
	}
}

export async function mutateForecast(
	db: DatabaseService,
	input: ForecastMutation,
	today: string,
	options?: MutationOptions
): Promise<ForecastMutationResult> {
	if (!validRevision(input.expectedRevision)) fail();
	const operationId = options?.operationId ?? ulid();
	requireUlid(operationId);
	const requestHash = await hash(input);
	return db.transaction(async (tx) => {
		const previous = await replay<ForecastMutationResult>(tx, operationId, requestHash);
		if (previous) return previous.result;
		if ((await contentRevision(tx)) !== input.expectedRevision) fail('forecast_revision_conflict');
		const { entityId, transactionId } = await dispatch(tx, input, today);
		const result = { entityId, transactionId, contentRevision: await contentRevision(tx) };
		await tx.execute(
			'INSERT INTO forecast_mutation_receipts (operation_id, request_hash, result) VALUES (?, ?, ?)',
			[operationId, requestHash, JSON.stringify(result)]
		);
		return result;
	});
}
