import { validateDatabase } from '$lib/backup/validation';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestDbFromPath, createTestDb } from './helpers/test-db';
import { runMigrations } from '$lib/db/browser/migrations/runner';
import { migrations } from '$lib/db/browser/migrations';
import { BrowserDatabaseClient } from '$lib/db/browser/client';
import { parseDraftAmount } from '$lib/drafts/amount';
import cases from '../fixtures/draft-amount-cases.json';
import { NativeDraftOps } from '$lib/db/native/drafts';
import { invokeWith, type NativeCall } from '$lib/native/invoke';
import { decodeDraftPayload } from '$lib/db/browser/repos/drafts';
import { ulid } from '$lib/utils/id';
import type { DraftPayloadV1 } from '$lib/drafts/types';

describe('canonical draft amount', () => {
	it.each(cases)('does parse $raw ($locale/$currency) with exact minor units', ({ raw, locale, currency, minorUnits }) => {
		expect(parseDraftAmount(raw, locale, currency)).toBe(minorUnits);
	});
	it('does reject excessive bytes, depth and checked intermediate overflow', () => {
		for (const raw of [' '.repeat(513) + '1', '('.repeat(32) + '1' + ')'.repeat(32), '170141183460469231731687303715884105727*2/2']) {
			expect(parseDraftAmount(raw, 'en', 'VND')).toBeNull();
		}
	});
});
describe('browser drafts', () => {
	let db: ReturnType<typeof createTestDb>;
	let client: BrowserDatabaseClient;
	let accountId: string;
	let payload: DraftPayloadV1;
	beforeEach(async () => {
		db = createTestDb(); await runMigrations(db, migrations); client = new BrowserDatabaseClient(db);
		accountId = await client.accounts.create({ name: 'Cash', type: 'cash', currency: 'VND' });
		payload = { version: 1, surface: 'full', mode: 'new', transactionId: null, baseTransaction: null, kind: 'expense', amount: '25k', date: '2026-10-26', accountId, transferAccountId: '', refundOfId: '', tagId: '', payee: '', description: '', quickText: '', parsingLocale: 'en', currency: 'VND' };
	});
	it('does preserve incomplete input across adapter reopen and independent drafts', async () => {
		const id = ulid(); payload.amount = '1+'; payload.accountId = 'missing'; payload.tagId = 'missing';
		await client.drafts.upsert({ id, expectedRevision: 0, payload });
		await client.drafts.upsert({ id: ulid(), expectedRevision: 0, payload });
		const reopened = new BrowserDatabaseClient(db);
		expect(await reopened.drafts.list()).toHaveLength(2);
		expect(await reopened.drafts.get(id)).toMatchObject({ decoding: 'supported', payload });
	});
	it('does reject stale updates and retain discard tombstones', async () => {
		const id = ulid(); await client.drafts.upsert({ id, expectedRevision: 0, payload });
		await expect(client.drafts.upsert({ id, expectedRevision: 0, payload })).rejects.toMatchObject({ code: 'draft_revision_conflict' });
		await client.drafts.discard(id, 1);
		await expect(client.drafts.upsert({ id, expectedRevision: 2, payload })).rejects.toMatchObject({ code: 'draft_terminal' });
		expect(await client.drafts.get(id)).toMatchObject({ status: 'discarded' });
	});
	it('does decode records independently and preserve exact unsupported input', async () => {
		// A structurally supported but financially incomplete draft beside opaque rows.
		payload.amount = '1+'; payload.accountId = 'missing'; payload.tagId = 'missing';
		const id = ulid(); await client.drafts.upsert({ id, expectedRevision: 0, payload });
		const opaque = [{ id: ulid(), decoding: 'unsupported', raw: ' {"version":99} ' }, { id: ulid(), decoding: 'invalid', raw: '{broken' }];
		for (const row of opaque) {
			await db.execute("INSERT INTO transaction_drafts (id,payload,revision,status,created_at,updated_at) VALUES (?,?,1,'active','now','now')", [row.id, row.raw]);
		}
		const records = await client.drafts.list(); expect(records).toHaveLength(3);
		for (const row of opaque) expect(records.find(r => r.id === row.id)).toMatchObject({ decoding: row.decoding, rawPayload: row.raw });
		expect(records.find(r => r.id === id)).toMatchObject({ decoding: 'supported', payload });
		const repaired = { ...payload, amount: '25k', accountId, tagId: '' };
		for (const row of opaque) {
			await client.drafts.claim(row.id);
			await expect(client.drafts.upsert({ id: row.id, expectedRevision: 1, payload: repaired })).rejects.toMatchObject({ code: 'draft_unsupported' });
			await expect(client.drafts.submit({ id: row.id, expectedRevision: 1, baseTransaction: null, transaction: { kind: 'expense', date: payload.date, amount: 25000, account_id: accountId, transfer_account_id: null, refund_of_id: null, tag_id: null, payee: null, description: null } })).rejects.toMatchObject({ code: 'draft_unsupported' });
			await client.drafts.discard(row.id, 1);
			expect(await client.drafts.get(row.id)).toMatchObject({ status: 'discarded', rawPayload: row.raw });
		}
		// The supported draft remains editable, and after repair it still submits.
		await client.drafts.upsert({ id, expectedRevision: 1, payload: repaired });
		const result = await client.drafts.submit({ id, expectedRevision: 2, baseTransaction: null, transaction: { kind: 'expense', date: payload.date, amount: 25000, account_id: accountId, transfer_account_id: null, refund_of_id: null, tag_id: null, payee: null, description: null } });
		expect(result).toMatchObject({ draftId: id, revision: 3 });
		expect(await db.query('SELECT * FROM transactions')).toHaveLength(1);
	});
	it('does replay a draft mutation without a second ledger effect', async () => {
		const id = ulid(); await client.drafts.upsert({ id, expectedRevision: 0, payload });
		const input = { id, expectedRevision: 1, baseTransaction: null, transaction: { kind: 'expense' as const, date: payload.date, amount: 25000, account_id: payload.accountId, transfer_account_id: null, refund_of_id: null, tag_id: null, payee: null, description: null } };
		const options = { operationId: ulid() };
		const result = await client.drafts.submit(input, options);
		expect(await new BrowserDatabaseClient(db).drafts.submit(input, options)).toEqual(result);
		const transactionRows = await db.query('SELECT * FROM transactions');
		expect(transactionRows).toHaveLength(1);
		await expect(client.drafts.submit({ ...input, transaction: { ...input.transaction, amount: 3 } }, options)).rejects.toThrow();
	});
	it('does roll back a failed ledger submit and retain the editable draft', async () => {
		const id = ulid(); payload.tagId = 'missing'; await client.drafts.upsert({ id, expectedRevision: 0, payload });
		await expect(client.drafts.submit({ id, expectedRevision: 1, baseTransaction: null, transaction: { kind: 'expense', date: payload.date, amount: 25000, account_id: payload.accountId, tag_id: 'missing', transfer_account_id: null, refund_of_id: null, payee: null, description: null } })).rejects.toMatchObject({ code: 'database_invalid' });
		expect(await db.query('SELECT * FROM transactions')).toHaveLength(0);
		expect(await client.drafts.get(id)).toMatchObject({ revision: 1, status: 'active' });
	});
	it('does roll back a ledger insert if draft retirement fails', async () => {
		const id = ulid(); await client.drafts.upsert({ id, expectedRevision: 0, payload });
		await db.execute(`CREATE TRIGGER fail_retirement BEFORE UPDATE ON transaction_drafts WHEN NEW.status='submitted' BEGIN SELECT RAISE(ABORT, 'test retirement failure'); END`);
		const input = { id, expectedRevision: 1, baseTransaction: null, transaction: { kind: 'expense' as const, date: payload.date, amount: 25000, account_id: payload.accountId, transfer_account_id: null, refund_of_id: null, tag_id: null, payee: null, description: null } };
		const options = { operationId: ulid() };
		await expect(client.drafts.submit(input, options)).rejects.toMatchObject({ code: 'database_invalid' });
		expect(await db.query('SELECT * FROM transactions')).toHaveLength(0);
		expect(await client.drafts.get(id)).toMatchObject({ status: 'active', revision: 1 });
		await db.execute('DROP TRIGGER fail_retirement'); await client.drafts.submit(input, options);
		expect(await db.query('SELECT * FROM transactions')).toHaveLength(1);
	});

	it('does reject lossy numeric JSON encodings and incomplete nested snapshots independently', () => {
		const raw = JSON.stringify(payload);
		for (const value of [raw.replace('"version":1', '"version":1.0'), raw.replace('"version":1', '"version":1e0'), raw.replace('"surface":"full"', '"surface":"quick","surface":"full"'), JSON.stringify({ ...payload, surface: ['full'] }), JSON.stringify({ ...payload, mode: ['new'] }), JSON.stringify({ ...payload, unknown: 'field' }), JSON.stringify({ ...payload, baseTransaction: { revision: 1, transaction: { id: 'partial' } } })]) {
			expect(decodeDraftPayload(value).decoding).toBe('invalid');
		}
		expect(decodeDraftPayload('{"version":99.0}').decoding).toBe('invalid');
		expect(decodeDraftPayload('{"version":{"integer":true,"numeric":"99"}}').decoding).toBe('invalid');
	});

	it('does retain idempotent upsert and discard receipts while rejecting changed requests', async () => {
		const id = ulid(), options = { operationId: ulid() }, write = { id, expectedRevision: 0, payload };
		const r = await client.drafts.upsert(write, options);
		expect(await client.drafts.upsert(write, options)).toEqual(r);
		await expect(client.drafts.upsert({ ...write, payload: { ...payload, amount: '30' } }, options)).rejects.toMatchObject({ code: 'operation_id_conflict' });
		const discard = { operationId: ulid() }; await client.drafts.discard(id, 1, discard); await client.drafts.discard(id, 1, discard);
	});
	it('does coordinate owners and permit explicit release and reclaim', async () => {
		const id = ulid(); await client.drafts.upsert({ id, expectedRevision: 0, payload });
		const other = new BrowserDatabaseClient(db);
		await expect(other.drafts.claim(id)).rejects.toMatchObject({ code: 'draft_ownership_conflict' });
		await client.drafts.release(id); await other.drafts.claim(id);
		await expect(client.drafts.upsert({ id, expectedRevision: 1, payload })).rejects.toMatchObject({ code: 'draft_ownership_conflict' });
	});
	it('does reject stale edit baselines without destroying proposed input', async () => {
		const transactionId = await client.transactions.create({ kind: 'expense', date: payload.date, amount: 1, account_id: payload.accountId });
		const base = await client.drafts.baseline(transactionId);
		payload.mode = 'edit'; payload.transactionId = transactionId; payload.baseTransaction = base;
		const id = ulid(); await client.drafts.upsert({ id, expectedRevision: 0, payload });
		await client.transactions.update(transactionId, { amount: 2 });
		await expect(client.drafts.submit({ id, expectedRevision: 1, baseTransaction: base, transaction: { ...base.transaction, amount: 25000 } })).rejects.toMatchObject({ code: 'draft_revision_conflict' });
		expect(await client.drafts.get(id)).toMatchObject({ status: 'active', payload });
	});
	it('does reject unsupported submits with a stable error and permit raw export', async () => {
		const id = ulid(); await client.drafts.upsert({ id, expectedRevision: 0, payload });
		await db.execute('UPDATE transaction_drafts SET payload=? WHERE id=?', [' {"version":99} ', id]);
		await expect(client.drafts.upsert({ id, expectedRevision: 1, payload })).rejects.toMatchObject({ code: 'draft_unsupported' });
		await expect(client.drafts.submit({ id, expectedRevision: 1, baseTransaction: null, transaction: { kind: 'expense', date: payload.date, amount: 25000, account_id: payload.accountId, transfer_account_id: null, refund_of_id: null, tag_id: null, payee: null, description: null } })).rejects.toMatchObject({ code: 'draft_unsupported' });
		expect(decodeDraftPayload(' {"version":99} ')).toMatchObject({ rawPayload: ' {"version":99} ' });
	});

});

