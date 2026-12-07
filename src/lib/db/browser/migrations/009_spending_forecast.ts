import type { DatabaseService } from '../service';
import type { Migration } from './runner';

// Browser schema 9 mirrors native schema 10 (`src-tauri/src/database/migrations.rs`, FORECAST_SCHEMA).
export const FORECAST_TABLES = [
	'forecast_settings',
	'forecast_accounts',
	'income_sources',
	'income_occurrences',
	'schedule_occurrence_links',
	'forecast_obligations',
	'obligation_settlements',
	'forecast_reserves',
	'bill_earmarks',
	'reserve_allocations',
	'forecast_coverage',
	'forecast_exceptional_transactions'
] as const;

export const FORECAST_SCHEMA = [
	`CREATE TABLE IF NOT EXISTS forecast_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    buffer INTEGER NOT NULL DEFAULT 0 CHECK (buffer BETWEEN 0 AND 9007199254740991),
    accounts_configured INTEGER NOT NULL DEFAULT 0 CHECK (accounts_configured IN (0, 1)),
    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991),
    content_revision INTEGER NOT NULL DEFAULT 0 CHECK (content_revision BETWEEN 0 AND 9007199254740991)
)`,
	`INSERT OR IGNORE INTO forecast_settings (id) VALUES (1)`,
	`CREATE TABLE IF NOT EXISTS forecast_accounts (
    account_id TEXT PRIMARY KEY REFERENCES accounts(id)
)`,
	`CREATE TABLE IF NOT EXISTS income_sources (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
    amount INTEGER NOT NULL CHECK (amount > 0 AND amount <= 999999999999),
    account_id TEXT NOT NULL REFERENCES accounts(id),
    frequency TEXT NOT NULL CHECK (frequency IN ('weekly', 'biweekly', 'monthly', 'yearly')),
    anchor_date TEXT NOT NULL CHECK (anchor_date BETWEEN '1970-01-01' AND '2100-12-31'),
    end_date TEXT CHECK (end_date IS NULL OR end_date >= anchor_date),
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    funds_spending INTEGER NOT NULL DEFAULT 1 CHECK (funds_spending IN (0, 1)),
    schedule_id TEXT UNIQUE REFERENCES schedules(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
)`,
	`CREATE TABLE IF NOT EXISTS income_occurrences (
    id TEXT PRIMARY KEY,
    source_id TEXT NOT NULL REFERENCES income_sources(id),
    original_date TEXT NOT NULL CHECK (original_date BETWEEN '1970-01-01' AND '2100-12-31'),
    expected_date TEXT NOT NULL CHECK (expected_date BETWEEN '1970-01-01' AND '2100-12-31'),
    status TEXT NOT NULL CHECK (status IN ('expected', 'received', 'skipped')),
    received_transaction_id TEXT UNIQUE REFERENCES transactions(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (source_id, original_date),
    CHECK ((status = 'received') = (received_transaction_id IS NOT NULL))
)`,
	`CREATE TABLE IF NOT EXISTS schedule_occurrence_links (
    id TEXT PRIMARY KEY,
    schedule_id TEXT NOT NULL REFERENCES schedules(id),
    original_date TEXT NOT NULL CHECK (original_date BETWEEN '1970-01-01' AND '2100-12-31'),
    transaction_id TEXT UNIQUE REFERENCES transactions(id),
    created_at TEXT NOT NULL,
    UNIQUE (schedule_id, original_date)
)`,
	`CREATE TABLE IF NOT EXISTS forecast_obligations (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
    kind TEXT NOT NULL CHECK (kind IN ('expense', 'transfer')),
    account_id TEXT NOT NULL REFERENCES accounts(id),
    transfer_account_id TEXT REFERENCES accounts(id),
    amount INTEGER NOT NULL CHECK (amount > 0 AND amount <= 999999999999),
    due_date TEXT NOT NULL CHECK (due_date BETWEEN '1970-01-01' AND '2100-12-31'),
    bucket_id TEXT REFERENCES category_types(id),
    treatment TEXT NOT NULL CHECK (treatment IN ('ordinary', 'exceptional', 'scheduled')),
    status TEXT NOT NULL CHECK (status IN ('open', 'cancelled', 'settled')),
    schedule_occurrence_id TEXT UNIQUE REFERENCES schedule_occurrence_links(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK ((kind = 'transfer') = (transfer_account_id IS NOT NULL)),
    CHECK (transfer_account_id IS NULL OR transfer_account_id <> account_id),
    CHECK (treatment <> 'ordinary' OR bucket_id IS NOT NULL)
)`,
	`CREATE TABLE IF NOT EXISTS obligation_settlements (
    transaction_id TEXT PRIMARY KEY REFERENCES transactions(id),
    obligation_id TEXT NOT NULL REFERENCES forecast_obligations(id),
    amount INTEGER NOT NULL CHECK (amount > 0 AND amount <= 999999999999),
    created_at TEXT NOT NULL
)`,
	`CREATE INDEX IF NOT EXISTS idx_obligation_settlements_obligation ON obligation_settlements(obligation_id)`,
	`CREATE TABLE IF NOT EXISTS forecast_reserves (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
    account_id TEXT NOT NULL REFERENCES accounts(id),
    bucket_id TEXT REFERENCES category_types(id),
    amount INTEGER NOT NULL CHECK (amount > 0 AND amount <= 999999999999),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision BETWEEN 1 AND 9007199254740991),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
)`,
	`CREATE TABLE IF NOT EXISTS bill_earmarks (
    id TEXT PRIMARY KEY,
    reserve_id TEXT NOT NULL REFERENCES forecast_reserves(id),
    obligation_id TEXT NOT NULL REFERENCES forecast_obligations(id),
    amount INTEGER NOT NULL CHECK (amount > 0 AND amount <= 999999999999),
    status TEXT NOT NULL CHECK (status IN ('active', 'released')),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision BETWEEN 1 AND 9007199254740991),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
)`,
	`CREATE INDEX IF NOT EXISTS idx_bill_earmarks_reserve ON bill_earmarks(reserve_id)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS ux_bill_earmarks_active_obligation ON bill_earmarks(obligation_id) WHERE status = 'active'`,
	`CREATE TABLE IF NOT EXISTS reserve_allocations (
    transaction_id TEXT PRIMARY KEY REFERENCES transactions(id),
    reserve_id TEXT NOT NULL REFERENCES forecast_reserves(id),
    earmark_id TEXT REFERENCES bill_earmarks(id),
    amount INTEGER NOT NULL CHECK (amount > 0 AND amount <= 999999999999),
    created_at TEXT NOT NULL
)`,
	`CREATE INDEX IF NOT EXISTS idx_reserve_allocations_reserve ON reserve_allocations(reserve_id)`,
	`CREATE TABLE IF NOT EXISTS forecast_coverage (
    from_date TEXT PRIMARY KEY CHECK (from_date BETWEEN '1970-01-01' AND '2100-12-31'),
    through_date TEXT NOT NULL CHECK (through_date BETWEEN '1970-01-01' AND '2100-12-31'),
    complete INTEGER NOT NULL CHECK (complete IN (0, 1)),
    CHECK (from_date <= through_date)
)`,
	`CREATE TABLE IF NOT EXISTS forecast_exceptional_transactions (
    transaction_id TEXT PRIMARY KEY REFERENCES transactions(id)
)`,
	`CREATE TRIGGER IF NOT EXISTS trg_forecast_income_receipt_update AFTER UPDATE OF deleted_at, kind, account_id ON transactions
BEGIN UPDATE income_occurrences SET status = 'expected', received_transaction_id = NULL
WHERE received_transaction_id = NEW.id AND (NEW.deleted_at IS NOT NULL OR NEW.kind <> 'income'
OR NEW.account_id <> (SELECT account_id FROM income_sources WHERE id = income_occurrences.source_id)); END`,
	`CREATE TRIGGER IF NOT EXISTS trg_forecast_income_receipt_delete BEFORE DELETE ON transactions
BEGIN UPDATE income_occurrences SET status = 'expected', received_transaction_id = NULL WHERE received_transaction_id = OLD.id; END`,
	`CREATE TRIGGER IF NOT EXISTS trg_forecast_links_retarget AFTER UPDATE OF kind, account_id, transfer_account_id ON transactions
BEGIN
DELETE FROM obligation_settlements WHERE transaction_id = NEW.id AND NOT EXISTS (
SELECT 1 FROM forecast_obligations o WHERE o.id = obligation_settlements.obligation_id AND o.account_id = NEW.account_id
AND ((o.kind = 'expense' AND NEW.kind = 'expense' AND NEW.transfer_account_id IS NULL)
OR (o.kind = 'transfer' AND NEW.kind = 'transfer' AND NEW.transfer_account_id = o.transfer_account_id)));
DELETE FROM reserve_allocations WHERE transaction_id = NEW.id AND NOT EXISTS (
SELECT 1 FROM forecast_reserves v WHERE v.id = reserve_allocations.reserve_id AND v.account_id = NEW.account_id
AND NEW.kind IN ('expense', 'transfer'));
DELETE FROM forecast_exceptional_transactions WHERE transaction_id = NEW.id AND NEW.kind <> 'expense';
END`,
	`CREATE TRIGGER IF NOT EXISTS trg_forecast_links_amount AFTER UPDATE OF amount ON transactions
BEGIN
UPDATE obligation_settlements SET amount = NEW.amount WHERE transaction_id = NEW.id AND amount > NEW.amount;
UPDATE reserve_allocations SET amount = NEW.amount WHERE transaction_id = NEW.id AND amount > NEW.amount;
END`,
	`CREATE TRIGGER IF NOT EXISTS trg_forecast_links_delete BEFORE DELETE ON transactions
BEGIN
DELETE FROM obligation_settlements WHERE transaction_id = OLD.id;
DELETE FROM reserve_allocations WHERE transaction_id = OLD.id;
DELETE FROM forecast_exceptional_transactions WHERE transaction_id = OLD.id;
DELETE FROM schedule_occurrence_links WHERE transaction_id = OLD.id;
END`,
	`CREATE TRIGGER IF NOT EXISTS trg_forecast_enrolled_schedule_confirmation AFTER UPDATE OF posts_transaction ON schedules
WHEN NEW.posts_transaction <> 0 AND EXISTS (SELECT 1 FROM income_sources WHERE schedule_id = NEW.id)
BEGIN UPDATE schedules SET posts_transaction = 0 WHERE id = NEW.id; END`,
];

