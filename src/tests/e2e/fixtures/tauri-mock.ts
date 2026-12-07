import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';
import type { Page } from '@playwright/test';
import { test as base } from '@playwright/test';
import { FORECAST_RECEIPTS_TABLE, FORECAST_SCHEMA, FORECAST_TABLES } from '../../../lib/db/browser/migrations/009_spending_forecast';

export interface TauriMockOptions {
	/** Rows written into the live DB's app_meta immediately after load (before runAutoBackup reads them). */
	seedMeta?: Record<string, string>;
	/** If true, the live DB flushes to IndexedDB and rehydrates on load (reload-survival). */
	persist?: boolean;
	/** Seed the live DB before startup: 4 = the committed v004 fixture; any other value = a minimal app_meta claiming that schema_version. */
	initialSchemaVersion?: number;
	/** When set, the mock's VACUUM INTO interception throws → startup surfaces upgrade_backup_failed. */
	failUpgradeBackup?: boolean;
	/** When set, the migration runner's schema-version bump to this version throws → startup surfaces migration_failed. */
	failMigrationVersion?: number;
}

/**
 * Resolve the sql.js glue + wasm from disk at Playwright-test time (Node,
 * where the filesystem works), so the in-page init script only has to decode
 * base64 blobs. This avoids the Vite `?url` asset import (which Playwright's
 * raw test runner cannot resolve) and works against both `pnpm dev` and the
 * `pnpm preview` build target.
 *
 * The glue (`sql-wasm-browser.js`) isn't served by the SvelteKit build, so we
 * inject it as a blob script; the wasm bytes go in alongside it.
 */
const __filename = fileURLToPath(import.meta.url);
function readSqlJsAsset(name: string): string {
	// Try relative to this fixture first, then fall back to the workspace root.
	const candidates = [
		resolvePath(dirname(__filename), '../../../../../node_modules/sql.js/dist/' + name),
		resolvePath(process.cwd(), 'node_modules/sql.js/dist/' + name)
	];
	for (const p of candidates) {
		try {
			return readFileSync(p, name.endsWith('.js') ? 'utf8' : 'base64');
		} catch {}
	}
	throw new Error('tauri-mock: could not read sql.js asset ' + name + ' from node_modules');
}
const GLUE_SRC = readSqlJsAsset('sql-wasm-browser.js');
const WASM_B64 = readSqlJsAsset('sql-wasm.wasm');

// The committed released schema-4 fixture, base64 for in-page embedding. Only
// read on demand (initialSchemaVersion === 4) so the common case never touches
// disk for it.
let FIXTURE_V004_B64: string | null = null;
function readV004Fixture(): string {
	if (FIXTURE_V004_B64) return FIXTURE_V004_B64;
	const candidates = [
		resolvePath(dirname(__filename), '../../../../src/tests/fixtures/migrations/v004.sqlite'),
		resolvePath(process.cwd(), 'src/tests/fixtures/migrations/v004.sqlite')
	];
	for (const p of candidates) {
		try {
			FIXTURE_V004_B64 = readFileSync(p, 'base64');
			return FIXTURE_V004_B64;
		} catch {}
	}
	throw new Error('tauri-mock: could not read v004.sqlite fixture from src/tests/fixtures/migrations');
}

/**
 * Inject a __TAURI_INTERNALS__ mock into the page BEFORE the app loads.
 * Routes plugin:sql|* to real sql.js instances and plugin:fs|* / plugin:path|*
 * to an in-memory virtual filesystem. The real plugin code runs unchanged;
 * only the IPC transport is faked.
 *
 * Ordering guarantee: __TAURI_INTERNALS__.invoke is installed SYNCHRONOUSLY
 * (before any app script runs — addInitScript runs first). The function body
 * awaits an internal sqlReady promise, so the app's startup invoke() calls
 * queue safely and never hit undefined. sql.js itself loads by indirect-eval'ing
 * the browser glue (read from disk, base64-encoded into the init script) and
 * pointing locateFile at a blob URL of the wasm bytes — no CDN, no Vite module
 * graph, no served asset dependency in the page.
 */