describe('native draft boundary', () => {
	it('does carry one operation ID with camelCase arguments and keep claims out of mutation storage', async () => {
		const calls: { command: string; args?: Record<string, unknown> }[] = [];
		const call: NativeCall = async <T>(command: string, args?: Record<string, unknown>) => { calls.push({ command, args }); return null as T; };
		const adapter = new NativeDraftOps((command, args, options) => invokeWith(call, command, args, options));
		await adapter.discard('draft', 3, { operationId: 'one-operation' });
		await adapter.baseline('transaction'); await adapter.claim('draft'); await adapter.release('draft');
		expect(calls).toEqual([
			{ command: 'draft_discard', args: { id: 'draft', expectedRevision: 3, operationId: 'one-operation' } },
			{ command: 'draft_baseline', args: { transactionId: 'transaction' } },
			{ command: 'draft_claim', args: { id: 'draft' } },
			{ command: 'draft_release', args: { id: 'draft' } }
		]);
	});
});

describe('existing durable schema coverage', () => {
let db: ReturnType<typeof createTestDb>;
beforeEach(async () => { db = createTestDb(); await runMigrations(db, migrations); });
afterEach(async () => { await db.close(); });
describe('durable draft persistence schema', () => {
	it('preserves invalid raw input and multiple IDs without writing the ledger', async () => {
		const payload = JSON.stringify({ version: 1, amount: '1..5tr', date: '', accountId: '', quickText: '  unfinished ? ' });
		for (const id of ['first', 'second']) await db.execute("INSERT INTO transaction_drafts (id,payload,revision,status,created_at,updated_at) VALUES (?,?,1,'active','x','x')", [id, payload]);
		expect(await db.query('SELECT payload FROM transaction_drafts ORDER BY id')).toEqual([{ payload }, { payload }]);
		expect(await db.query('SELECT COUNT(*) AS count FROM transactions')).toEqual([{ count: 0 }]);
	});
	it('counts payload and terminal content changes while ignoring timestamps and revision bookkeeping', async () => {
		await db.execute("INSERT INTO transaction_drafts (id,payload,revision,status,created_at,updated_at) VALUES ('d','raw',1,'active','x','x')");
		await db.execute("UPDATE transaction_drafts SET revision=2, updated_at='later'");
		expect(await db.query('SELECT content_revision FROM automatic_backup_state')).toEqual([{ content_revision: 1 }]);
		await db.execute("UPDATE transaction_drafts SET payload='changed', status='discarded'");
		expect(await db.query('SELECT content_revision FROM automatic_backup_state')).toEqual([{ content_revision: 2 }]);
	});
	it('seeds old transaction versions and keeps versions monotonic across edits and deletion', async () => {
		await db.execute("INSERT INTO accounts (id,name,type,created_at,updated_at) VALUES ('a','A','cash','x','x')");
		await db.execute("INSERT INTO transactions (id,kind,date,amount,account_id,created_at,updated_at) VALUES ('t','expense','2026-10-28',1,'a','x','x')");
		await db.execute("UPDATE transactions SET amount=2 WHERE id='t'");
		expect(await db.query('SELECT revision FROM transaction_edit_versions')).toEqual([{ revision: 2 }]);
		await db.execute("DELETE FROM transactions WHERE id='t'");
		expect(await db.query('SELECT revision FROM transaction_edit_versions')).toEqual([{ revision: 3 }]);
	});
});

it.each(['transaction_drafts', 'transaction_edit_versions', 'draft_mutation_receipts'])('rejects missing schema-8 table %s while accepting undecodable raw payloads', async (table) => {
	await db.execute("INSERT INTO transaction_drafts (id,payload,revision,status,created_at,updated_at) VALUES ('d','{broken',1,'active','x','x')");
	expect(await validateDatabase(db, { exact: 8 })).toEqual({ valid: true, schemaVersion: 8 });
	await db.execute(`DROP TABLE ${table}`);
	expect(await validateDatabase(db, { exact: 8 })).toEqual({ valid: false, code: 'missing_table', schemaVersion: 8, table });
});

});

