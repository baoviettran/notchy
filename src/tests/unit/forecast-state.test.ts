import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { validateDatabase } from '$lib/backup/validation';
import { runMigrations } from '$lib/db/browser/migrations/runner';
import { LATEST_SCHEMA_VERSION, migrations } from '$lib/db/browser/migrations';
import { createTestDb } from './helpers/test-db';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { FORECAST_SCHEMA } from '$lib/db/browser/migrations/009_spending_forecast';

// Mirrors native schema 10; forecast_mutation_receipts is the browser-only retry journal.
const FORECAST_TABLES = [
	'bill_earmarks',
	'forecast_accounts',
	'forecast_coverage',
	'forecast_exceptional_transactions',
	'forecast_mutation_receipts',
	'forecast_obligations',
	'forecast_reserves',
	'forecast_settings',
	'income_occurrences',
	'income_sources',
	'obligation_settlements',
	'reserve_allocations',
	'schedule_occurrence_links'
];

type Db = ReturnType<typeof createTestDb>;

async function ledgerSnapshot(db: Db) {
	return {
		balances: await db.query(
			"SELECT account_id, SUM(CASE WHEN kind = 'income' THEN amount ELSE -amount END) AS balance FROM transactions GROUP BY account_id ORDER BY account_id"
		),
		ids: await db.query('SELECT id FROM transactions ORDER BY id'),
		drafts: await db.query('SELECT id, payload, revision, status FROM transaction_drafts ORDER BY id')
	};
}

async function seedSchema8(db: Db) {
	await runMigrations(db, migrations.filter((migration) => migration.version <= 8));
	await db.execute("INSERT INTO accounts (id,name,type,created_at,updated_at) VALUES ('cash','Cash','cash','x','x'), ('bank','Bank','checking','x','x')");
	await db.execute("INSERT INTO transactions (id,kind,date,amount,account_id,created_at,updated_at) VALUES ('t1','income','2026-10-10',10000000,'bank','x','x'), ('t2','expense','2026-10-12',250000,'cash','x','x')");
	await db.execute("INSERT INTO transaction_drafts (id,payload,revision,status,created_at,updated_at) VALUES ('d1','{raw draft',3,'active','x','x')");
}

describe('browser forecast schema', () => {
	let db: Db;
	beforeEach(() => {
		db = createTestDb();
	});
	afterEach(async () => {
		await db.close();
	});

	it('does preserve ledger and drafts during the forecast migration', async () => {
		await seedSchema8(db);
		const before = await ledgerSnapshot(db);
		await runMigrations(db, migrations);
		expect(await ledgerSnapshot(db)).toEqual(before);
		expect(LATEST_SCHEMA_VERSION).toBe(9);
		expect(await validateDatabase(db, { exact: 9 })).toEqual({ valid: true, schemaVersion: 9 });
	});

	it('does create every forecast table with an unconfigured singleton and no invented income', async () => {
		await runMigrations(db, migrations);
		const tables = await db.query<{ name: string }>(
			"SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE 'forecast_%' OR name LIKE 'income_%' OR name IN ('bill_earmarks','obligation_settlements','reserve_allocations','schedule_occurrence_links')) ORDER BY name"
		);
		expect(tables.map((row) => row.name)).toEqual(FORECAST_TABLES);
		expect(await db.query('SELECT id, buffer, accounts_configured, revision, content_revision FROM forecast_settings')).toEqual([
			{ id: 1, buffer: 0, accounts_configured: 0, revision: 0, content_revision: 0 }
		]);
		expect(await db.query('SELECT COUNT(*) AS count FROM income_sources')).toEqual([{ count: 0 }]);
	});

	it.each(FORECAST_TABLES)('does reject a schema-9 database missing %s', async (table) => {
		await runMigrations(db, migrations);
		await db.execute('PRAGMA foreign_keys = OFF');
		await db.execute(`DROP TABLE ${table}`);
		expect(await validateDatabase(db, { exact: 9 })).toEqual({ valid: false, code: 'missing_table', schemaVersion: 9, table });
	});

	it('does advance forecast and backup revisions on forecast writes without touching the ledger', async () => {
		await seedSchema8(db);
		await runMigrations(db, migrations);
		const backupBefore = await db.query<{ content_revision: number }>('SELECT content_revision FROM automatic_backup_state');
		await db.execute("INSERT INTO forecast_coverage (from_date, through_date, complete) VALUES ('2026-01-01','2026-01-07',1)");
		await db.execute("INSERT INTO forecast_accounts (account_id) VALUES ('cash')");
		expect(await db.query('SELECT content_revision FROM forecast_settings')).toEqual([{ content_revision: 2 }]);
		const backupAfter = await db.query<{ content_revision: number }>('SELECT content_revision FROM automatic_backup_state');
		expect(backupAfter[0].content_revision).toBeGreaterThan(backupBefore[0].content_revision);
		expect(await db.query('SELECT COUNT(*) AS count FROM transactions')).toEqual([{ count: 2 }]);
	});

	it('does refuse duplicate financial attribution at the schema level', async () => {
		await seedSchema8(db);
		await runMigrations(db, migrations);
		await db.execute("INSERT INTO income_sources (id,name,amount,account_id,frequency,anchor_date,created_at,updated_at) VALUES ('s','Salary',1,'bank','monthly','2026-10-10','x','x')");
		await db.execute("INSERT INTO income_occurrences (id,source_id,original_date,expected_date,status,received_transaction_id,created_at,updated_at) VALUES ('o1','s','2026-10-10','2026-10-10','received','t1','x','x')");
		await expect(db.execute("INSERT INTO income_occurrences (id,source_id,original_date,expected_date,status,created_at,updated_at) VALUES ('o2','s','2026-10-10','2026-10-12','expected','x','x')")).rejects.toThrow();
		await expect(db.execute("INSERT INTO income_occurrences (id,source_id,original_date,expected_date,status,received_transaction_id,created_at,updated_at) VALUES ('o3','s','2026-11-10','2026-11-10','received','t1','x','x')")).rejects.toThrow();
		await expect(db.execute("INSERT INTO forecast_reserves (id,name,account_id,amount,created_at,updated_at) VALUES ('r','R','cash',0,'x','x')")).rejects.toThrow();
	});
});

describe('forecast schema parity', () => {
	it('does keep the browser schema byte-identical to native FORECAST_SCHEMA', () => {
		const rust = readFileSync(fileURLToPath(new URL('../../../src-tauri/src/database/migrations.rs', import.meta.url)), 'utf8');
		const block = rust.slice(rust.indexOf('pub(crate) const FORECAST_SCHEMA'), rust.indexOf('pub(crate) fn forecast_revision_statements'));
		const native = [...block.matchAll(/r#"([\s\S]*?)"#/g)].map((match) => match[1]);
		expect(native.length).toBeGreaterThan(10);
		expect(FORECAST_SCHEMA).toEqual(native);
	});
});
