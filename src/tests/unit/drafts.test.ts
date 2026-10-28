import { validateDatabase } from '$lib/backup/validation';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb } from './helpers/test-db';
import { runMigrations } from '$lib/db/browser/migrations/runner';
import { migrations } from '$lib/db/browser/migrations';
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

it.each(['transaction_drafts', 'transaction_edit_versions'])('rejects missing schema-8 table %s while accepting undecodable raw payloads', async (table) => {
	await db.execute("INSERT INTO transaction_drafts (id,payload,revision,status,created_at,updated_at) VALUES ('d','{broken',1,'active','x','x')");
	expect(await validateDatabase(db, { exact: 8 })).toEqual({ valid: true, schemaVersion: 8 });
	await db.execute(`DROP TABLE ${table}`);
	expect(await validateDatabase(db, { exact: 8 })).toEqual({ valid: false, code: 'missing_table', schemaVersion: 8, table });
});