describe('durable browser receipts', () => {
	it('does preserve two drafts with exact payloads across a physical reopen', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'notchy-drafts-')), path = join(dir, 'profile.db');
		let db = createTestDbFromPath(path);
		try {
			await runMigrations(db, migrations); let client = new BrowserDatabaseClient(db);
			const accountId = await client.accounts.create({ name: 'Cash', type: 'cash', currency: 'VND' });
			const base: DraftPayloadV1 = { version: 1, surface: 'full', mode: 'new', transactionId: null, baseTransaction: null, kind: 'expense', amount: '25k', date: '2026-10-26', accountId, transferAccountId: '', refundOfId: '', tagId: '', payee: '', description: '', quickText: '', parsingLocale: 'en', currency: 'VND' };
			const drafts = [
				{ ...base, amount: '1+', accountId: 'missing', tagId: 'missing', quickText: '1+ partial' },
				{ ...base, amount: '1.234,56', parsingLocale: 'vi', date: '' }
			];
			const ids = [ulid(), ulid()];
			for (const [index, payload] of drafts.entries()) await client.drafts.upsert({ id: ids[index], expectedRevision: 0, payload });
			await db.close(); db = createTestDbFromPath(path); client = new BrowserDatabaseClient(db);
			const records = await client.drafts.list();
			expect(records).toHaveLength(2);
			for (const [index, payload] of drafts.entries()) expect(records.find(r => r.id === ids[index])).toMatchObject({ decoding: 'supported', payload });
		} finally { await db.close(); await rm(dir, { recursive: true, force: true }); }
	});
	it('does recover a successful submit after a physical SQLite close and reopen', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'notchy-drafts-')), path = join(dir, 'profile.db');
		let db = createTestDbFromPath(path);
		try {
			await runMigrations(db, migrations); const client = new BrowserDatabaseClient(db);
			const accountId = await client.accounts.create({ name: 'Cash', type: 'cash', currency: 'VND' });
			const payload: DraftPayloadV1 = { version: 1, surface: 'quick', mode: 'new', transactionId: null, baseTransaction: null, kind: 'expense', amount: '25k', date: '2026-10-26', accountId, transferAccountId: '', refundOfId: '', tagId: '', payee: '', description: '', quickText: '25k raw', parsingLocale: 'en', currency: 'VND' };
			const id = ulid(); await client.drafts.upsert({ id, expectedRevision: 0, payload });
			const input = { id, expectedRevision: 1, baseTransaction: null, transaction: { kind: 'expense' as const, date: payload.date, amount: 25000, account_id: accountId, transfer_account_id: null, refund_of_id: null, tag_id: null, payee: null, description: null } }, options = { operationId: ulid() };
			const result = await client.drafts.submit(input, options); await db.close(); db = createTestDbFromPath(path);
			const reopened = new BrowserDatabaseClient(db); await reopened.meta.set('currency', 'USD');
			// Even the draft-local result is sufficient when the retry journal is absent.
			await db.execute('DELETE FROM draft_mutation_receipts');
			expect(await reopened.drafts.submit(input, options)).toEqual(result);
			expect(await db.query('SELECT * FROM transactions')).toHaveLength(1);
		} finally { await db.close(); await rm(dir, { recursive: true, force: true }); }
	});
});