export async function injectTauriMock(page: Page, opts: TauriMockOptions = {}): Promise<void> {
	// Stash options on a global the in-page script reads.
	await page.addInitScript((o) => {
		(window as unknown as { __NOTCHY_TAURI_MOCK_OPTIONS__?: TauriMockOptions }).__NOTCHY_TAURI_MOCK_OPTIONS__ = o;
	}, opts);

	const glueB64 = Buffer.from(GLUE_SRC, 'utf8').toString('base64');
	// The v004 fixture bytes stay OUT of the options JSON: the init script is
	// in-page and cannot read disk, so the bytes are base64-embedded into the
	// template (read from disk here in Node, like the sql.js glue). Only embedded
	// when a released schema-4 live DB is requested.
	const fixtureV004B64 = opts.initialSchemaVersion === 4 ? readV004Fixture() : null;

	await page.addInitScript(`
const opts = window.__NOTCHY_TAURI_MOCK_OPTIONS__ || {};
const APP_DATA_DIR = '/notchy/appdata';
const LATEST = 9;
const FORECAST_SCHEMA = ${JSON.stringify(FORECAST_SCHEMA)};
const FORECAST_RECEIPTS_TABLE = ${JSON.stringify(FORECAST_RECEIPTS_TABLE)};
const FORECAST_TABLES = ${JSON.stringify(FORECAST_TABLES)};
const LIVE_PATH = 'sqlite:notchy.db';
const LIVE_DB_PATH = '/notchy/appdata/notchy.db';
let activeDbPath = LIVE_DB_PATH;
let automaticCheckInvocations = 0;
const profilePath = (id) => APP_DATA_DIR + '/profiles/' + id + '/notchy.db';
// Native boot loads LIVE_DB_PATH; the legacy plugin:sql connection string
// resolves to the same file via fsKeyFor. "Live" means either key.
function isLivePath(p) {
	return p === LIVE_PATH || p === LIVE_DB_PATH || p === activeDbPath;
}
// Calendar dates come from the local clock, matching the app's todayIso().
function localToday() {
	const n = new Date();
	return n.getFullYear() + '-' + String(n.getMonth() + 1).padStart(2, '0') + '-' + String(n.getDate()).padStart(2, '0');
}
const GLUE_B64 = ${JSON.stringify(glueB64)};
const WASM_B64 = ${JSON.stringify(WASM_B64)};
const FIXTURE_V004_B64 = ${fixtureV004B64 === null ? 'null' : JSON.stringify(fixtureV004B64)};
if (opts.initialSchemaVersion === 4 && !FIXTURE_V004_B64) {
	throw new Error('tauri-mock: v004 fixture bytes not embedded');
}

// --- sql.js bootstrap -----------------------------------------------------
// addInitScript runs before the page is parsed — document.documentElement is
// null, so we can't append a script element. Instead, eval the glue source
// directly in the global scope (indirect eval). The glue declares var initSqlJs,
// which indirect-eval promotes to a real window.initSqlJs global. Its UMD
// footer falls through harmlessly in a plain browser (no module/exports/define).
const glueText = atob(GLUE_B64);
(0, eval)(glueText);

const sqlReady = (async () => {
	// The eval runs synchronously, so initSqlJs is defined immediately — but
	// guard with a short poll in case a future glue variant defers it.
	let init = window.initSqlJs;
	const deadline = Date.now() + 15000;
	while (!(init = window.initSqlJs)) {
		if (Date.now() > deadline) throw new Error('tauri-mock: initSqlJs never loaded');
		await new Promise((r) => setTimeout(r, 10));
	}
	// Decode the wasm bytes from base64 (read from disk at test time) and make
	// a blob URL — mirroring how the app's locateFile resolves through Vite,
	// but without depending on the preview server to serve the hashed asset.
	const wasmBytes = Uint8Array.from(atob(WASM_B64), (c) => c.charCodeAt(0));
	const wasmBlob = URL.createObjectURL(new Blob([wasmBytes], { type: 'application/wasm' }));
	return await init({ locateFile: () => wasmBlob });
})();

// --- virtual filesystem + DB registry -------------------------------------
const fs = new Map(); // path -> Uint8Array
const dbs = new Map(); // path -> sql.js Database
const idbKey = (path) => 'notchy-mock-db:' + path;

// Single shared IndexedDB connection. Opening the same DB repeatedly (once per
// idbGet/idbSet) races the initial version-change upgrade and deadlocks under
// rapid concurrent calls (migrations fire many executes). One connection,
// opened once, awaited by every operation.
let idbReady = null;
function getIdb() {
	if (idbReady) return idbReady;
	idbReady = new Promise((resolve, reject) => {
		const req = indexedDB.open('notchy-mock', 1);
		req.onupgradeneeded = () => {
			if (!req.result.objectStoreNames.contains('kv')) req.result.createObjectStore('kv');
		};
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
		req.onblocked = () => reject(new Error('tauri-mock: idb open blocked'));
	});
	return idbReady;
}
async function idbGet(key) {
	const db = await getIdb();
	return new Promise((resolve) => {
		const tx = db.transaction('kv', 'readonly').objectStore('kv').get(key);
		tx.onsuccess = () => resolve(tx.result || null);
		tx.onerror = () => resolve(null);
	});
}
async function idbSet(key, val) {
	const db = await getIdb();
	return new Promise((resolve) => {
		const tx = db.transaction('kv', 'readwrite').objectStore('kv').put(val, key);
		tx.onsuccess = () => resolve();
		tx.onerror = () => resolve();
	});
}

// Injected failure controls (recovery journeys). Armed from the mock options; a
// persisted 'faults-cleared' marker (written by __notchyMock.clearFaults())
// disarms them so a restore can migrate forward after a reload re-runs this
// init script with the original options.
const faults = {
	failUpgradeBackup: !!opts.failUpgradeBackup,
	failMigrationVersion: opts.failMigrationVersion != null ? opts.failMigrationVersion : null
};
let lastOpenedPath = null;
const faultInit = (async () => {
	const cleared = await idbGet('notchy-mock:faults-cleared');
	if (cleared) {
		faults.failUpgradeBackup = false;
		faults.failMigrationVersion = null;
	}
})();

// Flush the live DB to IndexedDB on demand (persist mode). Called by the test
// via __notchyMock.flushLiveDb / flushDb() before a reload. Must NOT run inside
// an open SAVEPOINT — db.export() while a transaction is active corrupts sql.js's
// savepoint stack — so it is never invoked from the execute handler.
let flushInFlight = null;
function flushLiveDb() {
	if (flushInFlight) return flushInFlight;
	flushInFlight = (async () => {
		const db = dbs.get(activeDbPath) || dbs.get(LIVE_PATH);
		if (db) {
			const bytes = db.export();
			try { await idbSet(idbKey(activeDbPath), bytes); } catch {}
			try { await idbSet(idbKey(LIVE_PATH), bytes); } catch {}
		}
		flushInFlight = null;
	})();
	return flushInFlight;
}

// Normalize a connection string before keying the DB registry / FS. The Tauri
// SQL plugin passes '?readonly' (and other query params) through verbatim, so
// 'sqlite:foo?readonly' and 'sqlite:foo' would otherwise be distinct registry
// entries pointing at the same file. restoreCompatibleDatabase relies on this:
// it opens the candidate as 'sqlite:<path>?readonly', validates, then the live
// DB uses 'sqlite:notchy.db' (no suffix). Stripping the query string makes both refer
// to the same sql.js instance / FS bytes.
function normalizePath(p) {
	return String(p).split('?')[0];
}

// A 'sqlite:' connection string maps to a virtual-FS path without the prefix.
// The live DB ('sqlite:notchy.db') resolves to '<appDataDir>/notchy.db' on disk;
// createBackup/restoreCompatibleDatabase write backup files to bare FS paths.
// This returns the FS key a given connection string would read from, or null
// if it's not a file-backed path.
function fsKeyFor(connStr) {
	const p = normalizePath(connStr);
	if (p.startsWith('sqlite:')) {
		const rest = p.slice('sqlite:'.length);
		// The live DB connection string is bare ('sqlite:notchy.db'); resolve it
		// to its on-disk app-data path so restore-copied bytes are found.
		if (rest === 'notchy.db') return APP_DATA_DIR + '/notchy.db';
		return rest;
	}
	return p;
}

async function loadDb(path, SQL_JS) {
	path = normalizePath(path);
	if (dbs.has(path)) return dbs.get(path);
	// Rehydrate from IndexedDB if persist is on; else from the virtual FS
	// (restore path copied bytes there); else fresh.
	let bytes = null;
	if (opts.persist) bytes = await idbGet(idbKey(path));
	if (!bytes) {
		// Try the connection string directly, then its file-backed FS key
		// (strips 'sqlite:' prefix and resolves 'notchy.db' to the app-data dir).
		if (fs.has(path)) bytes = fs.get(path);
		else {
			const k = fsKeyFor(path);
			if (k && fs.has(k)) bytes = fs.get(k);
		}
	}
	// Seed the live DB as a released schema snapshot (recovery journeys). Only
	// applies on first load (no rehydrated bytes, not already open). Version 4
	// embeds the committed v004 fixture so the pre-upgrade backup is a genuine
	// released schema-4 database and migration 005 runs cleanly after restore.
	if (isLivePath(path) && !bytes && opts.initialSchemaVersion === 4 && FIXTURE_V004_B64) {
		bytes = Uint8Array.from(atob(FIXTURE_V004_B64), (c) => c.charCodeAt(0));
	}
	const db = bytes ? new SQL_JS.Database(bytes) : new SQL_JS.Database();
	dbs.set(path, db);

	// Newer-schema claim: a minimal app_meta claiming opts.initialSchemaVersion
	// is enough for inspectSchema to return 'newer' (tables non-empty).
	if (isLivePath(path) && !bytes && opts.initialSchemaVersion != null && opts.initialSchemaVersion !== 4) {
		db.run('CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
		db.run("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('schema_version', ?)", [
			String(opts.initialSchemaVersion)
		]);
	}

	// Pre-init seed hook: write seedMeta into the live DB before runAutoBackup.
	// Ensure app_meta exists first (fresh DB has no tables yet).
	if (isLivePath(path) && opts.seedMeta) {
		db.run("CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
		for (const [k, v] of Object.entries(opts.seedMeta)) {
			try {
				db.run("INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)", [k, v]);
			} catch {}
		}
	}
	return db;
}

function select(db, query, values) {
	const stmt = db.prepare(query);
	try {
		stmt.bind(values || []);
		const rows = [];
		while (stmt.step()) rows.push(stmt.getAsObject());
		return rows;
	} finally {
		stmt.free();
	}
}

// --- durable draft helpers: translation of src-tauri/src/database/domains/drafts.rs ---
function draftRow(db, id) {
	return select(db, 'SELECT * FROM transaction_drafts WHERE id = ?', [id])[0] || null;
}
function draftRecord(row) {
	return {
		id: row.id, revision: row.revision, status: row.status,
		createdAt: row.created_at, updatedAt: row.updated_at,
		submittedTransactionId: row.submitted_transaction_id || null,
		decoding: 'supported', payloadVersion: 1, payload: JSON.parse(row.payload)
	};
}
function draftFailure(code) {
	throw Object.assign(new Error(code), { code });
}

// --- report helpers: faithful ports of src-tauri/src/database/domains/reports.rs ---
function repMonthStart(m) {
	return m + '-01';
}
function repNextMonthStart(m) {
	const parts = m.split('-').map(Number);
	return parts[1] === 12 ? (parts[0] + 1) + '-01-01' : parts[0] + '-' + String(parts[1] + 1).padStart(2, '0') + '-01';
}
function repMonthEnd(m) {
	const parts = m.split('-').map(Number);
	const leap = parts[0] % 4 === 0 && (parts[0] % 100 !== 0 || parts[0] % 400 === 0);
	const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][parts[1] - 1];
	return parts[0] + '-' + String(parts[1]).padStart(2, '0') + '-' + String(days).padStart(2, '0');
}
function repKindFilter(inc) {
	return inc
		? "t.kind IN ('expense', 'income', 'refund', 'adjustment')"
		: "t.kind IN ('expense', 'income', 'refund')";
}
function repAggregate(rows, inc) {
	let income = 0, expense = 0;
	for (const r of rows) {
		if (r.kind === 'income') income += r.total || 0;
		else if (r.kind === 'expense') expense += r.total || 0;
		else if (r.kind === 'refund') expense -= r.total || 0;
		else if (r.kind === 'adjustment' && inc) income += r.total || 0;
	}
	return [income, expense];
}
function repKindTotals(db, kf, params) {
	return select(
		db,
		'SELECT t.kind, SUM(t.amount) AS total FROM transactions t WHERE ' + kf +
			' AND t.date >= ? AND t.date < ? AND t.deleted_at IS NULL GROUP BY t.kind',
		params
	);
}

// --- budget helpers: faithful ports of src/lib/db/browser/repos/budgets.ts ---
// The pool numbers must be COMPUTED, not stubbed: hard-coding the pre-pool shape
// (rolled_over: 0, available: allocated - spent) turns this the only
// Tauri-realistic fixture into a silent trap for any future pool E2E. These
// mirror the browser adapter clause by clause (same predicate, ORDER BY, arithmetic).
function budNextMonth(m) {
	const parts = m.split('-').map(Number);
	return parts[1] === 12 ? (parts[0] + 1) + '-01' : parts[0] + '-' + String(parts[1] + 1).padStart(2, '0');
}
function budPrevMonth(m) {
	const parts = m.split('-').map(Number);
	return parts[1] === 1 ? (parts[0] - 1) + '-12' : parts[0] + '-' + String(parts[1] - 1).padStart(2, '0');
}
// getSpentForBucket: expenses positive, refunds negative (transfers/net excluded).
function budSpentForBucket(db, typeId, month) {
	const r = select(db, "SELECT COALESCE(SUM(CASE WHEN t.kind = 'expense' THEN t.amount WHEN t.kind = 'refund' THEN -t.amount ELSE 0 END), 0) AS spent FROM transactions t JOIN category_tags ct ON t.tag_id = ct.id WHERE ct.type_id = ? AND t.date >= ? AND t.date < ? AND t.kind IN ('expense', 'refund') AND t.deleted_at IS NULL", [typeId, month + '-01', budNextMonth(month) + '-01']);
	return r[0] ? (r[0].spent || 0) : 0;
}
// getRolledOver: ON = full carry; OFF = running floor per prior budgeted month.
function budRolledOver(db, typeId, month) {
	const flag = select(db, 'SELECT rollover_enabled FROM category_types WHERE id = ?', [typeId]);
	const enabled = (flag[0] ? flag[0].rollover_enabled : 1) === 1;
	const months = select(db, 'SELECT month, allocated FROM budgets WHERE type_id = ? AND month < ? AND deleted_at IS NULL ORDER BY month', [typeId, month]);
	let rolled = 0;
	for (const m of months) {
		rolled += m.allocated - budSpentForBucket(db, typeId, m.month);
		if (!enabled) rolled = Math.max(0, rolled);
	}
	return rolled;
}
// lastMonthOverspent: Σ min(0, allocated + carry - spent) over rollover-OFF buckets.
function budLastMonthOverspent(db, month) {
	const prev = budPrevMonth(month);
	const rows = select(db, 'SELECT b.type_id AS type_id, b.allocated AS allocated FROM budgets b JOIN category_types ct ON ct.id = b.type_id WHERE b.month = ? AND b.deleted_at IS NULL AND ct.rollover_enabled = 0', [prev]);
	let total = 0;
	for (const b of rows) {
		const carry = budRolledOver(db, b.type_id, prev);
		const spent = budSpentForBucket(db, b.type_id, prev);
		total += Math.min(0, b.allocated + carry - spent);
	}
	return total;
}
function budPoolStartMonth(db) {
	const rows = select(db, "SELECT MIN(m) AS m FROM (SELECT MIN(month) AS m FROM budgets WHERE deleted_at IS NULL UNION ALL SELECT MIN(substr(date, 1, 7)) AS m FROM transactions WHERE kind = 'income' AND deleted_at IS NULL)");
	return rows[0] ? rows[0].m : null;
}
// getToBudget: forward fold over every intervening calendar month.
function budToBudget(db, month) {
	const zero = { income: 0, carried_forward: 0, last_month_overspent: 0, assigned: 0, to_budget: 0, overassigned: 0 };
	const start = budPoolStartMonth(db);
	if (start === null || start > month) return zero;
	let carried = 0;
	let result = zero;
	let cur = start;
	for (;;) {
		const ir = select(db, "SELECT COALESCE(SUM(amount), 0) AS total FROM transactions WHERE kind = 'income' AND date >= ? AND date < ? AND deleted_at IS NULL", [cur + '-01', budNextMonth(cur) + '-01']);
		const income = ir[0] ? (ir[0].total || 0) : 0;
		const ar = select(db, 'SELECT COALESCE(SUM(allocated), 0) AS total FROM budgets WHERE month = ? AND deleted_at IS NULL', [cur]);
		const assigned = ar[0] ? (ar[0].total || 0) : 0;
		const lmo = budLastMonthOverspent(db, cur);
		const to_budget = income + carried + lmo - assigned;
		result = { income, carried_forward: carried, last_month_overspent: lmo, assigned, to_budget, overassigned: Math.max(0, -to_budget) };
		carried = to_budget;
		if (cur === month) break;
		cur = budNextMonth(cur);
	}
	return result;
}

// Path helpers
const join = (...parts) => parts.join('/').replace(/\\\\/g, '/').replace(/\\/+/g, '/').replace(/\\/+/g, '/').replace(/\\/+/g, '/');
// Schedule column list shared by every read, mirroring the browser repo's
// SCHEDULE_COLUMNS (src/lib/db/browser/repos/schedules.ts) and the Rust
// SCHEDULE_COLUMNS, so the mock cannot drift from either adapter.
const SCHEDULE_COLUMNS = 'id, name, kind, amount, account_id, transfer_account_id, tag_id, payee, description, frequency, start_date, end_date, posts_transaction, next_due_date, last_posted_date, completed, enabled, errored_at, created_at, updated_at';

// The profile registry is separate from the per-profile SQLite files. A full
// reload reconstructs it before the first startup command, as the Rust host does.
let profileRegistry = { profiles: [], activeId: null, preferences: { locale: 'en', theme: 'light' } };
let activeSession = null;
let profileRecovery = null;
const profileReady = (async () => {
	const saved = await idbGet('notchy-mock:profile-registry');
	if (saved) profileRegistry = saved;
	else if (opts.initialSchemaVersion != null) {
		const legacy = { id: 'legacy-profile', name: 'Personal', createdAt: new Date().toISOString() };
		profileRegistry = { ...profileRegistry, profiles: [legacy], activeId: legacy.id };
	}
	if (profileRegistry.activeId) activeDbPath = profilePath(profileRegistry.activeId);
})();
const saveProfiles = () => idbSet('notchy-mock:profile-registry', profileRegistry);
const profileSnapshot = () => ({
	profiles: profileRegistry.profiles, active: activeSession,
	phase: profileRecovery ? 'recovery' : 'idle', preferences: profileRegistry.preferences, recovery: profileRecovery
});
const eventCallbacks = new Map();
const eventListeners = new Map();
let nextCallback = 1;
let nextListener = 1;
function emitMock(event, payload) {
	for (const listener of eventListeners.values()) {
		if (listener.event === event) queueMicrotask(() => eventCallbacks.get(listener.handler)?.({ event, id: listener.id, payload }));
	}
}
// --- install invoke SYNCHRONOUSLY -----------------------------------------
// The app calls getDb() -> Database.load() -> invoke() on startup. By
// installing invoke here (before any app script), every startup call resolves
// correctly; it just awaits sqlReady internally.
window.__TAURI_INTERNALS__ = {
	invoke: async (cmd, args) => {
		const SQL_JS = await sqlReady;
		await faultInit;
		await profileReady;
		args = args || {};
		// --- event plugin (no-op bus) ---
		// The root layout attaches a 'transaction:saved' listener during boot
		// (attachTransactionSavedListener) BEFORE it runs the due-schedules pass.
		// Without an arm here the listen invoke rejects and aborts the boot IIFE
		// before the pass ever runs, so the mock offers a minimal stub: listen
		// returns an id, and unlisten/emit are no-ops (the mock has no real
		// cross-window bus — the test asserts on the DB, not on delivery).
		if (cmd === 'plugin:event|listen') {
			const id = nextListener++;
			eventListeners.set(id, { id, event: args.event, handler: args.handler });
			return id;
		}
		if (cmd === 'plugin:event|unlisten') { eventListeners.delete(args.eventId); return {}; }
		if (cmd === 'plugin:event|emit' || cmd === 'plugin:event|emit_to') { emitMock(args.event, args.payload); return {}; }
		// Profile commands mirror the registry/session boundary used by the host.
		if (cmd === 'profiles_bootstrap') {
			if (profileRegistry.activeId) {
				activeDbPath = profilePath(profileRegistry.activeId);
				const status = await window.__TAURI_INTERNALS__.invoke('database_initialize');
				if (status.lifecycle !== 'ready') {
					profileRecovery = { profileId: profileRegistry.activeId, code: status.recovery.code, retryable: status.recovery.retryable };
					return profileSnapshot();
				}
				profileRecovery = null;
				activeSession = { profileId: profileRegistry.activeId, generation: crypto.randomUUID() };
			}
			return profileSnapshot();
		}
		if (cmd === 'profiles_load') return profileSnapshot();
		if (cmd === 'profile_window_ready') return null;
		if (cmd === 'profile_prepare_transition') {
			const request = { requestId: crypto.randomUUID(), expectedSession: args.expected || null, requiredLabels: ['main'] };
			emitMock('profile:prepare-transition', request);
			return request;
		}
		if (cmd === 'profile_ack_transition') {
			if (args.resolved) emitMock('profile:transition-ready', { requestId: args.requestId, transitionToken: crypto.randomUUID() });
			else emitMock('profile:transition-canceled', { requestId: args.requestId });
			return {};
		}
		if (cmd === 'profile_cancel_transition') { emitMock('profile:transition-canceled', { requestId: args.requestId }); return {}; }
		if (cmd === 'profile_create') {
			const id = crypto.randomUUID();
			const record = { id, name: args.name, createdAt: new Date().toISOString() };
			const previous = activeDbPath;
			activeDbPath = profilePath(id);
			try {
				const status = await window.__TAURI_INTERNALS__.invoke('database_initialize');
				if (status.lifecycle !== 'ready') throw new Error(status.recovery?.code || 'profile create failed');
				if (opts.persist) await idbSet(idbKey(activeDbPath), dbs.get(activeDbPath).export());
			} finally { activeDbPath = previous; }
			profileRegistry.profiles.push(record);
			await saveProfiles();
			return record;
		}
		if (cmd === 'profile_activate') {
			if (!profileRegistry.profiles.some((p) => p.id === args.id)) throw new Error('profile not found');
			activeDbPath = profilePath(args.id);
			profileRegistry.activeId = args.id;
			activeSession = { profileId: args.id, generation: crypto.randomUUID() };
			await saveProfiles();
			emitMock('profile:session-changed', { session: activeSession });
			return activeSession;
		}
		if (cmd === 'profile_rename') {
			const record = profileRegistry.profiles.find((p) => p.id === args.id);
			if (!record) throw new Error('profile not found');
			record.name = args.name;
			await saveProfiles();
			return record;
		}
		if (cmd === 'profile_backup' || cmd === 'profile_export_backup') {
			const record = profileRegistry.profiles.find((p) => p.id === args.id);
			if (!record) throw new Error('profile not found');
			const path = profilePath(args.id);
			const db = await loadDb(path, SQL_JS);
			const stamp = new Date().toISOString().replace(/[:.]/g, '-');
			const destination = cmd === 'profile_backup'
				? APP_DATA_DIR + '/profiles/' + args.id + '/backups/notchy-backup-' + stamp + '.sqlite'
				: args.targetPath;
			const bytes = db.export();
			fs.set(destination, bytes);
			return cmd === 'profile_backup' ? destination : {};
		}
		if (cmd === 'profile_discover_backups') {
			const root = APP_DATA_DIR + '/profiles/' + args.id + '/backups/';
			return [...fs.keys()].filter((p) => p.startsWith(root)).map((path) => ({
				id: path, path, schema_version: LATEST, source_app_version: '0.2.1',
				created_at: new Date().toISOString(), verified: true
			}));
		}
		if (cmd === 'profile_inspect_restore') {
			const bytes = fs.get(args.sourcePath);
			if (!bytes || bytes.length < 16 || String.fromCharCode(...bytes.slice(0, 16)) !== ('SQLite format 3' + String.fromCharCode(0))) throw new Error('invalid backup');
			let candidate;
			try {
				candidate = new SQL_JS.Database(bytes);
				const rows = select(candidate, "SELECT value FROM app_meta WHERE key = 'schema_version'", []);
				const version = Number(rows[0]?.value);
				if (!Number.isInteger(version) || version < 4 || version > LATEST) throw new Error('incompatible backup');
				const token = crypto.randomUUID();
				const name = args.sourcePath.split('/').pop().replace(/\\.sqlite$/, '') || 'Recovered profile';
				fs.set('preview:' + token, bytes);
				return { token, suggestedName: name, schemaVersion: version };
			} finally { candidate?.close(); }
		}
		if (cmd === 'profile_cancel_restore') { fs.delete('preview:' + args.token); return {}; }
		if (cmd === 'profile_restore') {
			const bytes = fs.get('preview:' + args.token);
			if (!bytes) throw new Error('restore preview expired');
			const id = crypto.randomUUID();
			const record = { id, name: args.name, createdAt: new Date().toISOString() };
			const path = profilePath(id);
			fs.set(path, bytes);
			if (opts.persist) await idbSet(idbKey(path), bytes);
			const previous = activeDbPath;
			activeDbPath = path;
			try {
				const status = await window.__TAURI_INTERNALS__.invoke('database_initialize');
				if (status.lifecycle !== 'ready') throw new Error(status.recovery?.code || 'restore failed');
				if (opts.persist) await idbSet(idbKey(activeDbPath), dbs.get(activeDbPath).export());
			} finally { activeDbPath = previous; }
			profileRegistry.profiles.push(record);
			fs.delete('preview:' + args.token);
			await saveProfiles();
			return record;
		}
		if (cmd === 'profile_reset') {
			if (!profileRegistry.profiles.some((p) => p.id === args.id)) throw new Error('profile not found');
			const path = profilePath(args.id);
			const old = dbs.get(path);
			if (old) fs.set(APP_DATA_DIR + '/profiles/' + args.id + '/backups/resets/reset-' + Date.now() + '.sqlite', old.export());
			dbs.delete(path); fs.delete(path);
			if (opts.persist) await idbSet(idbKey(path), null);
			const previous = activeDbPath;
			activeDbPath = path;
			try {
				await window.__TAURI_INTERNALS__.invoke('database_initialize');
				if (opts.persist) await idbSet(idbKey(activeDbPath), dbs.get(activeDbPath).export());
			} finally { activeDbPath = previous; }
			if (activeSession?.profileId === args.id) {
				activeSession = { profileId: args.id, generation: crypto.randomUUID() };
				emitMock('profile:session-changed', { session: activeSession });
			}
			return {};
		}
		if (cmd === 'profile_delete') {
			const record = profileRegistry.profiles.find((p) => p.id === args.id);
			if (!record) throw new Error('profile not found');
			const path = profilePath(args.id);
			if (args.exportPath) {
				const db = await loadDb(path, SQL_JS);
				fs.set(args.exportPath, db.export());
			}
			profileRegistry.profiles = profileRegistry.profiles.filter((p) => p.id !== args.id);
			if (profileRegistry.activeId === args.id) {
				profileRegistry.activeId = null;
				activeSession = null;
				emitMock('profile:session-changed', { session: null });
			}
			dbs.delete(path); fs.delete(path);
			if (opts.persist) await idbSet(idbKey(path), null);
			await saveProfiles();
			return { cleanupPending: false };
		}
		if (cmd === 'profile_paths') {
			const dataDir = APP_DATA_DIR + '/profiles/' + args.id;
			return { dataDir, databasePath: dataDir + '/notchy.db', routineBackupDir: dataDir + '/backups', upgradeBackupDir: dataDir + '/backups/upgrades', resetBackupDir: dataDir + '/backups/resets' };
		}
		if (cmd === 'app_preferences_set') { profileRegistry.preferences = args.preferences; await saveProfiles(); emitMock('app:preferences-changed', args.preferences); return {}; }
		if (args.session && (!activeSession || args.session.profileId !== activeSession.profileId || args.session.generation !== activeSession.generation)) throw new Error('profile session expired');
		// --- SQL plugin ---
		// Normalize the connection string (strip '?readonly' etc.) so the live
		// DB and a readonly candidate-open of the same file share one registry
		// entry. The plugin stores invoke's return as this.path; we echo the
		// normalized path so subsequent execute/select/close calls key correctly.
		const dbKey = normalizePath(args.db);
		if (cmd === 'plugin:sql|load') {
			await loadDb(dbKey, SQL_JS);
			return dbKey;
		}
		if (cmd === 'plugin:sql|select') {
			const db = await loadDb(dbKey, SQL_JS);
			return select(db, args.query, args.values);
		}
		if (cmd === 'plugin:sql|execute') {
			const db = await loadDb(dbKey, SQL_JS);
			// VACUUM INTO must be intercepted before sql.js sees it — sql.js's
			// in-memory VFS can't open an arbitrary path. createBackup issues this
			// as a top-level execute (no SAVEPOINT), so exporting here is safe.
			// NOTE: this init script is injected via addInitScript as a template
			// literal and eval'd in-page, so regex escapes must be doubled (\\s,
			// not \s) or they cook to a bare letter and the match silently fails.
			// Capture the full escaped single-quoted literal (handle '' as an
			// escaped quote per SQLite string-literal rules), then un-escape to
			// the real path before writing bytes into the virtual FS. Matches
			// real SQLite, which parses '' as a literal quote inside the string.
			const vac = args.query.match(/^\\s*VACUUM\\s+INTO\\s+'((?:[^']|'')*)'/i);
			if (vac) {
				if (faults.failUpgradeBackup) throw new Error('tauri-mock: injected upgrade-backup failure');
				fs.set(vac[1].replace(/''/g, "'"), db.export());
				return [0, 0];
			}
			// Injected migration failure: throw on the migration runner's
			// schema-version bump to the configured version. The runner wraps each
			// migration + bump in one SAVEPOINT, so the throw rolls the migration
			// back and surfaces as migration_failed.
			if (
				faults.failMigrationVersion != null &&
				Array.isArray(args.values) &&
				String(args.values[0]) === String(faults.failMigrationVersion)
			) {
				if (/^\\s*INSERT\\s+OR\\s+REPLACE\\s+INTO\\s+app_meta\\s*\\(\\s*key\\s*,\\s*value\\s*\\)\\s*VALUES\\s*\\(\\s*'schema_version'\\s*,\\s*\\?\\s*\\)/i.test(args.query)) {
					throw new Error('tauri-mock: injected migration failure');
				}
			}
			db.run(args.query, args.values || []);
			const rowsAffected = db.getRowsModified();
			// Persist mode does NOT auto-flush here: db.export() is O(DB size)
			// and running it mid-transaction (SAVEPOINT open) breaks sql.js's
			// savepoint stack. The test calls flushDb() at the points it needs
			// reload-survival; the next load rehydrates from IDB.
			return [rowsAffected, 0];
		}
		if (cmd === 'plugin:sql|close') {
			// Model the real Tauri SQL plugin: when close is invoked with no
			// db arg (TauriDatabase.close() passes nothing — the live pool is
			// referenced by handle, not by the connection string), the real
			// plugin closes ALL registered pools. So: a string db closes just
			// that one; undefined/null/absent closes every entry in the registry.
			// Guard double-close: sql.js throws if close() is called on an
			// already-closed Database instance.
			//
			// Before dropping a registry entry, persist its bytes back to the
			// virtual FS under the connection's file-backed key. The real
			// plugin's pool reopens the on-disk file on the next load, so a
			// close-then-reopen must see the same data — without this, closing
			// the live pool mid-restore (validation failure path) would
			// leave the next getDb() to rehydrate from an empty FS and silently
			// wipe the live DB. Skipping the persist for read-only candidate
			// connections (no file-backed key / not the live path) mirrors that
			// those files are never written through by the plugin.
			const closeOne = (k) => {
				const db = dbs.get(k);
				if (!db) return;
				const fsk = fsKeyFor(k);
				if (fsk) {
					try { fs.set(fsk, db.export()); } catch {}
				}
				try { db.close(); } catch {}
				dbs.delete(k);
			};
			if (typeof args.db === 'string') closeOne(dbKey);
			else for (const k of [...dbs.keys()]) closeOne(k);
			return {};
		}
		// --- App plugin ---
		// Main-window startup reads the installed app version for startup
		// metadata (prepareDatabase). Fixed value: E2E exercises behavior, not
		// the exact version string.
		if (cmd === 'plugin:app|version') return '0.1.3';
		// --- Path plugin ---
		if (cmd === 'plugin:path|resolve_directory') return APP_DATA_DIR;
		if (cmd === 'plugin:path|join') return join(...(args.paths || []));
		// --- FS plugin ---
		if (cmd === 'plugin:fs|copy_file') {
			const data = fs.get(args.fromPath);
			fs.set(args.toPath, data);
			// Restoring the live DB: copyFile(<backup>, <appData>/notchy.db) is
			// the restoreCompatibleDatabase success path. A real copy_file writes to disk
			// (persistent), so the reloaded page reopens the replaced file. The
			// virtual FS is per-page-load and does NOT survive reload, so mirror
			// the disk write into IndexedDB under the live connection key — the
			// only store that crosses page.reload(). This mirrors real FS
			// persistence (copy_file to disk is durable regardless of the
			// in-memory DB's persist flag, which only governs auto-flushing).
			if (data && args.toPath === LIVE_DB_PATH) {
				await idbSet(idbKey(LIVE_DB_PATH), data);
			}
			return {};
		}
		if (cmd === 'plugin:fs|mkdir') { return {}; }
		if (cmd === 'plugin:fs|read_dir') {
			const out = [];
			for (const p of fs.keys()) {
				if (p.startsWith(args.path + '/')) {
					out.push({ name: p.slice(args.path.length + 1), isDirectory: false });
				}
			}
			return out;
		}
		if (cmd === 'plugin:fs|remove') { fs.delete(args.path); return {}; }
		if (cmd === 'plugin:fs|stat') {
			const f = fs.get(args.path);
			return f ? { size: f.length, isFile: true, isDirectory: false } : { size: 0 };
		}
		if (cmd === 'plugin:fs|write_text_file') {
			fs.set(args.path, new TextEncoder().encode(args.contents));
			return {};
		}
		// --- Opener plugin ---
		// Mirrors the real opener permission (opener:allow-open-path) without a
		// production hook: record the opened path so the test can assert it.
		if (cmd === 'plugin:opener|open_path') {
			lastOpenedPath = args.path;
			return {};
		}
		// --- Native database commands (Task 14 cutover) ---
		// After the cutover, the app uses NativeDatabaseClient which calls
		// domain commands instead of plugin:sql|*. Translate them to SQL queries.
		if (cmd === 'database_initialize' || cmd === 'database_retry' || cmd === 'database_status') {
			// The mock follows browser schema 8. Native schema 9 additionally
			// includes operation receipts; preserve this adapter boundary.
			const BACKUP_DIR = profileRegistry.activeId ? APP_DATA_DIR + '/profiles/' + profileRegistry.activeId + '/backups' : APP_DATA_DIR + '/backups';
			const UPGRADE_DIR = BACKUP_DIR + '/upgrades';
			const db = await loadDb(activeDbPath, SQL_JS);
			// Ensure app_meta exists so the schema-version query works on fresh DBs
			// (mirrors the migration runner bootstrap in browser/migrations/runner.ts).
			db.run("CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
			const schemaRow = select(db, "SELECT value FROM app_meta WHERE key = 'schema_version'", []);
			const currentVersion = schemaRow.length > 0 ? parseInt(schemaRow[0].value) : 0;
			const stamp = new Date().toISOString().replace(/[:.]/g, '-');
			const upgradePath =
				UPGRADE_DIR +
				'/notchy-pre-upgrade-v' + currentVersion + '-to-v' + LATEST + '-0.2.0-' + stamp + '.sqlite';
			const toSummary = (p) => ({
				id: p,
				path: p,
				schema_version: currentVersion,
				source_app_version: '0.2.0',
				created_at: new Date().toISOString(),
				verified: true
			});
			// Verified backups available for restore, newest first.
			const upgrades = [...fs.keys()].filter((p) => p.startsWith(UPGRADE_DIR)).reverse().map(toSummary);

			if (currentVersion > LATEST) {
				return {
					lifecycle: 'recovery_required',
					stage: null,
					recovery: { code: 'database_schema_newer', retryable: false },
					backups: upgrades
				};
			}

			if (currentVersion < LATEST) {
				// Mirrors Rust: a verified pre-upgrade backup is written BEFORE any
				// migration, so a failed migration still leaves a restorable snapshot.
				if (!faults.failUpgradeBackup) {
					fs.set(upgradePath, db.export());
				}
				if (faults.failUpgradeBackup) {
					return {
						lifecycle: 'recovery_required',
						stage: null,
						recovery: { code: 'upgrade_backup_failed', retryable: false },
						backups: []
					};
				}
				if (faults.failMigrationVersion === 5) {
					return {
						lifecycle: 'recovery_required',
						stage: null,
						recovery: { code: 'migration_failed', retryable: true },
						backups: [toSummary(upgradePath)]
					};
				}
				// Base schema bootstrap (mirrors migrations 001-004). When the mock
				// skips onboarding (seedMeta: first_run_complete), the app's migration
				// runner never fires, so the mock must create these tables itself.
				// All statements use CREATE TABLE IF NOT EXISTS for idempotency.
				db.run("CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, counterparty TEXT, currency TEXT NOT NULL DEFAULT 'VND', archived INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT)");
				db.run("CREATE TABLE IF NOT EXISTS category_types (id TEXT PRIMARY KEY, name TEXT NOT NULL, is_system INTEGER NOT NULL DEFAULT 0, budgetable INTEGER NOT NULL DEFAULT 1, sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT, rollover_enabled INTEGER NOT NULL DEFAULT 1)");
				db.run("CREATE TABLE IF NOT EXISTS category_tags (id TEXT PRIMARY KEY, type_id TEXT NOT NULL, name TEXT NOT NULL, is_system INTEGER NOT NULL DEFAULT 0, sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT)");
				db.run("CREATE TABLE IF NOT EXISTS transactions (id TEXT PRIMARY KEY, kind TEXT NOT NULL, date TEXT NOT NULL, amount INTEGER NOT NULL, account_id TEXT NOT NULL, transfer_account_id TEXT, transfer_pair_id TEXT, refund_of_id TEXT, tag_id TEXT, payee TEXT, description TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT)");
				db.run("CREATE TABLE IF NOT EXISTS budgets (id TEXT PRIMARY KEY, type_id TEXT NOT NULL, month TEXT NOT NULL, allocated INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT)");
				db.run("CREATE TABLE IF NOT EXISTS reconciliations (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, date TEXT NOT NULL, expected_balance INTEGER NOT NULL, actual_balance INTEGER NOT NULL, adjustment_transaction_id TEXT, notes TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT)");
				db.run("CREATE TABLE IF NOT EXISTS change_log (id INTEGER PRIMARY KEY AUTOINCREMENT, table_name TEXT NOT NULL, row_id TEXT NOT NULL, operation TEXT NOT NULL, timestamp TEXT NOT NULL, device_id TEXT NOT NULL, payload TEXT)");
				// Seed migration 003 data (device_id + default buckets + tags).
				db.run("INSERT OR IGNORE INTO app_meta (key, value) VALUES ('device_id', 'e2e-test-device')");
				const seedNow = new Date().toISOString();
				for (const b of [
					['bucket_essentials', 'Essentials', 1, 0, 0],
					['bucket_learning', 'Learning & Entertainment', 1, 1, 0],
					['bucket_saving', 'Saving & Investment', 1, 2, 0],
					['bucket_adjustments', 'Adjustments', 0, 3, 1]
				]) {
					db.run('INSERT OR IGNORE INTO category_types (id, name, budgetable, sort_order, is_system, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
						[b[0], b[1], b[2], b[3], b[4], seedNow, seedNow]);
				}
				for (const t of [
					['tag_initial_balance', 'bucket_adjustments', 'Initial Balance'],
					['tag_loss', 'bucket_adjustments', 'Loss'],
					['tag_gift', 'bucket_adjustments', 'Gift'],
					['tag_reconciliation', 'bucket_adjustments', 'Reconciliation']
				]) {
					db.run('INSERT OR IGNORE INTO category_tags (id, type_id, name, is_system, sort_order, created_at, updated_at) VALUES (?, ?, ?, 1, 0, ?, ?)',
						[t[0], t[1], t[2], seedNow, seedNow]);
				}
				// Migration 005 (mirrors src/lib/db/migrations/005-*.ts: goals table).
				db.run('CREATE TABLE IF NOT EXISTS goals (id TEXT PRIMARY KEY, name TEXT NOT NULL, goal_type TEXT NOT NULL, target_amount INTEGER NOT NULL, target_date TEXT NOT NULL, linked_account_id TEXT, starting_amount INTEGER DEFAULT 0, current_amount INTEGER DEFAULT 0, show_on_dashboard INTEGER DEFAULT 1, status TEXT DEFAULT active, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT)');
				// Migration 006 (mirrors src/lib/db/migrations/006-*.ts: schedules table).
				db.run("CREATE TABLE IF NOT EXISTS schedules (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, amount INTEGER NOT NULL, account_id TEXT NOT NULL, transfer_account_id TEXT, tag_id TEXT, payee TEXT, description TEXT, frequency TEXT NOT NULL, start_date TEXT NOT NULL, end_date TEXT, posts_transaction INTEGER NOT NULL DEFAULT 1, next_due_date TEXT, last_posted_date TEXT, completed INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1, errored_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT)");
				db.run("CREATE TABLE IF NOT EXISTS automatic_backup_state ( id INTEGER PRIMARY KEY CHECK (id = 1), enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)), content_revision INTEGER NOT NULL DEFAULT 0 CHECK (content_revision BETWEEN 0 AND 9007199254740991), backed_up_revision INTEGER NOT NULL DEFAULT 0 CHECK (backed_up_revision BETWEEN 0 AND content_revision), last_success_at TEXT, last_success_date TEXT, last_success_offset_minutes INTEGER, warning TEXT, prune_warning TEXT, pending_job_id TEXT, pending_relative_filename TEXT, pending_revision INTEGER CHECK (pending_revision BETWEEN 0 AND 9007199254740991), pending_local_date TEXT, pending_local_week TEXT, pending_offset_minutes INTEGER, pending_started_at TEXT)");
				db.run("CREATE TABLE IF NOT EXISTS automatic_backup_copies ( id TEXT PRIMARY KEY, relative_filename TEXT NOT NULL UNIQUE CHECK (length(relative_filename) > 0 AND instr(relative_filename, '/') = 0 AND instr(relative_filename, char(92)) = 0 AND relative_filename NOT IN ('.', '..')), schema_version INTEGER NOT NULL CHECK (schema_version >= 3), captured_revision INTEGER NOT NULL CHECK (captured_revision BETWEEN 0 AND 9007199254740991), local_date TEXT NOT NULL, local_week TEXT NOT NULL, created_at TEXT NOT NULL, publication_job_id TEXT NOT NULL UNIQUE, offset_minutes INTEGER NOT NULL)");
				db.run("INSERT OR IGNORE INTO automatic_backup_state (id) VALUES (1)");
				for (const table of ['accounts','transactions','category_types','category_tags','budgets','goals','reconciliations','schedules']) {
					const columns = select(db, 'PRAGMA table_info(' + table + ')', []).map(c => c.name).filter(c => !['created_at','updated_at'].includes(c));
					for (const operation of ['insert','update','delete']) {
						const when = operation === 'update' ? ' WHEN ' + columns.map(c => 'OLD.' + c + ' IS NOT NEW.' + c).join(' OR ') : '';
						db.run('CREATE TRIGGER IF NOT EXISTS trg_content_' + table + '_' + operation + ' AFTER ' + operation + ' ON ' + table + when + ' BEGIN UPDATE automatic_backup_state SET content_revision=content_revision+1 WHERE id=1; END');
					}
				}
				// Browser migration 008: publish the version only after its tables,
				// seed revisions, and content/edit-version triggers are installed.
				db.run("CREATE TABLE IF NOT EXISTS transaction_drafts ( id TEXT PRIMARY KEY, payload TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991), status TEXT NOT NULL CHECK (status IN ('active', 'submitted', 'discarded')), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, submitted_transaction_id TEXT, submit_operation_id TEXT, submit_result TEXT, base_transaction TEXT )");
				db.run("CREATE TABLE IF NOT EXISTS draft_mutation_receipts ( operation_id TEXT PRIMARY KEY, command TEXT NOT NULL CHECK (command IN ('upsert', 'discard', 'submit')), request_hash TEXT NOT NULL, result TEXT NOT NULL )");
				db.run("CREATE TABLE IF NOT EXISTS transaction_edit_versions ( transaction_id TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991) )");
				db.run("INSERT OR IGNORE INTO transaction_edit_versions (transaction_id,revision) SELECT id,1 FROM transactions");
				db.run("CREATE TRIGGER IF NOT EXISTS trg_transaction_edit_versions_insert AFTER insert ON transactions BEGIN INSERT INTO transaction_edit_versions (transaction_id,revision) VALUES (NEW.id,1) ON CONFLICT(transaction_id) DO UPDATE SET revision=revision+1; END");
				db.run("CREATE TRIGGER IF NOT EXISTS trg_transaction_edit_versions_update AFTER update ON transactions BEGIN INSERT INTO transaction_edit_versions (transaction_id,revision) VALUES (NEW.id,1) ON CONFLICT(transaction_id) DO UPDATE SET revision=revision+1; END");
				db.run("CREATE TRIGGER IF NOT EXISTS trg_transaction_edit_versions_delete AFTER delete ON transactions BEGIN INSERT INTO transaction_edit_versions (transaction_id,revision) VALUES (OLD.id,1) ON CONFLICT(transaction_id) DO UPDATE SET revision=revision+1; END");
				db.run("CREATE TRIGGER IF NOT EXISTS trg_content_transaction_drafts_insert AFTER insert ON transaction_drafts BEGIN UPDATE automatic_backup_state SET content_revision=content_revision+1 WHERE id=1; END");
				db.run("CREATE TRIGGER IF NOT EXISTS trg_content_transaction_drafts_update AFTER update ON transaction_drafts WHEN OLD.payload IS NOT NEW.payload OR OLD.status IS NOT NEW.status OR OLD.submitted_transaction_id IS NOT NEW.submitted_transaction_id OR OLD.submit_operation_id IS NOT NEW.submit_operation_id OR OLD.submit_result IS NOT NEW.submit_result OR OLD.base_transaction IS NOT NEW.base_transaction BEGIN UPDATE automatic_backup_state SET content_revision=content_revision+1 WHERE id=1; END");
				db.run("CREATE TRIGGER IF NOT EXISTS trg_content_transaction_drafts_delete AFTER delete ON transaction_drafts BEGIN UPDATE automatic_backup_state SET content_revision=content_revision+1 WHERE id=1; END");
				// Browser migration 009 (mirrors 009_spending_forecast.ts).
				for (const statement of FORECAST_SCHEMA) db.run(statement);
				db.run(FORECAST_RECEIPTS_TABLE);
				const bumpForecast = ' BEGIN UPDATE forecast_settings SET content_revision=content_revision+1 WHERE id=1; END';
				db.run('CREATE TRIGGER IF NOT EXISTS trg_forecast_revision_forecast_settings_update AFTER UPDATE OF buffer, accounts_configured ON forecast_settings' + bumpForecast);
				for (const table of FORECAST_TABLES) {
					const columns = select(db, 'PRAGMA table_info(' + table + ')', []).map(c => c.name).filter(c => !['created_at','updated_at'].includes(c));
					for (const operation of ['insert','update','delete']) {
						if (table !== 'forecast_settings') db.run('CREATE TRIGGER IF NOT EXISTS trg_forecast_revision_' + table + '_' + operation + ' AFTER ' + operation + ' ON ' + table + bumpForecast);
						const when = operation === 'update' ? ' WHEN ' + columns.map(c => 'OLD.' + c + ' IS NOT NEW.' + c).join(' OR ') : '';
						db.run('CREATE TRIGGER IF NOT EXISTS trg_content_' + table + '_' + operation + ' AFTER ' + operation + ' ON ' + table + when + ' BEGIN UPDATE automatic_backup_state SET content_revision=content_revision+1 WHERE id=1; END');
					}
				}
				db.run("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('schema_version', '9')");
			}


			return { lifecycle: 'ready', stage: null, recovery: null, backups: upgrades };
		}
		// UI contract model only. Real publication/retention is tested in Rust and
		// the installed-app harness; these bytes live only in the virtual FS.
		if (cmd.startsWith('backup_automatic_')) {
			if (!activeSession || args.session?.profileId !== activeSession.profileId || args.session?.generation !== activeSession.generation) throw new Error('profile_session_expired');
			if (cmd === 'backup_automatic_check') automaticCheckInvocations++;
			const db = await loadDb(activeDbPath, SQL_JS);
			if (cmd === 'backup_automatic_set_enabled') {
				if (!args.operationId) throw new Error('operation id required');
				db.run('UPDATE automatic_backup_state SET enabled=? WHERE id=1', [args.enabled ? 1 : 0]);
				await flushLiveDb();
				return;
			}
			let state = select(db, 'SELECT * FROM automatic_backup_state WHERE id=1', [])[0];
			const now = new Date();
			const localDate = new Date(now.getTime() - now.getTimezoneOffset()*60000).toISOString().slice(0,10);
			if (cmd === 'backup_automatic_check' && state.enabled && state.content_revision > state.backed_up_revision && (!state.last_success_date || localDate > state.last_success_date)) {
				const id = crypto.randomUUID();
				const filename = 'memory-automatic-' + id + '.sqlite';
				const root = APP_DATA_DIR + '/profiles/' + activeSession.profileId + '/backups/';
				fs.set(root + filename, db.export());
				db.run('INSERT INTO automatic_backup_copies (id,relative_filename,schema_version,captured_revision,local_date,local_week,created_at,publication_job_id,offset_minutes) VALUES (?,?,?,?,?,?, ?,?,?)', [id,filename,LATEST,state.content_revision,localDate,'model-week',now.toISOString(),id,-now.getTimezoneOffset()]);
				db.run('UPDATE automatic_backup_state SET backed_up_revision=content_revision,last_success_at=?,last_success_date=?,warning=NULL WHERE id=1', [now.toISOString(),localDate]);
				await flushLiveDb();
				state = select(db, 'SELECT * FROM automatic_backup_state WHERE id=1', [])[0];
			}
			const next = state.last_success_date && new Date(state.last_success_date + 'T00:00:00Z');
			if (next) next.setUTCDate(next.getUTCDate()+1);
			return {enabled:!!state.enabled,contentRevision:state.content_revision,backedUpRevision:state.backed_up_revision,lastSuccessAt:state.last_success_at,lastSuccessDate:state.last_success_date,nextEligibleDate:state.enabled && next ? next.toISOString().slice(0,10) : null,warning:state.warning,pruneWarning:state.prune_warning};
		}
		if (cmd === 'account_list') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const today = localToday();
			const rows = select(db, "SELECT a.id, a.name, a.type, a.counterparty, a.currency, a.archived, a.created_at, a.updated_at, COALESCE((SELECT SUM(CASE WHEN kind='income' THEN amount WHEN kind='adjustment' THEN amount WHEN kind='refund' THEN amount WHEN kind='expense' THEN -amount WHEN kind='transfer' AND account_id=a.id THEN -amount WHEN kind='transfer' AND transfer_account_id=a.id THEN amount ELSE 0 END) FROM transactions WHERE (account_id=a.id OR (kind='transfer' AND transfer_account_id=a.id)) AND deleted_at IS NULL AND date<=?), 0) AS balance FROM accounts a WHERE a.deleted_at IS NULL ORDER BY a.archived, a.created_at", [today]);
			return rows.map(r => ({ ...r, balance: r.balance || 0, counterparty: r.counterparty || null }));
		}
		if (cmd === 'account_get') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const rows = select(db, 'SELECT id, name, type, counterparty, currency, archived, created_at, updated_at FROM accounts WHERE id = ? AND deleted_at IS NULL', [args.id]);
			if (rows.length === 0) return null;
			const r = rows[0];
			const today = localToday();
			const bal = select(db, 'SELECT COALESCE(SUM(CASE WHEN kind=\\'income\\' THEN amount WHEN kind=\\'adjustment\\' THEN amount WHEN kind=\\'refund\\' THEN amount WHEN kind=\\'expense\\' THEN -amount WHEN kind=\\'transfer\\' AND account_id=? THEN -amount WHEN kind=\\'transfer\\' AND transfer_account_id=? THEN amount ELSE 0 END), 0) AS balance FROM transactions WHERE (account_id=? OR (kind=\\'transfer\\' AND transfer_account_id=?)) AND deleted_at IS NULL AND date<=?', [args.id, args.id, args.id, args.id, today]);
			return { ...r, balance: bal[0]?.balance || 0, counterparty: r.counterparty || null };
		}
		if (cmd === 'account_get_balance') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const today = localToday();
			const bal = select(db, 'SELECT COALESCE(SUM(CASE WHEN kind=\\'income\\' THEN amount WHEN kind=\\'adjustment\\' THEN amount WHEN kind=\\'refund\\' THEN amount WHEN kind=\\'expense\\' THEN -amount WHEN kind=\\'transfer\\' AND account_id=? THEN -amount WHEN kind=\\'transfer\\' AND transfer_account_id=? THEN amount ELSE 0 END), 0) AS balance FROM transactions WHERE (account_id=? OR (kind=\\'transfer\\' AND transfer_account_id=?)) AND deleted_at IS NULL AND date<=?', [args.accountId, args.accountId, args.accountId, args.accountId, today]);
			return bal[0]?.balance || 0;
		}
		if (cmd === 'account_get_balance_as_of') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const bal = select(db, 'SELECT COALESCE(SUM(CASE WHEN kind=\\'income\\' THEN amount WHEN kind=\\'adjustment\\' THEN amount WHEN kind=\\'refund\\' THEN amount WHEN kind=\\'expense\\' THEN -amount WHEN kind=\\'transfer\\' AND account_id=? THEN -amount WHEN kind=\\'transfer\\' AND transfer_account_id=? THEN amount ELSE 0 END), 0) AS balance FROM transactions WHERE (account_id=? OR (kind=\\'transfer\\' AND transfer_account_id=?)) AND deleted_at IS NULL AND date<=?', [args.accountId, args.accountId, args.accountId, args.accountId, args.date]);
			return bal[0]?.balance || 0;
		}
		if (cmd === 'account_create') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const input = args.input;
			const id = crypto.randomUUID().replace(/-/g, '').slice(0, 26);
			const now = new Date().toISOString();
			db.run('INSERT INTO accounts (id, name, type, counterparty, currency, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
				[id, input.name, input.type, input.counterparty || null, input.currency, now, now]);
			if (input.initial_balance && input.initial_balance !== 0) {
				const txId = crypto.randomUUID().replace(/-/g, '').slice(0, 26);
				const date = input.initial_balance_date || localToday();
				const kind = (input.type === 'credit_card' || input.type === 'loan_from_person') ? 'expense' : 'adjustment';
				db.run('INSERT INTO transactions (id, kind, date, amount, account_id, tag_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, \\'tag_initial_balance\\', ?, ?)',
					[txId, kind, date, Math.abs(input.initial_balance), id, now, now]);
			}
			return id;
		}
		if (cmd === 'account_update') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const patch = args.patch;
			const sets = ['updated_at = ?'];
			const vals = [new Date().toISOString()];
			if (patch.name != null) { sets.push('name = ?'); vals.push(patch.name); }
			if (patch.type != null) { sets.push('type = ?'); vals.push(patch.type); }
			if (patch.counterparty.kind !== 'omitted') { sets.push('counterparty = ?'); vals.push(patch.counterparty.kind === 'explicit_null' ? null : patch.counterparty.value); }
			if (patch.archived != null) { sets.push('archived = ?'); vals.push(patch.archived); }
			vals.push(args.id);
			db.run('UPDATE accounts SET ' + sets.join(', ') + ' WHERE id = ?', vals);
			return {};
		}
		if (cmd === 'account_delete') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const now = new Date().toISOString();
			db.run('UPDATE accounts SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [now, now, args.id]);
			return {};
		}
		if (cmd === 'transaction_list') {
			const db = await loadDb(activeDbPath, SQL_JS);
			let where = 'deleted_at IS NULL';
			const vals = [];
			const f = args.filter || {};
			if (f.account_id) { where += ' AND account_id = ?'; vals.push(f.account_id); }
			if (f.kind) { where += ' AND kind = ?'; vals.push(f.kind); }
			if (f.from_date) { where += ' AND date >= ?'; vals.push(f.from_date); }
			if (f.to_date) { where += ' AND date <= ?'; vals.push(f.to_date); }
			if (f.tag_id) { where += ' AND tag_id = ?'; vals.push(f.tag_id); }
			if (f.search) { where += ' AND (payee LIKE ? OR description LIKE ?)'; vals.push('%' + f.search + '%', '%' + f.search + '%'); }
			const limit = f.limit || 100;
			const offset = f.offset || 0;
			return select(db, 'SELECT * FROM transactions WHERE ' + where + ' ORDER BY date DESC, created_at DESC LIMIT ? OFFSET ?', [...vals, limit, offset]);
		}
		if (cmd === 'transaction_get') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const rows = select(db, 'SELECT * FROM transactions WHERE id = ? AND deleted_at IS NULL', [args.id]);
			return rows.length > 0 ? rows[0] : null;
		}
		if (cmd === 'transaction_create') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const input = args.input;
			const id = crypto.randomUUID().replace(/-/g, '').slice(0, 26);
			const now = new Date().toISOString();
			db.run('INSERT INTO transactions (id, kind, date, amount, account_id, transfer_account_id, transfer_pair_id, refund_of_id, tag_id, payee, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
				[id, input.kind, input.date, input.amount, input.account_id, input.transfer_account_id || null, input.transfer_pair_id || null, input.refund_of_id || null, input.tag_id || null, input.payee || null, input.description || null, now, now]);
			return id;
		}
		if (cmd === 'transaction_create_batch') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const ids = [];
			for (const input of args.inputs) {
				const id = crypto.randomUUID().replace(/-/g, '').slice(0, 26);
				const now = new Date().toISOString();
				db.run('INSERT INTO transactions (id, kind, date, amount, account_id, transfer_account_id, transfer_pair_id, refund_of_id, tag_id, payee, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
					[id, input.kind, input.date, input.amount, input.account_id, input.transfer_account_id || null, input.transfer_pair_id || null, input.refund_of_id || null, input.tag_id || null, input.payee || null, input.description || null, now, now]);
				ids.push(id);
			}
			return ids;
		}
		if (cmd === 'transaction_update') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const patch = args.patch;
			const sets = ['updated_at = ?'];
			const vals = [new Date().toISOString()];
			for (const key of ['kind', 'date', 'amount', 'transfer_account_id']) {
				if (patch[key] != null) { sets.push(key + ' = ?'); vals.push(patch[key]); }
			}
			for (const key of ['tag_id', 'payee', 'description']) {
				if (patch[key].kind !== 'omitted') { sets.push(key + ' = ?'); vals.push(patch[key].kind === 'explicit_null' ? null : patch[key].value); }
			}
			vals.push(args.id);
			db.run('UPDATE transactions SET ' + sets.join(', ') + ' WHERE id = ?', vals);
			return {};
		}
		if (cmd === 'transaction_delete') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const now = new Date().toISOString();
			db.run('UPDATE transactions SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [now, now, args.id]);
			return {};
		}
		if (cmd === 'transaction_restore') {
			const db = await loadDb(activeDbPath, SQL_JS);
			db.run('UPDATE transactions SET deleted_at = NULL, updated_at = ? WHERE id = ?', [new Date().toISOString(), args.id]);
			return {};
		}
		if (cmd === 'transaction_duplicate') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const rows = select(db, 'SELECT * FROM transactions WHERE id = ? AND deleted_at IS NULL', [args.id]);
			if (rows.length === 0) throw new Error('transaction not found');
			const orig = rows[0];
			const newId = crypto.randomUUID().replace(/-/g, '').slice(0, 26);
			const now = new Date().toISOString();
			db.run('INSERT INTO transactions (id, kind, date, amount, account_id, transfer_account_id, transfer_pair_id, refund_of_id, tag_id, payee, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
				[newId, orig.kind, orig.date, orig.amount, orig.account_id, orig.transfer_account_id, orig.transfer_pair_id, orig.refund_of_id, orig.tag_id, orig.payee, orig.description, now, now]);
			return newId;
		}
		if (cmd === 'category_list_buckets') {
			const db = await loadDb(activeDbPath, SQL_JS);
			// Schema mirrors the real migration 002/003 tables (category_types),
			// NOT the legacy categories/tags names.
			return select(db, 'SELECT id, name, is_system, budgetable, rollover_enabled, sort_order, created_at, updated_at FROM category_types WHERE deleted_at IS NULL ORDER BY sort_order', []);
		}
		if (cmd === 'category_create_bucket') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const id = crypto.randomUUID().replace(/-/g, '').slice(0, 26);
			const now = new Date().toISOString();
			const maxSort = select(db, 'SELECT MAX(sort_order) as m FROM category_types WHERE deleted_at IS NULL', []);
			const sort = (maxSort[0]?.m ?? -1) + 1;
			db.run('INSERT INTO category_types (id, name, budgetable, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
				[id, args.name, args.budgetable ?? 1, sort, now, now]);
			return id;
		}
		if (cmd === 'category_rename_bucket') {
			const db = await loadDb(activeDbPath, SQL_JS);
			db.run('UPDATE category_types SET name = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [args.name, new Date().toISOString(), args.id]);
			return {};
		}
		if (cmd === 'category_set_rollover_enabled') {
			const db = await loadDb(activeDbPath, SQL_JS);
			db.run('UPDATE category_types SET rollover_enabled = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [args.enabled ? 1 : 0, new Date().toISOString(), args.id]);
			return {};
		}
		if (cmd === 'category_delete_bucket') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const now = new Date().toISOString();
			db.run('UPDATE category_types SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [now, now, args.id]);
			return {};
		}
		if (cmd === 'category_list_tags') {
			const db = await loadDb(activeDbPath, SQL_JS);
			let q = 'SELECT id, type_id, name, is_system, sort_order, created_at, updated_at FROM category_tags WHERE deleted_at IS NULL';
			const vals = [];
			if (args.bucketId) { q += ' AND type_id = ?'; vals.push(args.bucketId); }
			q += ' ORDER BY sort_order';
			return select(db, q, vals);
		}
		if (cmd === 'category_create_tag') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const id = crypto.randomUUID().replace(/-/g, '').slice(0, 26);
			const now = new Date().toISOString();
			const maxSort = select(db, 'SELECT MAX(sort_order) as m FROM category_tags WHERE type_id = ? AND deleted_at IS NULL', [args.bucketId]);
			const sort = (maxSort[0]?.m ?? -1) + 1;
			db.run('INSERT INTO category_tags (id, type_id, name, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
				[id, args.bucketId, args.name, sort, now, now]);
			return id;
		}
		if (cmd === 'category_rename_tag') {
			const db = await loadDb(activeDbPath, SQL_JS);
			db.run('UPDATE category_tags SET name = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [args.name, new Date().toISOString(), args.id]);
			return {};
		}
		if (cmd === 'category_move_tag') {
			const db = await loadDb(activeDbPath, SQL_JS);
			db.run('UPDATE category_tags SET type_id = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [args.newBucketId, new Date().toISOString(), args.tagId]);
			return { tag_id: args.tagId, affected_count: 0, affected_total: 0 };
		}
		if (cmd === 'category_get_tag_transaction_info') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const cnt = select(db, 'SELECT COUNT(*) as count FROM transactions WHERE tag_id = ? AND deleted_at IS NULL', [args.tagId]);
			return { tag_id: args.tagId, transaction_count: cnt[0]?.count || 0 };
		}
		if (cmd === 'category_delete_tag') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const now = new Date().toISOString();
			const opt = args.option;
			if (opt === 'uncategorise') {
				db.run('UPDATE transactions SET tag_id = NULL, updated_at = ? WHERE tag_id = ? AND deleted_at IS NULL', [now, args.id]);
			} else {
				const parsed = typeof opt === 'string' ? JSON.parse(opt) : opt;
				if (parsed && parsed.merge_into) {
					db.run('UPDATE transactions SET tag_id = ?, updated_at = ? WHERE tag_id = ? AND deleted_at IS NULL', [parsed.merge_into, now, args.id]);
				}
			}
			db.run('UPDATE category_tags SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [now, now, args.id]);
			return {};
		}
		if (cmd === 'budget_get_for_month') {
			const db = await loadDb(activeDbPath, SQL_JS);
			// Mirror the Rust BudgetSummary contract: rolled_over is the flag-aware
			// carry (rollover OFF = running floor), and available = allocated +
			// rolled_over - spent. Computed from the fixture DB, not stubbed.
			const rows = select(db, 'SELECT b.type_id, b.month, b.allocated FROM budgets b WHERE b.month = ? AND b.deleted_at IS NULL', [args.month]);
			return rows.map((b) => {
				const spent = budSpentForBucket(db, b.type_id, args.month);
				const rolled_over = budRolledOver(db, b.type_id, args.month);
				return { type_id: b.type_id, month: b.month, allocated: b.allocated, spent, remaining: b.allocated - spent, rolled_over, available: b.allocated + rolled_over - spent };
			});
		}
		if (cmd === 'budget_get_spent_for_bucket') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const start = args.month + '-01';
			const end = args.month + '-32';
			const r = select(db, "SELECT COALESCE(SUM(CASE WHEN t.kind = 'expense' THEN t.amount WHEN t.kind = 'refund' THEN -t.amount ELSE 0 END), 0) as spent FROM transactions t JOIN category_tags ct ON t.tag_id = ct.id WHERE ct.type_id = ? AND t.date >= ? AND t.date < ? AND t.kind IN ('expense', 'refund') AND t.deleted_at IS NULL", [args.typeId, start, end]);
			return r[0]?.spent || 0;
		}
		if (cmd === 'budget_get_rolled_over') {
			const db = await loadDb(activeDbPath, SQL_JS);
			return budRolledOver(db, args.typeId, args.month);
		}
		if (cmd === 'budget_get_to_budget') {
			const db = await loadDb(activeDbPath, SQL_JS);
			return budToBudget(db, args.month);
		}
		if (cmd === 'budget_set_allocation') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const now = new Date().toISOString();
			const existing = select(db, 'SELECT id FROM budgets WHERE type_id = ? AND month = ? AND deleted_at IS NULL', [args.typeId, args.month]);
			if (existing.length > 0) {
				db.run('UPDATE budgets SET allocated = ?, updated_at = ? WHERE id = ?', [args.allocated, now, existing[0].id]);
			} else {
				db.run('INSERT INTO budgets (id, type_id, month, allocated, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
					[crypto.randomUUID().replace(/-/g, '').slice(0, 26), args.typeId, args.month, args.allocated, now, now]);
			}
			return {};
		}
		if (cmd === 'budget_copy_from_previous_month') {
			return {};
		}
		if (cmd === 'budget_has_allocations') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const r = select(db, 'SELECT COUNT(*) as count FROM budgets WHERE month = ? AND deleted_at IS NULL', [args.month]);
			return (r[0]?.count || 0) > 0;
		}
		if (cmd === 'goal_list') {
			const db = await loadDb(activeDbPath, SQL_JS);
			return select(db, 'SELECT * FROM goals WHERE deleted_at IS NULL ORDER BY created_at', []);
		}
		if (cmd === 'goal_get') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const r = select(db, 'SELECT * FROM goals WHERE id = ? AND deleted_at IS NULL', [args.id]);
			return r.length > 0 ? r[0] : null;
		}
		if (cmd === 'goal_create') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const id = crypto.randomUUID().replace(/-/g, '').slice(0, 26);
			const now = new Date().toISOString();
			db.run('INSERT INTO goals (id, name, goal_type, target_amount, target_date, linked_account_id, starting_amount, show_on_dashboard, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, \\'active\\', ?, ?)',
				[id, args.name, args.goalType, args.targetAmount, args.targetDate, args.linkedAccountId || null, args.startingAmount || 0, args.showOnDashboard || 1, now, now]);
			return id;
		}
		if (cmd === 'goal_update') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const sets = ['updated_at = ?'];
			const vals = [new Date().toISOString()];
			if (args.name !== null && args.name !== undefined) { sets.push('name = ?'); vals.push(args.name); }
			if (args.targetAmount !== null && args.targetAmount !== undefined) { sets.push('target_amount = ?'); vals.push(args.targetAmount); }
			if (args.targetDate !== null && args.targetDate !== undefined) { sets.push('target_date = ?'); vals.push(args.targetDate); }
			if (args.showOnDashboard !== null && args.showOnDashboard !== undefined) { sets.push('show_on_dashboard = ?'); vals.push(args.showOnDashboard); }
			if (args.status !== null && args.status !== undefined) { sets.push('status = ?'); vals.push(args.status); }
			vals.push(args.id);
			db.run('UPDATE goals SET ' + sets.join(', ') + ' WHERE id = ? AND deleted_at IS NULL', vals);
			return {};
		}
		if (cmd === 'goal_delete') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const now = new Date().toISOString();
			db.run('UPDATE goals SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [now, now, args.id]);
			return {};
		}
		if (cmd === 'schedule_list') {
			const db = await loadDb(activeDbPath, SQL_JS);
			// Same ORDER BY as listSchedules / Rust list_schedules.
			return select(db, 'SELECT ' + SCHEDULE_COLUMNS + ' FROM schedules WHERE deleted_at IS NULL ORDER BY created_at DESC, id DESC', []);
		}
		if (cmd === 'schedule_create') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const input = args.input;
			const id = crypto.randomUUID().replace(/-/g, '').slice(0, 26);
			const now = new Date().toISOString();
			// next_due_date defaults to start_date — a NULL there would make the
			// row invisible to listDue forever. Mirrors createSchedule.
			db.run('INSERT INTO schedules (id, name, kind, amount, account_id, transfer_account_id, tag_id, payee, description, frequency, start_date, end_date, posts_transaction, next_due_date, last_posted_date, completed, enabled, errored_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 1, NULL, ?, ?)',
				[id, input.name, input.kind, input.amount, input.account_id, input.transfer_account_id || null, input.tag_id || null, input.payee || null, input.description || null, input.frequency, input.start_date, input.end_date || null, input.posts_transaction == null ? 1 : input.posts_transaction, input.start_date, now, now]);
			return id;
		}
		if (cmd === 'schedule_update') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const input = args.input;
			const now = new Date().toISOString();
			// next_due_date = COALESCE(?, next_due_date) keeps a stored due date
			// when the caller passes null (a parked backlog draining), and
			// enabled = 1 clears the park — the two behaviours Task 4 exists for.
			// Mirrors updateSchedule.
			db.run('UPDATE schedules SET name = ?, kind = ?, amount = ?, account_id = ?, transfer_account_id = ?, tag_id = ?, payee = ?, description = ?, frequency = ?, start_date = ?, end_date = ?, posts_transaction = ?, enabled = ?, errored_at = CASE WHEN ? = 1 THEN NULL ELSE errored_at END, next_due_date = COALESCE(?, next_due_date), updated_at = ? WHERE id = ? AND deleted_at IS NULL',
				[input.name, input.kind, input.amount, input.account_id, input.transfer_account_id || null, input.tag_id || null, input.payee || null, input.description || null, input.frequency, input.start_date, input.end_date || null, input.posts_transaction == null ? 1 : input.posts_transaction, input.enabled, input.enabled, input.next_due_date == null ? null : input.next_due_date, now, args.id]);
			if (db.getRowsModified() === 0) throw new Error('invalid_input');
			return {};
		}
		if (cmd === 'schedule_delete') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const now = new Date().toISOString();
			db.run('UPDATE schedules SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [now, now, args.id]);
			if (db.getRowsModified() === 0) throw new Error('invalid_input');
			return {};
		}
		if (cmd === 'schedule_list_due') {
			const db = await loadDb(activeDbPath, SQL_JS);
			// The real predicate (listDueSchedules / Rust list_due_schedules): a mock
			// that returned everything would make the boot pass look like it works
			// while the native path posted nothing.
			return select(db, 'SELECT ' + SCHEDULE_COLUMNS + ' FROM schedules WHERE enabled = 1 AND completed = 0 AND errored_at IS NULL AND deleted_at IS NULL AND next_due_date IS NOT NULL AND next_due_date <= ? ORDER BY next_due_date, id', [args.today]);
		}

        if (cmd === 'schedule_post_due') {
            const db = await loadDb(activeDbPath, SQL_JS);
            const s = select(db, 'SELECT * FROM schedules WHERE id=? AND deleted_at IS NULL', [args.id])[0];
            const result = {posted:0,reminder_due:false,capped:false,advanced:false};
            if(!s || s.enabled!==1 || s.completed!==0 || s.errored_at!==null) return result;
            db.run('SAVEPOINT schedule_post');
            try {
                for(const id of [s.account_id,s.transfer_account_id].filter(Boolean)) {
                    if(!select(db,'SELECT id FROM accounts WHERE id=? AND deleted_at IS NULL',[id]).length) throw new Error('missing account');
                }
                let next=s.next_due_date || s.start_date, last=s.last_posted_date, completed=0;
                while(next<=args.today) {
                    if(s.end_date && next>s.end_date) {completed=1;break;}
                    if(result.posted>=24) {result.capped=true;break;}
                    if(s.posts_transaction===1) {
                        const now=new Date().toISOString();
                        db.run('INSERT INTO transactions(id,kind,date,amount,account_id,transfer_account_id,transfer_pair_id,tag_id,payee,description,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
                        [crypto.randomUUID(),s.kind,next,s.amount,s.account_id,s.transfer_account_id,s.kind==='transfer'?crypto.randomUUID():null,s.tag_id,s.payee,s.description,now,now]);
                        result.posted++;last=next;
                    } else result.reminder_due=true;
                    const date=new Date(next+'T00:00:00Z');
                    const day=date.getUTCDate();
                    if(s.frequency==='weekly' || s.frequency==='biweekly') date.setUTCDate(day+(s.frequency==='weekly'?7:14));
                    else {
                        date.setUTCDate(1);
                        if(s.frequency==='monthly') date.setUTCMonth(date.getUTCMonth()+1); else date.setUTCFullYear(date.getUTCFullYear()+1);
                        const end=new Date(date);end.setUTCMonth(end.getUTCMonth()+1);end.setUTCDate(0);
                        date.setUTCDate(Math.min(day,end.getUTCDate()));
                    }
                    next=date.toISOString().slice(0,10);
                }
                const now=new Date().toISOString();
                db.run('UPDATE schedules SET last_posted_date=?,next_due_date=?,completed=?,errored_at=?,updated_at=? WHERE id=?',[last,next,completed,result.capped?now:null,now,s.id]);
                db.run('RELEASE schedule_post');result.advanced=!result.capped;return result;
            } catch(error) {db.run('ROLLBACK TO schedule_post');db.run('RELEASE schedule_post');throw error;}
        }
		if (cmd === 'schedule_mark_posted') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const now = new Date().toISOString();
			db.run('UPDATE schedules SET last_posted_date = ?, next_due_date = ?, completed = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL',
				[args.lastPostedDate == null ? null : args.lastPostedDate, args.nextDueDate == null ? null : args.nextDueDate, args.completed, now, args.id]);
			return {};
		}
		if (cmd === 'schedule_mark_errored') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const now = new Date().toISOString();
			db.run('UPDATE schedules SET errored_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [now, now, args.id]);
			return {};
		}
		if (cmd === 'rule_list' || cmd === 'rule_list_all') {
			const db = await loadDb(activeDbPath, SQL_JS);
			let q = 'SELECT id, payee_term, match_mode, tag_id, source, enabled, created_at, updated_at FROM rules WHERE deleted_at IS NULL';
			if (cmd === 'rule_list') q += ' AND enabled = 1';
			q += ' ORDER BY created_at';
			return select(db, q, []);
		}
		if (cmd === 'rule_create') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const id = crypto.randomUUID().replace(/-/g, '').slice(0, 26);
			const now = new Date().toISOString();
			db.run('INSERT INTO rules (id, payee_term, match_mode, tag_id, source, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
				[id, args.payeeTerm, args.matchMode, args.tagId, args.source || 'manual', now, now]);
			return { id, payee_term: args.payeeTerm, match_mode: args.matchMode, tag_id: args.tagId, source: args.source || 'manual', enabled: 1, created_at: now, updated_at: now };
		}
		if (cmd === 'rule_update') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const sets = ['updated_at = ?'];
			const vals = [new Date().toISOString()];
			if (args.payeeTerm !== null && args.payeeTerm !== undefined) { sets.push('payee_term = ?'); vals.push(args.payeeTerm); }
			if (args.matchMode !== null && args.matchMode !== undefined) { sets.push('match_mode = ?'); vals.push(args.matchMode); }
			if (args.tagId !== null && args.tagId !== undefined) { sets.push('tag_id = ?'); vals.push(args.tagId); }
			if (args.source !== null && args.source !== undefined) { sets.push('source = ?'); vals.push(args.source); }
			if (args.enabled !== null && args.enabled !== undefined) { sets.push('enabled = ?'); vals.push(args.enabled); }
			vals.push(args.id);
			db.run('UPDATE rules SET ' + sets.join(', ') + ' WHERE id = ? AND deleted_at IS NULL', vals);
			const r = select(db, 'SELECT id, payee_term, match_mode, tag_id, source, enabled, created_at, updated_at FROM rules WHERE id = ?', [args.id]);
			return r[0] || {};
		}
		if (cmd === 'rule_delete') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const now = new Date().toISOString();
			db.run('UPDATE rules SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [now, now, args.id]);
			return {};
		}
		if (cmd === 'rule_upsert_learned') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const existing = select(db, 'SELECT id FROM rules WHERE payee_term = ? AND source = \\'learned\\' AND deleted_at IS NULL', [args.payeeTerm]);
			const now = new Date().toISOString();
			if (existing.length > 0) {
				db.run('UPDATE rules SET tag_id = ?, updated_at = ? WHERE id = ?', [args.tagId, now, existing[0].id]);
				return { id: existing[0].id, payee_term: args.payeeTerm, match_mode: 'contains', tag_id: args.tagId, source: 'learned', enabled: 1, created_at: now, updated_at: now };
			}
			const id = crypto.randomUUID().replace(/-/g, '').slice(0, 26);
			db.run('INSERT INTO rules (id, payee_term, match_mode, tag_id, source, enabled, created_at, updated_at) VALUES (?, ?, \\'contains\\', ?, \\'learned\\', 1, ?, ?)',
				[id, args.payeeTerm, args.tagId, now, now]);
			return { id, payee_term: args.payeeTerm, match_mode: 'contains', tag_id: args.tagId, source: 'learned', enabled: 1, created_at: now, updated_at: now };
		}
		if (cmd === 'meta_get') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const r = select(db, 'SELECT value FROM app_meta WHERE key = ?', [args.key]);
			return r.length > 0 ? r[0].value : null;
		}
		if (cmd === 'meta_set') {
			const db = await loadDb(activeDbPath, SQL_JS);
			db.run('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)', [args.key, args.value]);
			return {};
		}
		if (cmd === 'meta_delete') {
			const db = await loadDb(activeDbPath, SQL_JS);
			db.run('DELETE FROM app_meta WHERE key = ?', [args.key]);
			return {};
		}
		if (cmd === 'meta_is_first_run_complete') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const r = select(db, 'SELECT value FROM app_meta WHERE key = \\'first_run_complete\\'', []);
			return r.length > 0 && r[0].value === '1';
		}
		if (cmd === 'meta_get_locale') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const r = select(db, 'SELECT value FROM app_meta WHERE key = \\'locale\\'', []);
			return r.length > 0 ? r[0].value : 'en';
		}
		if (cmd === 'meta_get_currency') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const r = select(db, 'SELECT value FROM app_meta WHERE key = \\'currency\\'', []);
			return r.length > 0 ? r[0].value : 'VND';
		}
		if (cmd === 'meta_is_tour_complete') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const r = select(db, 'SELECT value FROM app_meta WHERE key = \\'tour_complete\\'', []);
			return r.length > 0 && r[0].value === '1';
		}
		if (cmd === 'meta_set_tour_complete') {
			const db = await loadDb(activeDbPath, SQL_JS);
			db.run('INSERT OR REPLACE INTO app_meta (key, value) VALUES (\\'tour_complete\\', \\'1\\')', []);
			return {};
		}
		if (cmd === 'meta_set_first_run_complete') {
			const db = await loadDb(activeDbPath, SQL_JS);
			db.run('INSERT OR REPLACE INTO app_meta (key, value) VALUES (\\'first_run_complete\\', \\'1\\')', []);
			return {};
		}
		if (cmd === 'meta_get_default_quick_account') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const r = select(db, 'SELECT value FROM app_meta WHERE key = \\'default_quick_account\\'', []);
			return r.length > 0 ? r[0].value : null;
		}
		if (cmd === 'meta_set_default_quick_account') {
			const db = await loadDb(activeDbPath, SQL_JS);
			db.run('INSERT OR REPLACE INTO app_meta (key, value) VALUES (\\'default_quick_account\\', ?)', [args.accountId]);
			return {};
		}
		if (cmd === 'meta_clear_default_quick_account') {
			const db = await loadDb(activeDbPath, SQL_JS);
			db.run('DELETE FROM app_meta WHERE key = \\'default_quick_account\\'', []);
			return {};
		}
		if (cmd === 'debt_list') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const iOwe = select(db, 'SELECT a.*, COALESCE(SUM(CASE WHEN t.kind=\\'expense\\' THEN t.amount WHEN t.kind=\\'transfer\\' AND t.transfer_account_id=a.id THEN t.amount ELSE 0 END), 0) - COALESCE(SUM(CASE WHEN t.kind=\\'transfer\\' AND t.account_id=a.id THEN t.amount ELSE 0 END), 0) as balance FROM accounts a LEFT JOIN transactions t ON (t.account_id=a.id OR t.transfer_account_id=a.id) AND t.deleted_at IS NULL WHERE a.type=\\'loan_to_person\\' AND a.deleted_at IS NULL GROUP BY a.id', []);
			const owedToMe = select(db, 'SELECT a.*, COALESCE(SUM(CASE WHEN t.kind=\\'expense\\' THEN t.amount WHEN t.kind=\\'transfer\\' AND t.transfer_account_id=a.id THEN t.amount ELSE 0 END), 0) - COALESCE(SUM(CASE WHEN t.kind=\\'transfer\\' AND t.account_id=a.id THEN t.amount ELSE 0 END), 0) as balance FROM accounts a LEFT JOIN transactions t ON (t.account_id=a.id OR t.transfer_account_id=a.id) AND t.deleted_at IS NULL WHERE a.type=\\'loan_from_person\\' AND a.deleted_at IS NULL GROUP BY a.id', []);
			return { i_owe: iOwe, owed_to_me: owedToMe };
		}
		if (cmd === 'debt_write_off') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const id = crypto.randomUUID().replace(/-/g, '').slice(0, 26);
			const now = new Date().toISOString();
			db.run('INSERT INTO transactions (id, kind, date, amount, account_id, tag_id, description, created_at, updated_at) VALUES (?, \\'adjustment\\', ?, ?, ?, ?, \\'Debt write-off\\', ?, ?)',
				[id, localToday(), args.amount, args.accountId, args.tagId || null, now, now]);
			return id;
		}
		if (cmd === 'reconciliation_get_history') {
			const db = await loadDb(activeDbPath, SQL_JS);
			return select(db, 'SELECT * FROM reconciliations WHERE account_id = ? ORDER BY reconciled_at DESC', [args.accountId]);
		}
		if (cmd === 'reconciliation_reconcile') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const id = crypto.randomUUID().replace(/-/g, '').slice(0, 26);
			const now = new Date().toISOString();
			db.run('INSERT INTO reconciliations (id, account_id, actual_balance, book_balance, difference, notes, reconciled_at, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)',
				[id, args.accountId, args.actualBalance, args.actualBalance, args.notes || null, now, now, now]);
			if (args.createAdjustment) {
				const txId = crypto.randomUUID().replace(/-/g, '').slice(0, 26);
				db.run('INSERT INTO transactions (id, kind, date, amount, account_id, tag_id, description, created_at, updated_at) VALUES (?, \\'adjustment\\', ?, ?, ?, NULL, \\'Reconciliation adjustment\\', ?, ?)',
					[txId, localToday(), args.actualBalance, args.accountId, now, now]);
			}
			return { reconciliation_id: id, difference: args.actualBalance };
		}
		if (cmd === 'report_get_overview') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const inc = !!args.includeAdjustments;
			const start = repMonthStart(args.month);
			const end = repNextMonthStart(args.month);
			const kf = repKindFilter(inc);
			// Adjustments-bucket tags stay out of the aggregates unless asked for
			// (mirrors the Rust adjustment_tag_filter / browser adjustmentTagFilter).
			const adjFilter = inc
				? ''
				: "AND (t.tag_id IS NULL OR t.tag_id NOT IN (SELECT id FROM category_tags WHERE type_id = 'bucket_adjustments'))";
			const totals = select(
				db,
				'SELECT t.kind, SUM(t.amount) AS total FROM transactions t WHERE ' + kf +
					' AND t.date >= ? AND t.date < ? AND t.deleted_at IS NULL ' + adjFilter + ' GROUP BY t.kind',
				[start, end]
			);
			const [income, expense] = repAggregate(totals, inc);
			const spending_by_bucket = select(
				db,
				'SELECT ct.type_id, cty.name, SUM(t.amount) AS total FROM transactions t ' +
					'JOIN category_tags ct ON t.tag_id = ct.id JOIN category_types cty ON ct.type_id = cty.id ' +
					"WHERE t.kind = 'expense' AND t.date >= ? AND t.date < ? AND t.deleted_at IS NULL " +
					'GROUP BY ct.type_id ORDER BY total DESC',
				[start, end]
			);
			const top_categories = select(
				db,
				'SELECT t.tag_id, ct.name, SUM(t.amount) AS total FROM transactions t ' +
					'JOIN category_tags ct ON t.tag_id = ct.id ' +
					"WHERE t.kind = 'expense' AND t.date >= ? AND t.date < ? AND t.deleted_at IS NULL " +
					'GROUP BY t.tag_id ORDER BY total DESC LIMIT 5',
				[start, end]
			);
			const top_transactions = select(
				db,
				'SELECT id, payee, amount, date FROM transactions ' +
					"WHERE kind = 'expense' AND date >= ? AND date < ? AND deleted_at IS NULL " +
					'ORDER BY amount DESC LIMIT 5',
				[start, end]
			);
			return {
				total_income: income,
				total_expense: expense,
				net_cash_flow: income - expense,
				spending_by_bucket,
				top_categories,
				top_transactions
			};
		}
		if (cmd === 'report_get_trend') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const inc = !!args.includeAdjustments;
			const kf = repKindFilter(inc);
			const points = [];
			const now = new Date();
			let y = now.getFullYear();
			let mIdx = now.getMonth() + 1;
			for (let i = 0; i < args.months; i++) {
				const month = y + '-' + String(mIdx).padStart(2, '0');
				const rows = repKindTotals(db, kf, [repMonthStart(month), repNextMonthStart(month)]);
				const [income, expense] = repAggregate(rows, inc);
				points.push({ month, income, expense, net: income - expense });
				mIdx--;
				if (mIdx === 0) {
					mIdx = 12;
					y--;
				}
			}
			points.reverse();
			return points;
		}
		if (cmd === 'report_get_comparison') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const inc = !!args.includeAdjustments;
			const kf = repKindFilter(inc);
			const q =
				"SELECT t.tag_id, COALESCE(ct.name, 'Uncategorised') AS name, SUM(t.amount) AS total " +
				'FROM transactions t LEFT JOIN category_tags ct ON t.tag_id = ct.id WHERE ' + kf +
				" AND t.kind = 'expense' AND t.date >= ? AND t.date < ? AND t.deleted_at IS NULL GROUP BY t.tag_id";
			const dataA = select(db, q, [repMonthStart(args.monthA), repNextMonthStart(args.monthA)]);
			const dataB = select(db, q, [repMonthStart(args.monthB), repNextMonthStart(args.monthB)]);
			const mapA = new Map(dataA.map((r) => [r.tag_id, r]));
			const mapB = new Map(dataB.map((r) => [r.tag_id, r]));
			const keys = new Set([...mapA.keys(), ...mapB.keys()]);
			const rows = [];
			for (const key of keys) {
				const a = mapA.get(key);
				const b = mapB.get(key);
				const ma = a ? a.total : 0;
				const mb = b ? b.total : 0;
				const change = mb - ma;
				rows.push({
					tag_id: key,
					name: a ? a.name : b ? b.name : 'Uncategorised',
					month_a: ma,
					month_b: mb,
					change,
					change_pct: ma > 0 ? (change / ma) * 100 : null
				});
			}
			rows.sort((x, y2) => y2.month_b - x.month_b);
			return rows;
		}
		if (cmd === 'report_get_category_trend') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const inc = !!args.includeAdjustments;
			const kf = inc ? "t.kind IN ('expense', 'refund', 'adjustment')" : "t.kind IN ('expense', 'refund')";
			const points = [];
			const now = new Date();
			let y = now.getFullYear();
			let mIdx = now.getMonth() + 1;
			for (let i = 0; i < args.months; i++) {
				const month = y + '-' + String(mIdx).padStart(2, '0');
				const rows = select(
					db,
					'SELECT t.kind, SUM(t.amount) AS total FROM transactions t WHERE ' + kf +
						' AND t.tag_id = ? AND t.date >= ? AND t.date < ? AND t.deleted_at IS NULL GROUP BY t.kind',
					[args.tagId, repMonthStart(month), repNextMonthStart(month)]
				);
				let spent = 0;
				for (const r of rows) {
					if (r.kind === 'expense') spent += r.total || 0;
					else if (r.kind === 'refund') spent -= r.total || 0;
					else if (r.kind === 'adjustment' && inc) spent += r.total || 0;
				}
				points.push({ month, spent });
				mIdx--;
				if (mIdx === 0) {
					mIdx = 12;
					y--;
				}
			}
			points.reverse();
			return points;
		}
		if (cmd === 'report_get_stacked_category_series') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const inc = !!args.includeAdjustments;
			const kf = inc ? "t.kind IN ('expense', 'refund', 'adjustment')" : "t.kind IN ('expense', 'refund')";
			const points = [];
			const now = new Date();
			let y = now.getFullYear();
			let mIdx = now.getMonth() + 1;
			for (let i = 0; i < args.months; i++) {
				const month = y + '-' + String(mIdx).padStart(2, '0');
				const rows = select(
					db,
					"SELECT t.tag_id, COALESCE(ct.name, 'Uncategorised') AS name, t.kind, SUM(t.amount) AS total " +
						'FROM transactions t LEFT JOIN category_tags ct ON t.tag_id = ct.id WHERE ' + kf +
						' AND t.date >= ? AND t.date < ? AND t.deleted_at IS NULL GROUP BY t.tag_id, t.kind',
					[repMonthStart(month), repNextMonthStart(month)]
				);
				const tagMap = new Map();
				for (const r of rows) {
					const key = r.tag_id === null ? '__null__' : r.tag_id;
					if (!tagMap.has(key)) tagMap.set(key, { tagId: r.tag_id, name: r.name, total: 0 });
					const entry = tagMap.get(key);
					if (r.kind === 'expense') entry.total += r.total || 0;
					else if (r.kind === 'refund') entry.total -= r.total || 0;
					else if (r.kind === 'adjustment' && inc) entry.total += r.total || 0;
				}
				const tags = Array.from(tagMap.values()).sort((a, b) => {
					if (b.total !== a.total) return b.total - a.total;
					if (a.tagId === b.tagId) return 0;
					if (a.tagId === null) return -1;
					if (b.tagId === null) return 1;
					return a.tagId < b.tagId ? -1 : 1;
				});
				points.push({ month, tags });
				mIdx--;
				if (mIdx === 0) {
					mIdx = 12;
					y--;
				}
			}
			points.reverse();
			return points;
		}
		if (cmd === 'report_get_year_over_year') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const inc = !!args.includeAdjustments;
			const kf = repKindFilter(inc);
			const points = [];
			for (let mnum = 1; mnum <= 12; mnum++) {
				const mm = String(mnum).padStart(2, '0');
				const rowsA = repKindTotals(db, kf, [repMonthStart(args.yearA + '-' + mm), repNextMonthStart(args.yearA + '-' + mm)]);
				const rowsB = repKindTotals(db, kf, [repMonthStart(args.yearB + '-' + mm), repNextMonthStart(args.yearB + '-' + mm)]);
				const [ai, ae] = repAggregate(rowsA, inc);
				const [bi, be] = repAggregate(rowsB, inc);
				points.push({ month: mm, yearAIncome: ai, yearAExpense: ae, yearBIncome: bi, yearBExpense: be });
			}
			return points;
		}
		if (cmd === 'report_get_net_worth_series') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const accounts = select(db, 'SELECT id FROM accounts WHERE deleted_at IS NULL', []);
			const now = new Date();
			let y = now.getFullYear();
			let mIdx = now.getMonth() + 1;
			const points = [];
			for (let i = 0; i < args.months; i++) {
				const month = y + '-' + String(mIdx).padStart(2, '0');
				const end = repMonthEnd(month);
				let netWorth = 0;
				for (const acc of accounts) {
					const r = select(
						db,
						"SELECT COALESCE(SUM(CASE WHEN kind = 'income' THEN amount WHEN kind = 'adjustment' THEN amount " +
							"WHEN kind = 'refund' THEN amount WHEN kind = 'expense' THEN -amount " +
							"WHEN kind = 'transfer' AND account_id = ? THEN -amount " +
							"WHEN kind = 'transfer' AND transfer_account_id = ? THEN amount ELSE 0 END), 0) AS bal " +
							"FROM transactions WHERE (account_id = ? OR (kind = 'transfer' AND transfer_account_id = ?)) " +
							'AND deleted_at IS NULL AND date <= ?',
						[acc.id, acc.id, acc.id, acc.id, end]
					);
					netWorth += r[0].bal || 0;
				}
				points.push({ month, netWorth });
				mIdx--;
				if (mIdx === 0) {
					mIdx = 12;
					y--;
				}
			}
			points.reverse();
			return points;
		}
		if (cmd === 'quit_app') {
			return {};
		}
		if (cmd === 'database_restore') {
			const src = args.summary && args.summary.path;
			const bytes = src && fs.get(src);
			if (!bytes) throw new Error('tauri-mock: database_restore source missing: ' + src);
			// Replace the live file bytes and persist to IndexedDB so the
			// post-restore reload rehydrates the restored database (mirrors a real
			// disk write that survives process restart).
			fs.set(activeDbPath, bytes);
			await idbSet(idbKey(activeDbPath), bytes);
			return {};
		}
		if (cmd === 'transaction_frequent') {
			const db = await loadDb(LIVE_DB_PATH, SQL_JS);
			return select(db, "SELECT payee, tag_id, account_id, amount, kind, COUNT(*) as count FROM transactions WHERE deleted_at IS NULL AND date >= ? AND payee IS NOT NULL AND kind IN ('expense', 'income') GROUP BY payee, tag_id, account_id ORDER BY count DESC, date DESC LIMIT 5", [args.sinceDate]);
		}
		// Durable drafts: the form's submit path now runs draft_upsert →
		// draft_submit, so the mock must translate those commands (schema 8
		// tables) instead of falling through to the unhandled-command throw.
		if (cmd === 'draft_list') {
			const db = await loadDb(activeDbPath, SQL_JS);
			return select(db, "SELECT * FROM transaction_drafts WHERE status = 'active' ORDER BY updated_at DESC, id", []).map(draftRecord);
		}
		if (cmd === 'draft_get') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const row = draftRow(db, args.id);
			return row ? draftRecord(row) : null;
		}
		if (cmd === 'draft_baseline') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const rows = select(db, 'SELECT t.*, v.revision AS edit_revision FROM transactions t JOIN transaction_edit_versions v ON v.transaction_id = t.id WHERE t.id = ? AND t.deleted_at IS NULL', [args.transactionId]);
			if (!rows[0]) draftFailure('invalid_input');
			const { edit_revision, ...transaction } = rows[0];
			return { transaction, revision: edit_revision };
		}
		if (cmd === 'draft_claim') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const row = draftRow(db, args.id);
			if (!row) draftFailure('invalid_input');
			if (row.status !== 'active') draftFailure('draft_terminal');
			return draftRecord(row);
		}
		if (cmd === 'draft_release') return {};
		if (cmd === 'draft_upsert') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const input = args.input;
			const existing = draftRow(db, input.id);
			const now = new Date().toISOString();
			const base = input.payload.baseTransaction == null ? null : JSON.stringify(input.payload.baseTransaction);
			if (existing) {
				if (existing.status !== 'active') draftFailure('draft_terminal');
				if (existing.revision !== input.expectedRevision) draftFailure('draft_revision_conflict');
				db.run('UPDATE transaction_drafts SET payload = ?, revision = revision + 1, updated_at = ?, base_transaction = ? WHERE id = ?', [JSON.stringify(input.payload), now, base, input.id]);
			} else {
				db.run("INSERT INTO transaction_drafts (id, payload, revision, status, created_at, updated_at, base_transaction) VALUES (?, ?, 1, 'active', ?, ?, ?)", [input.id, JSON.stringify(input.payload), now, now, base]);
			}
			return draftRecord(draftRow(db, input.id));
		}
		if (cmd === 'draft_discard') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const row = draftRow(db, args.id);
			if (!row) draftFailure('invalid_input');
			if (row.status !== 'active') draftFailure('draft_terminal');
			if (row.revision !== args.expectedRevision) draftFailure('draft_revision_conflict');
			db.run("UPDATE transaction_drafts SET status = 'discarded', revision = revision + 1, updated_at = ? WHERE id = ?", [new Date().toISOString(), args.id]);
			return {};
		}
		if (cmd === 'draft_submit') {
			const db = await loadDb(activeDbPath, SQL_JS);
			const input = args.input;
			const row = draftRow(db, input.id);
			if (!row) draftFailure('invalid_input');
			if (row.status !== 'active') draftFailure('draft_terminal');
			if (row.revision !== input.expectedRevision) draftFailure('draft_revision_conflict');
			const tx = input.transaction;
			const transactionId = crypto.randomUUID().replace(/-/g, '').slice(0, 26);
			const now = new Date().toISOString();
			db.run('INSERT INTO transactions (id, kind, date, amount, account_id, transfer_account_id, transfer_pair_id, refund_of_id, tag_id, payee, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
				[transactionId, tx.kind, tx.date, tx.amount, tx.account_id, tx.transfer_account_id || null, tx.transfer_pair_id || null, tx.refund_of_id || null, tx.tag_id || null, tx.payee || null, tx.description || null, now, now]);
			const revision = row.revision + 1;
			const result = { draftId: input.id, transactionId, revision };
			db.run("UPDATE transaction_drafts SET status = 'submitted', revision = ?, updated_at = ?, submitted_transaction_id = ?, submit_operation_id = ?, submit_result = ? WHERE id = ?",
				[revision, now, transactionId, args.operationId || null, JSON.stringify({ requestHash: '', result }), input.id]);
			return result;
		}
		throw new Error('tauri-mock: unhandled invoke ' + cmd);
	},
	transformCallback: (callback) => { const id = nextCallback++; eventCallbacks.set(id, callback); return id; },
	convertFileSrc: (p) => p,
	metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
};

// Expose a way for tests to read the virtual FS + flush the persist DB, plus a
// sql.js factory so tests can mint corrupt / mismatched candidate DBs through
// the same sql.js build the mock uses internally.
window.__notchyMock = {
	automaticCheckInvocations: () => automaticCheckInvocations,
	readFs: (path) => fs.get(path),
	listFs: (dir) => [...fs.keys()].filter((p) => p.startsWith(dir)),
	writeFs: (path, bytes) => fs.set(path, bytes),
	flushLiveDb: () => flushLiveDb(),
	// Resolves once sql.js is loaded; returns the SQL namespace (initSqlJs result).
	// Tests use this to build a throwaway Database, run DDL, and export() bytes.
	sqlReady: () => sqlReady,
	// Mock-only fault control: disarms injected failures in-page and persists a
	// marker so the disarm survives page.reload() (the reload re-runs this init
	// script with the original options).
	clearFaults: () => {
		faults.failUpgradeBackup = false;
		faults.failMigrationVersion = null;
		return idbSet('notchy-mock:faults-cleared', true);
	},
	lastOpenedPath: () => lastOpenedPath,
	rawQuery: (query, values) => {
		const db = dbs.get(activeDbPath);
		if (!db) throw new Error('tauri-mock: live DB not open');
		return select(db, query, values || []);
	},
	rawExecute: (query, values) => {
		const db = dbs.get(activeDbPath);
		if (!db) throw new Error('tauri-mock: live DB not open');
		db.run(query, values || []);
		return db.getRowsModified();
	},
	createBackup: (backupDir) => {
		const db = dbs.get(activeDbPath);
		if (!db) throw new Error('tauri-mock: live DB not open');
		const stamp = new Date().toISOString().replace(/[:.]/g, '-');
		const path = backupDir + '/notchy-backup-' + stamp + '.sqlite';
		fs.set(path, db.export());
		return path;
	},
};
	`);
}

