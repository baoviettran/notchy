import { test, expect, rawQuery, rawExecute } from './fixtures/tauri-mock';
import type { Page } from '@playwright/test';
import type { DatabaseService } from '../../lib/db/browser/service';
import { validateDatabase } from '../../lib/backup/validation';
import { LATEST_SCHEMA_VERSION } from '../../lib/db/browser/migrations';

// Opt in explicitly: with no tauriMockOptions the app would boot the browser
// fallback, which proves nothing about the mock.
test.use({ tauriMockOptions: {} });

test('mock injects Tauri internals when requested', async ({ tauriMockPage: page }) => {
	await page.goto('/');
	await expect
		.poll(() => page.evaluate(() => typeof (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__))
		.toBe('object');
	await expect
		.poll(() => page.evaluate(() => typeof (window as unknown as Record<string, unknown>).__notchyMock))
		.toBe('object');
});


async function expectDraftSchema(page: Page) {
	await expect.poll(async () => {
		try { return await rawQuery<{ value: string }>(page, "SELECT value FROM app_meta WHERE key='schema_version'"); }
		catch { return []; }
	}).toEqual([{ value: String(LATEST_SCHEMA_VERSION) }]);
	expect(await rawQuery(page, "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('transaction_drafts','transaction_edit_versions') ORDER BY name")).toEqual([
		{ name: 'transaction_drafts' }, { name: 'transaction_edit_versions' }
	]);
	expect(await rawQuery(page, "SELECT name FROM sqlite_master WHERE type='trigger' AND (name LIKE 'trg_content_transaction_drafts_%' OR name LIKE 'trg_transaction_edit_versions_%') ORDER BY name")).toEqual([
		{ name: 'trg_content_transaction_drafts_delete' }, { name: 'trg_content_transaction_drafts_insert' }, { name: 'trg_content_transaction_drafts_update' },
		{ name: 'trg_transaction_edit_versions_delete' }, { name: 'trg_transaction_edit_versions_insert' }, { name: 'trg_transaction_edit_versions_update' }
	]);
	const sqlite = { query: <T>(sql: string, values?: unknown[]) => rawQuery<T>(page, sql, values) } as DatabaseService;
	expect(await validateDatabase(sqlite, { exact: LATEST_SCHEMA_VERSION })).toEqual({ valid: true, schemaVersion: LATEST_SCHEMA_VERSION });
	const [before] = await rawQuery<{ revision: number }>(page, 'SELECT content_revision AS revision FROM automatic_backup_state');
	await rawExecute(page, "INSERT INTO transaction_drafts (id,payload,revision,status,created_at,updated_at) VALUES ('draft','{broken',1,'active','x','x')");
	await rawExecute(page, "UPDATE transaction_drafts SET revision=2,updated_at='later' WHERE id='draft'");
	expect(await rawQuery(page, 'SELECT content_revision AS revision FROM automatic_backup_state')).toEqual([{ revision: before.revision + 1 }]);
	await rawExecute(page, "UPDATE transaction_drafts SET status='discarded' WHERE id='draft'");
	expect(await rawQuery(page, 'SELECT content_revision AS revision FROM automatic_backup_state')).toEqual([{ revision: before.revision + 2 }]);
	await rawExecute(page, "INSERT INTO accounts (id,name,type,currency,created_at,updated_at) VALUES ('schema-account','Schema','cash','VND','x','x')");
	await rawExecute(page, "INSERT INTO transactions (id,kind,date,amount,account_id,created_at,updated_at) VALUES ('schema-tx','expense','2026-10-28',1,'schema-account','x','x')");
	await rawExecute(page, "UPDATE transactions SET amount=2 WHERE id='schema-tx'");
	await rawExecute(page, "DELETE FROM transactions WHERE id='schema-tx'");
	expect(await rawQuery(page, "SELECT revision FROM transaction_edit_versions WHERE transaction_id='schema-tx'")).toEqual([{ revision: 3 }]);
}

test('publishes the complete current draft schema when creating a profile', async ({ tauriMockPage: page }) => {
	await page.goto('/');
	await page.evaluate(async () => {
		const ipc = (window as any).__TAURI_INTERNALS__;
		const profile = await ipc.invoke('profile_create', { name: 'Schema' });
		await ipc.invoke('profile_activate', { id: profile.id });
	});
	await expectDraftSchema(page);
});

test.describe('released profile upgrade schema', () => {
	test.use({ tauriMockOptions: { initialSchemaVersion: 4 } });
	test('publishes the complete current draft schema after upgrading a released profile', async ({ tauriMockPage: page }) => {
		await page.goto('/');
		await expectDraftSchema(page);
	});
});
