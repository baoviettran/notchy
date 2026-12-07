import type { DatabaseService } from '../service';
import type { DraftBaseline, DraftPayloadEnvelope, DraftPayloadV1, DraftRecord, DraftSubmit, DraftSubmitResult, DraftWrite } from '$lib/drafts/types';
import type { MutationOptions } from '$lib/native/mutation-intent';
import { NativeAppError } from '$lib/errors';
import type { DraftForecastLinks, ErrorCode } from '$lib/native/contracts.generated';
import { ulid } from '$lib/utils/id';
import { parseDraftAmount } from '$lib/drafts/amount';
import { createTransaction, updateTransaction, type Transaction, type NewTransaction } from './transactions';
import { getCurrency } from './meta';
import { allocateReserveIn, obligationRemainingIn, settleObligationIn } from './forecast';

function fail(code: ErrorCode = 'invalid_input'): never { throw new NativeAppError(code); }
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
function exact(value: Record<string, unknown>, keys: string[]) { return Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k)); }
const transactionKeys = ['id', 'kind', 'date', 'amount', 'account_id', 'transfer_account_id', 'transfer_pair_id', 'refund_of_id', 'tag_id', 'payee', 'description', 'created_at', 'updated_at'];
const textKeys = ['kind', 'amount', 'date', 'accountId', 'transferAccountId', 'refundOfId', 'tagId', 'payee', 'description', 'quickText', 'parsingLocale', 'currency'];
function validBaseline(value: unknown): value is DraftBaseline {
	if (!object(value) || !exact(value, ['transaction', 'revision']) || !Number.isInteger(value.revision)) return false;
	const t = value.transaction;
	return object(t) && exact(t, transactionKeys) && typeof t.kind === 'string' && ['expense', 'income', 'transfer', 'refund', 'adjustment'].includes(t.kind) &&
		Number.isInteger(t.amount) && ['id', 'date', 'account_id', 'created_at', 'updated_at'].every(k => typeof t[k] === 'string') &&
		['transfer_account_id', 'transfer_pair_id', 'refund_of_id', 'tag_id', 'payee', 'description'].every(k => t[k] === null || typeof t[k] === 'string');
}
function validLinks(value: unknown): value is DraftForecastLinks {
	if (!object(value) || !exact(value, ['obligationId', 'reserveId', 'allocatedAmount', 'treatment'])) return false;
	return (value.obligationId === null || typeof value.obligationId === 'string') &&
		(value.reserveId === null || typeof value.reserveId === 'string') &&
		typeof value.allocatedAmount === 'string' && (value.treatment === 'ordinary' || value.treatment === 'exceptional');
}
export function decodeDraftPayload(rawPayload: string): DraftPayloadEnvelope {
	let value: unknown;
	try { value = JSON.parse(rawPayload); } catch { return { decoding: 'invalid', payloadVersion: null, rawPayload }; }
	// JSON.parse erases integer-vs-float syntax; serde deliberately distinguishes
	// 1 from 1.0/1e0 and rejects integers outside i64, including inside baselines.
	let duplicateFields = false;
	const keySets: (Set<string> | null)[] = [];
	for (const token of rawPayload.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\]]/g)) {
		if (token[0] === '{') keySets.push(new Set());
		else if (token[0] === '[') keySets.push(null);
		else if (token[0] === '}' || token[0] === ']') keySets.pop();
		else if (rawPayload.slice(token.index! + token[0].length).trimStart().startsWith(':')) {
			const keys = keySets.at(-1), key = JSON.parse(token[0]) as string;
			if (keys?.has(key)) duplicateFields = true;
			keys?.add(key);
		}
	}
	let integersOnly = true;
	const lexical = JSON.parse(rawPayload.replace(/"(?:\\.|[^"\\])*"|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g, (token, numeric: string | undefined) => {
		if (numeric === undefined) return token;
		const integer = /^-?\d+$/.test(numeric) && BigInt(numeric) >= -(1n << 63n) && BigInt(numeric) <= (1n << 63n) - 1n;
		if (!integer) integersOnly = false;
		return JSON.stringify({ integer, numeric });
	})) as unknown;
	const v = object(lexical) ? lexical.version : null;
	const payloadVersion = object(value) && typeof value.version === 'number' && object(v) && v.integer === true ? Number(v.numeric) : null;
	if (payloadVersion !== null && payloadVersion !== 1 && payloadVersion !== 2) return { decoding: 'unsupported', payloadVersion, rawPayload };
	if (!duplicateFields && integersOnly && object(value)) {
		// Version 2 adds `forecastLinks`; either side of the version/links pair is a mismatch.
		const hasLinks = Object.hasOwn(value, 'forecastLinks');
		const keys = hasLinks ? ['version', 'surface', 'mode', 'transactionId', 'baseTransaction', ...textKeys, 'forecastLinks'] : ['version', 'surface', 'mode', 'transactionId', 'baseTransaction', ...textKeys];
		const shape = exact(value, keys) &&
			typeof value.surface === 'string' && ['full', 'quick'].includes(value.surface) && typeof value.mode === 'string' && ['new', 'edit'].includes(value.mode) &&
			(value.transactionId === null || typeof value.transactionId === 'string') &&
			(value.baseTransaction === null || validBaseline(value.baseTransaction)) && textKeys.every(k => typeof value[k] === 'string');
		if (shape) {
			if (payloadVersion === 1 && !hasLinks) return { decoding: 'supported', payloadVersion: 1, payload: value as DraftPayloadV1 };
			if (payloadVersion === 2 && hasLinks && validLinks(value.forecastLinks)) return { decoding: 'supported', payloadVersion: 2, payload: value as DraftPayloadV1 };
		}
	}
	return { decoding: 'invalid', payloadVersion, rawPayload };
}
interface StoredDraft { id: string; payload: string; revision: number; status: DraftRecord['status']; created_at: string; updated_at: string; submitted_transaction_id: string | null; submit_operation_id: string | null; submit_result: string | null }
function record(row: StoredDraft): DraftRecord { return { id: row.id, revision: row.revision, status: row.status, createdAt: row.created_at, updatedAt: row.updated_at, submittedTransactionId: row.submitted_transaction_id, ...decodeDraftPayload(row.payload) }; }
async function stored(db: DatabaseService, id: string) { return (await db.query<StoredDraft>('SELECT * FROM transaction_drafts WHERE id=?', [id]))[0]; }
export async function getDraft(db: DatabaseService, id: string) { const row = await stored(db, id); return row ? record(row) : null; }
export async function listDrafts(db: DatabaseService) { return (await db.query<StoredDraft>("SELECT * FROM transaction_drafts WHERE status='active' ORDER BY updated_at DESC,id")).map(record); }
export async function baseline(db: DatabaseService, id: string): Promise<DraftBaseline> {
	const rows = await db.query<Transaction & { revision: number }>(`SELECT t.id,t.kind,t.date,t.amount,t.account_id,t.transfer_account_id,t.transfer_pair_id,t.refund_of_id,t.tag_id,t.payee,t.description,t.created_at,t.updated_at,v.revision FROM transactions t JOIN transaction_edit_versions v ON v.transaction_id=t.id WHERE t.id=? AND t.deleted_at IS NULL`, [id]);
	if (!rows[0]) fail(); const { revision, ...transaction } = rows[0]; return { transaction, revision };
}
function active(r: DraftRecord) { if (r.status !== 'active') fail('draft_terminal'); }
const claims = new WeakMap<DatabaseService, Map<string, string>>();
function owners(db: DatabaseService) { let map = claims.get(db); if (!map) { map = new Map(); claims.set(db, map); } return map; }
function owned(db: DatabaseService, owner: string, id: string) { if (owners(db).get(id) !== owner) fail('draft_ownership_conflict'); }
export async function claim(db: DatabaseService, owner: string, id: string) { const r = await getDraft(db, id); if (!r) fail(); active(r); const current = owners(db).get(id); if (current && current !== owner) fail('draft_ownership_conflict'); owners(db).set(id, owner); return r; }
export async function release(db: DatabaseService, owner: string, id: string) { owned(db, owner, id); owners(db).delete(id); }
function canonical(value: unknown): string { if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'; if (object(value)) return '{' + Object.keys(value).filter(k => value[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}'; return JSON.stringify(value); }
async function hash(value: unknown) { const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(value))); return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join(''); }
interface Receipt { command: string; request_hash: string; result: string }
async function replay<T>(tx: DatabaseService, operationId: string, command: string, requestHash: string): Promise<{ result: T } | null> {
	const r = (await tx.query<Receipt>('SELECT * FROM draft_mutation_receipts WHERE operation_id=?', [operationId]))[0];
	if (!r) return null;
	if (r.command !== command || r.request_hash !== requestHash) fail('operation_id_conflict');
	return { result: JSON.parse(r.result) as T };
}
async function receipt(tx: DatabaseService, operationId: string, command: string, requestHash: string, result: unknown) { await tx.execute('INSERT INTO draft_mutation_receipts (operation_id,command,request_hash,result) VALUES (?,?,?,?)', [operationId, command, requestHash, JSON.stringify(result)]); }
function revision(value: number, minimum: number) { if (!Number.isSafeInteger(value) || value < minimum || value >= Number.MAX_SAFE_INTEGER) fail(); }
function operation(options?: MutationOptions) { const id = options?.operationId ?? ulid(); if (!/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i.test(id)) fail(); return id; }
export async function upsert(db: DatabaseService, owner: string, input: DraftWrite, options?: MutationOptions): Promise<DraftRecord> {
	const operationId = operation(options); revision(input.expectedRevision, 0);
	if (!/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i.test(input.id) || decodeDraftPayload(JSON.stringify(input.payload)).decoding !== 'supported') fail();
	const requestHash = await hash(input);
	return db.transaction(async tx => {
		const existing = await getDraft(tx, input.id);
		if (existing) { active(existing); owned(db, owner, input.id); }
		const previous = await replay<DraftRecord>(tx, operationId, 'upsert', requestHash); if (previous) return previous.result;
		if (existing && existing.decoding !== 'supported') fail('draft_unsupported');
		if ((existing?.revision ?? 0) !== input.expectedRevision) fail('draft_revision_conflict');
		const now = new Date().toISOString(), raw = JSON.stringify(input.payload), base = input.payload.baseTransaction === null ? null : JSON.stringify(input.payload.baseTransaction);
		if (existing) await tx.execute('UPDATE transaction_drafts SET payload=?,revision=revision+1,updated_at=?,base_transaction=? WHERE id=?', [raw, now, base, input.id]);
		else await tx.execute("INSERT INTO transaction_drafts (id,payload,revision,status,created_at,updated_at,base_transaction) VALUES (?,?,1,'active',?,?,?)", [input.id, raw, now, now, base]);
		const result = (await getDraft(tx, input.id))!; await receipt(tx, operationId, 'upsert', requestHash, result);
		// Claim changes happen only after the durable writes have succeeded.
		owners(db).set(input.id, owner); return result;
	});
}
export async function discard(db: DatabaseService, owner: string, id: string, expectedRevision: number, options?: MutationOptions) {
	const operationId = operation(options), requestHash = await hash({ id, expectedRevision });
	await db.transaction(async tx => {
		const r = await getDraft(tx, id); if (!r) fail(); owned(db, owner, id);
		if (await replay(tx, operationId, 'discard', requestHash)) return;
		active(r); if (r.revision !== expectedRevision || r.revision >= Number.MAX_SAFE_INTEGER) fail('draft_revision_conflict');
		await tx.execute("UPDATE transaction_drafts SET status='discarded',revision=revision+1,updated_at=? WHERE id=?", [new Date().toISOString(), id]);
		await receipt(tx, operationId, 'discard', requestHash, null);
	});
}
async function validate(tx: DatabaseService, payload: DraftPayloadV1, input: DraftSubmit['transaction']) {
	if (payload.currency !== await getCurrency(tx) || parseDraftAmount(payload.amount, payload.parsingLocale, payload.currency) !== input.amount || !Number.isSafeInteger(input.amount) || input.amount <= 0 || input.amount > 999999999999) fail();
	const date = new Date(input.date + 'T00:00:00Z');
	if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(input.date) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0,10) !== input.date) fail('invalid_date');
	if (input.kind !== payload.kind || input.date !== payload.date || input.account_id !== payload.accountId) fail();
	for (const [key, value] of [['transfer_account_id', payload.transferAccountId], ['refund_of_id', payload.refundOfId], ['tag_id', payload.tagId], ['payee', payload.payee], ['description', payload.description]] as const) if ((input[key] ?? null) !== (value || null)) fail();
	for (const id of [input.account_id, ...(input.transfer_account_id ? [input.transfer_account_id] : [])]) {
		const rows = await tx.query<{ currency: string }>('SELECT currency FROM accounts WHERE id=? AND deleted_at IS NULL', [id]); if (rows[0]?.currency !== payload.currency) fail();
	}
	if (input.kind === 'transfer') { if (!input.transfer_account_id || input.transfer_account_id === input.account_id || input.tag_id || input.refund_of_id) fail(); }
	else if (input.transfer_account_id || (input.kind !== 'refund' && input.refund_of_id)) fail();
	if (input.refund_of_id && !(await tx.query("SELECT id FROM transactions WHERE id=? AND kind='expense' AND deleted_at IS NULL", [input.refund_of_id])).length) fail();
}
/** Submission alone applies the saved links, atomically with the ledger write. */
async function applyForecastLinks(tx: DatabaseService, payload: DraftPayloadV1, links: DraftForecastLinks, edit: boolean, transactionId: string, amount: number) {
	// Re-pointing an existing payment's links needs explicit review, not a draft edit.
	if (edit && (links.obligationId !== null || links.reserveId !== null)) fail();
	if (links.obligationId !== null && links.reserveId !== null) fail();
	if (links.treatment === 'exceptional' && payload.kind === 'expense') {
		await tx.execute('INSERT OR IGNORE INTO forecast_exceptional_transactions (transaction_id) VALUES (?)', [transactionId]);
	}
	if (links.obligationId !== null) {
		// A payment may include more than the bill (a late fee); only the bill's share is attributed.
		const share = Math.min(amount, await obligationRemainingIn(tx, links.obligationId));
		await settleObligationIn(tx, { obligationId: links.obligationId, transactionId, transaction: null, amount: share });
	} else if (links.reserveId !== null) {
		const allocated = parseDraftAmount(links.allocatedAmount, payload.parsingLocale, payload.currency);
		if (allocated === null) fail();
		await allocateReserveIn(tx, { transactionId, reserveId: links.reserveId, amount: allocated });
	}
}
export async function submit(db: DatabaseService, owner: string, input: DraftSubmit, options?: MutationOptions): Promise<DraftSubmitResult> {
	const operationId = operation(options), requestHash = await hash(input);
	return db.transaction(async tx => {
		const previous = await replay<DraftSubmitResult>(tx, operationId, 'submit', requestHash); if (previous) return previous.result;
		const row = await stored(tx, input.id); if (!row) fail();
		// Result+fingerprint travels with the draft even when exporting/restoring.
		if (row.submit_operation_id === operationId && row.submit_result) {
			const saved = JSON.parse(row.submit_result) as { requestHash: string; result: DraftSubmitResult };
			if (saved.requestHash !== requestHash) fail('operation_id_conflict'); return saved.result;
		}
		const r = record(row); active(r); owned(db, owner, input.id);
		if (r.revision !== input.expectedRevision || r.revision >= Number.MAX_SAFE_INTEGER) fail('draft_revision_conflict');
		if (r.decoding !== 'supported') fail('draft_unsupported'); const p = r.payload;
		if (canonical(p.baseTransaction) !== canonical(input.baseTransaction)) fail('draft_revision_conflict');
		let original: Transaction | null = null;
		if (p.mode === 'new') { if (p.transactionId !== null || p.baseTransaction !== null) fail(); }
		else {
			if (!p.baseTransaction || p.transactionId !== p.baseTransaction.transaction.id) fail();
			let current: DraftBaseline; try { current = await baseline(tx, p.transactionId); } catch { fail('draft_revision_conflict'); }
			if (canonical(current) !== canonical(p.baseTransaction)) fail('draft_revision_conflict'); original = current.transaction;
		}
		await validate(tx, p, input.transaction);
		const transaction: NewTransaction = { ...input.transaction, transfer_account_id: input.transaction.transfer_account_id ?? undefined, refund_of_id: input.transaction.refund_of_id ?? undefined };
		let transactionId: string;
		if (original) {
			if (transaction.account_id !== original.account_id || ((transaction.refund_of_id ?? null) !== original.refund_of_id && transaction.kind !== 'transfer')) fail();
			await updateTransaction(tx, original.id, transaction); transactionId = original.id;
		} else transactionId = await createTransaction(tx, transaction);
		if (p.forecastLinks !== undefined) await applyForecastLinks(tx, p, p.forecastLinks, original !== null, transactionId, input.transaction.amount);
		const result = { draftId: input.id, transactionId, revision: r.revision + 1 };
		await tx.execute("UPDATE transaction_drafts SET status='submitted',revision=?,updated_at=?,submitted_transaction_id=?,submit_operation_id=?,submit_result=? WHERE id=?", [result.revision, new Date().toISOString(), transactionId, operationId, JSON.stringify({ requestHash, result }), input.id]);
		await receipt(tx, operationId, 'submit', requestHash, result); owners(db).delete(input.id); return result;
	});
}