/** The in-page mock surface exposed on window by the init script. */
interface NotchyMockWindow {
	automaticCheckInvocations: () => number;
	readFs: (path: string) => Uint8Array | undefined;
	listFs: (dir: string) => string[];
	writeFs: (path: string, bytes: Uint8Array) => void;
	flushLiveDb: () => Promise<void>;
	sqlReady: () => Promise<SqlJsNamespace>;
	clearFaults: () => Promise<void>;
	lastOpenedPath: () => string | null;
	rawQuery: (query: string, values?: unknown[]) => unknown[];
	rawExecute: (query: string, values?: unknown[]) => number;
	createBackup: (backupDir: string) => string;
}

/** The sql.js namespace shape tests use to mint candidate DBs. */
interface SqlJsNamespace {
	Database: new () => {
		run: (sql: string) => void;
		export: () => Uint8Array;
	};
}

/** Inspect a virtual-FS file from the test. */
export async function readVirtualFs(page: Page, path: string): Promise<Uint8Array | undefined> {
	return page.evaluate(
		(p) => (window as unknown as { __notchyMock?: NotchyMockWindow }).__notchyMock?.readFs(p),
		path
	);
}

/** List virtual-FS files under a directory. */
export async function listVirtualFs(page: Page, dir: string): Promise<string[]> {
	return page.evaluate(
		(d) => (window as unknown as { __notchyMock?: NotchyMockWindow }).__notchyMock?.listFs(d) ?? [],
		dir
	);
}