export const FORECAST_RECEIPTS_TABLE = `CREATE TABLE IF NOT EXISTS forecast_mutation_receipts (
    operation_id TEXT PRIMARY KEY,
    request_hash TEXT NOT NULL,
    result TEXT NOT NULL
)`;

const BUMP_FORECAST = 'BEGIN UPDATE forecast_settings SET content_revision = content_revision + 1 WHERE id = 1; END';
const BUMP_BACKUP = 'BEGIN UPDATE automatic_backup_state SET content_revision = content_revision + 1 WHERE id = 1; END';

async function columns(db: DatabaseService, table: string): Promise<string[]> {
	const rows = await db.query<{ name: string }>(`PRAGMA table_info(${table})`);
	return rows.map((row) => row.name);
}

export const migration009: Migration = {
	version: 9,
	name: 'spending_forecast',
	async up(db) {
		for (const statement of FORECAST_SCHEMA) await db.execute(statement);
		// Browser-only retry journal; native uses its shared operation_receipts.
		await db.execute(FORECAST_RECEIPTS_TABLE);
		await db.execute(
			`CREATE TRIGGER IF NOT EXISTS trg_forecast_revision_forecast_settings_update AFTER UPDATE OF buffer, accounts_configured ON forecast_settings ${BUMP_FORECAST}`
		);
		for (const table of FORECAST_TABLES) {
			if (table === 'forecast_settings') continue;
			for (const operation of ['insert', 'update', 'delete']) {
				await db.execute(
					`CREATE TRIGGER IF NOT EXISTS trg_forecast_revision_${table}_${operation} AFTER ${operation} ON ${table} ${BUMP_FORECAST}`
				);
			}
		}
		for (const table of FORECAST_TABLES) {
			const changed = (await columns(db, table))
				.filter((column) => column !== 'created_at' && column !== 'updated_at')
				.map((column) => `OLD.${column} IS NOT NEW.${column}`)
				.join(' OR ');
			for (const operation of ['insert', 'update', 'delete']) {
				const condition = operation === 'update' ? `WHEN ${changed || '0'}` : '';
				await db.execute(
					`CREATE TRIGGER IF NOT EXISTS trg_content_${table}_${operation} AFTER ${operation} ON ${table} ${condition} ${BUMP_BACKUP}`
				);
			}
		}
	}
};
