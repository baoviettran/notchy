import type { DatabaseService } from '../db';

/**
 * Copy the live database into `backupDir` as a timestamped VACUUM INTO file.
 */
export async function createBackup(db: DatabaseService, backupDir: string): Promise<string> {
	const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
	const filename = `notchy-backup-${timestamp}.sqlite`;
	const path = `${backupDir}/${filename}`;
	// VACUUM INTO does not accept a bound parameter for the filename — it must be
	// a string literal. Inline an escaped literal (SQL doubles single-quotes).
	await db.execute(`VACUUM INTO '${path.replace(/'/g, "''")}'`);
	return path;
}

/**
 * Export all tables as CSV. Returns a map of table name → CSV content.
 */
export async function exportCsv(db: DatabaseService): Promise<Map<string, string>> {
	const tables = ['accounts', 'category_types', 'category_tags', 'transactions', 'budgets', 'goals', 'reconciliations'];
	const result = new Map<string, string>();

	for (const table of tables) {
		const rows = await db.query<Record<string, unknown>>(`SELECT * FROM ${table} WHERE deleted_at IS NULL`);
		if (rows.length === 0) {
			result.set(table, '');
			continue;
		}
		const headers = Object.keys(rows[0]);
		const lines = [headers.join(',')];
		for (const row of rows) {
			lines.push(headers.map((header) => csvEscape(String(row[header] ?? ''))).join(','));
		}
		result.set(table, lines.join('\n'));
	}
	return result;
}

export { validateDatabase } from './validation';
export {
	createVerifiedUpgradeBackup,
	getUpgradeBackupsToDelete,
	parseUpgradeBackupName
} from './upgrade';

function csvEscape(value: string): string {
	// CSV formula injection: a value beginning with = + - @ or TAB/CR is
	// interpreted as a formula by Excel/LibreOffice (e.g. =HYPERLINK to
	// exfiltrate other cells). Prefix with a single quote — spreadsheets render
	// it as text and hide the leading quote. Neutralize BEFORE quoting.
	let escaped = value;
	if (/^[=+\-@\t\r]/.test(escaped)) {
		escaped = `'${escaped}`;
	}
	if (escaped.includes(',') || escaped.includes('"') || escaped.includes('\n')) {
		return `"${escaped.replace(/"/g, '""')}"`;
	}
	return escaped;
}