/** Write a file into the virtual FS (used to mint corrupt/mismatch test files). */
export async function writeVirtualFs(page: Page, path: string, bytes: Uint8Array): Promise<void> {
	await page.evaluate(
		({ p, b }) =>
			(window as unknown as { __notchyMock?: NotchyMockWindow }).__notchyMock?.writeFs(p, new Uint8Array(b)),
		{ p: path, b: Array.from(bytes) }
	);
}

/**
 * Force the live DB to flush to IndexedDB (persist mode). Call before a
 * page.reload() so the reloaded page rehydrates the latest state. The mock's
 * execute handler does not auto-flush (export mid-transaction breaks sql.js's
 * savepoint stack), so an explicit flush is required before reload.
 */
export async function flushDb(page: Page): Promise<void> {
	await page.evaluate(
		() => (window as unknown as { __notchyMock?: NotchyMockWindow }).__notchyMock?.flushLiveDb()
	);
}

export async function rawQuery<T>(page: Page, sql: string, values?: unknown[]): Promise<T[]> {
	return page.evaluate(
		({ sql, values }) =>
			(window as unknown as { __notchyMock?: { rawQuery: (q: string, v: unknown[]) => unknown[] } }).__notchyMock?.rawQuery(sql, values ?? []),
		{ sql, values }
	) as Promise<T[]>;
}

