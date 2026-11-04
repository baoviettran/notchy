import type { Migration } from './runner';

// Browser schema 8 mirrors native schema 9; claims remain runtime-only.
export const migration008: Migration = {
	version: 8,
	name: 'transaction_drafts',
	async up(db) {
		await db.execute(`CREATE TABLE IF NOT EXISTS transaction_drafts (
    id TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
    status TEXT NOT NULL CHECK (status IN ('active', 'submitted', 'discarded')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    submitted_transaction_id TEXT,
    submit_operation_id TEXT,
    submit_result TEXT,
    base_transaction TEXT
)`);
		// Browser-only retry journal; native uses its shared operation_receipts.
		await db.execute(`CREATE TABLE IF NOT EXISTS draft_mutation_receipts (
    operation_id TEXT PRIMARY KEY,
    command TEXT NOT NULL CHECK (command IN ('upsert', 'discard', 'submit')),
    request_hash TEXT NOT NULL,
    result TEXT NOT NULL
)`);
		await db.execute(`CREATE TABLE IF NOT EXISTS transaction_edit_versions (
    transaction_id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991)
)`);
		await db.execute(`INSERT OR IGNORE INTO transaction_edit_versions (transaction_id,revision) SELECT id,1 FROM transactions`);
		await db.execute(`CREATE TRIGGER IF NOT EXISTS trg_transaction_edit_versions_insert AFTER insert ON transactions
BEGIN INSERT INTO transaction_edit_versions (transaction_id,revision) VALUES (NEW.id,1)
ON CONFLICT(transaction_id) DO UPDATE SET revision=revision+1; END`);
		await db.execute(`CREATE TRIGGER IF NOT EXISTS trg_transaction_edit_versions_update AFTER update ON transactions
BEGIN INSERT INTO transaction_edit_versions (transaction_id,revision) VALUES (NEW.id,1)
ON CONFLICT(transaction_id) DO UPDATE SET revision=revision+1; END`);
		await db.execute(`CREATE TRIGGER IF NOT EXISTS trg_transaction_edit_versions_delete AFTER delete ON transactions
BEGIN INSERT INTO transaction_edit_versions (transaction_id,revision) VALUES (OLD.id,1)
ON CONFLICT(transaction_id) DO UPDATE SET revision=revision+1; END`);
		await db.execute(`CREATE TRIGGER IF NOT EXISTS trg_content_transaction_drafts_insert AFTER insert ON transaction_drafts
BEGIN UPDATE automatic_backup_state SET content_revision=content_revision+1 WHERE id=1; END`);
		await db.execute(`CREATE TRIGGER IF NOT EXISTS trg_content_transaction_drafts_update AFTER update ON transaction_drafts WHEN OLD.payload IS NOT NEW.payload OR OLD.status IS NOT NEW.status OR OLD.submitted_transaction_id IS NOT NEW.submitted_transaction_id OR OLD.submit_operation_id IS NOT NEW.submit_operation_id OR OLD.submit_result IS NOT NEW.submit_result OR OLD.base_transaction IS NOT NEW.base_transaction
BEGIN UPDATE automatic_backup_state SET content_revision=content_revision+1 WHERE id=1; END`);
		await db.execute(`CREATE TRIGGER IF NOT EXISTS trg_content_transaction_drafts_delete AFTER delete ON transaction_drafts
BEGIN UPDATE automatic_backup_state SET content_revision=content_revision+1 WHERE id=1; END`);
	}
};
