import { createTestDb } from './test-db';
import { BrowserDatabaseClient } from '$lib/db/browser/client';
import { runMigrations } from '$lib/db/browser/migrations/runner';
import { migrations } from '$lib/db/browser/migrations';

/** Fresh migrated browser client per test, mirroring the drafts.test.ts harness. */
export async function makeTestClient(): Promise<{ db: ReturnType<typeof createTestDb>; client: BrowserDatabaseClient }> {
	const db = createTestDb();
	await runMigrations(db, migrations);
	const client = new BrowserDatabaseClient(db);
	return { db, client };
}

/** Clear every table for DB singletons a test module re-uses across tests. */
export async function resetTestDb(db: ReturnType<typeof createTestDb>): Promise<void> {
	// app_meta / change_log are kept: the change-log triggers capture deletes
	// and need device_id, and a wiped device identity breaks every later write.
	const tables = [
		'draft_mutation_receipts', 'transaction_edit_versions', 'transaction_drafts',
		'categorize_rules', 'transactions', 'reconciliations', 'schedules',
		'accounts', 'category_tags', 'category_types', 'budgets', 'goals',
		'automatic_backup_copies', 'automatic_backup_state'
	];
	for (const table of tables) {
		try {
			await db.execute(`DELETE FROM ${table}`);
		} catch {
			// A missing table only means this migration set doesn't have it.
		}
	}
}