export async function rawExecute(page: Page, sql: string, values?: unknown[]): Promise<number> {
	return page.evaluate(
		({ sql, values }) =>
			(window as unknown as { __notchyMock?: { rawExecute: (q: string, v: unknown[]) => number } }).__notchyMock?.rawExecute(sql, values ?? []),
		{ sql, values }
	) as Promise<number>;
}

export async function createMockBackup(page: Page, dir: string): Promise<string> {
	return page.evaluate(
		(dir) => (window as unknown as { __notchyMock?: { createBackup: (d: string) => string } }).__notchyMock?.createBackup(dir),
		dir
	) as Promise<string>;
}

/**
 * Clear an injected mock fault (failUpgradeBackup / failMigrationVersion), both
 * in-page and persisted to IndexedDB so the clear survives page.reload() — the
 * reload re-runs the init script with the original options.
 */
export async function clearFaults(page: Page): Promise<void> {
	await page.evaluate(
		() => (window as unknown as { __notchyMock?: NotchyMockWindow }).__notchyMock?.clearFaults()
	);
}

/** Return the path the mock opener handler recorded (null until opened). */
export async function lastOpenedPath(page: Page): Promise<string | null> {
	return page.evaluate(
		() => (window as unknown as { __notchyMock?: NotchyMockWindow }).__notchyMock?.lastOpenedPath() ?? null
	);
}

/**
 * Fixture: injects the mock before navigation. Configure via test.use:
 *   test.use({ tauriMockOptions: { seedMeta: {...} } })
 */
export const test = base.extend<{
	tauriMockPage: Page;
	// Optional: tests without tauriMockOptions run the browser fallback.
	tauriMockOptions?: TauriMockOptions;
}>({
	// Undefined by default: the mock is only injected when a test explicitly
	// opts in via test.use({ tauriMockOptions }). UI-flow specs run the browser
	// fallback (real repos, documented E2E path); DB-lifecycle specs opt in.
	tauriMockOptions: [undefined, { option: true }],
	tauriMockPage: async ({ page, tauriMockOptions }, use) => {
		if (tauriMockOptions !== undefined) await injectTauriMock(page, tauriMockOptions);
		await use(page);
	},
});

export { expect } from '@playwright/test';
