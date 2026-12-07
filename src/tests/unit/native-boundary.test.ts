/**
 * Native DB boundary contract test.
 *
 * Locks the live-desktop seam: `NativeDatabaseClient` -> Rust `#[tauri::command]`.
 * Every op's command NAME must match the registered Rust surface
 * (`src-tauri/src/lib.rs` `generate_handler!`), its ARG KEYS must be the
 * camelCase form the IPC layer snake_cases to the Rust params, and returned
 * values must deserialize to the documented domain types.
 *
 * Before this test, the only coverage of `db/native/client.ts` was that invoke
 * errors propagate (`native-client.test.ts`). This is the first assertion that
 * a correct operation is issued with the right command and argument shape.
 *
 * The mock substitutes for Tauri's IPC bridge: `invoke(cmd, args)` records the
 * pair and returns a per-command fixture. It does NOT exercise the real Rust
 * side (the Rust commands keep their `cargo test` coverage in CI / `pnpm tauri
 * dev`). This is the approved JS-side substitute for real-native smoke.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { NewAccount, NewTransaction, NewGoal, NewCategorizeRule, ScheduleUpdate } from '$lib/db/client';
import type { DraftSubmit, DraftWrite } from '$lib/drafts/types';

// Hoisted so the module mock can reference it before `@tauri-apps/api/core`
// is imported by client.ts.
const { invokeMock, calls } = vi.hoisted(() => {
	const calls: Array<{ command: string; args?: unknown }> = [];
	// Plain JSON fixtures keyed by registered Rust command name.
	const FIXTURES: Record<string, unknown> = {
		account_list: [
			{
				id: 'acct1',
				name: 'Cash',
				type: 'cash',
				counterparty: null,
				currency: 'VND',
				archived: 0,
				created_at: '2026-01-01T00:00:00Z',
				updated_at: '2026-01-01T00:00:00Z',
				balance: 0,
			},
		],
		account_get_balance: 50000,
		transaction_create: 'txn1',
		category_list_buckets: [],
		budget_get_for_month: [],
		goal_list: [],
		rule_list: [],
		meta_get: 'vi',
		debt_list: { i_owe: [], owed_to_me: [] },
		reconciliation_get_history: [],
		report_get_overview: {},
		database_status: { lifecycle: 'ready' },

		// Every command the sweep invokes must appear here — an absent entry
		// throws, so it cannot decay to `null` silently. The brief's rule for
		// the entries below: use the real shape where this file asserts one, and
		// an explicit `null` where it does not.
		//
		// Return value not asserted here — the Rust domain tests own behavior.
		// A `null` below is a decision, not a default: nobody in this file reads
		// the result, so a test that starts reading it must say what shape it
		// expects instead of inheriting null.
		transaction_delete: null,
		transaction_restore: null,

		// Transactions
		transaction_get: null,
		transaction_list: null,
		transaction_create_batch: null,
		transaction_update: null,
		transaction_duplicate: null,
		transaction_frequent: [],

		// Accounts
		account_get: null,
		account_create: null,
		account_update: null,
		account_delete: null,
		account_restore: null,
		account_get_balance_as_of: null,

		// Categories
		category_create_bucket: null,
		category_rename_bucket: null,
		category_set_rollover_enabled: null,
		category_delete_bucket: null,
		category_list_tags: null,
		category_create_tag: null,
		category_rename_tag: null,
		category_move_tag: null,
		category_get_tag_transaction_info: null,
		category_delete_tag: null,

		// Budgets
		budget_get_spent_for_bucket: null,
		budget_get_rolled_over: null,
		budget_get_to_budget: { income: 0, carried_forward: 0, last_month_overspent: 0,
			assigned: 0, to_budget: 0, overassigned: 0 },
		budget_set_allocation: null,
		budget_copy_from_previous_month: null,
		budget_has_allocations: null,

		// Goals
		goal_get: null,
		goal_create: null,
		goal_update: null,
		goal_delete: null,
		goal_restore: null,

		// Rules
		rule_list_all: null,
		rule_create: null,
		rule_update: null,
		rule_delete: null,
		rule_upsert_learned: null,

		// Meta
		meta_set: null,
		meta_delete: null,
		meta_is_first_run_complete: null,
		meta_get_locale: null,
		meta_get_currency: null,
		meta_is_tour_complete: null,
		meta_set_tour_complete: null,
		meta_set_first_run_complete: null,
		meta_get_default_quick_account: null,
		meta_set_default_quick_account: null,
		meta_clear_default_quick_account: null,

		// Debts / reconciliations / reports
		debt_write_off: null,
		reconciliation_reconcile: null,
		report_get_trend: null,
		report_get_comparison: null,
		report_get_category_trend: null,
		report_get_stacked_category_series: null,
		report_get_year_over_year: null,
		report_get_net_worth_series: null,

		// Lifecycle
		database_retry: null,

		// Ported to Rust by Tasks 9-11 (C1).
		transaction_delete_many: null,
		transaction_set_tag_many: null,
		transaction_set_account_many: null,

		// Backup
		backup_automatic_status: { enabled: true, contentRevision: 1, backedUpRevision: 0, lastSuccessAt: null, lastSuccessDate: null, nextEligibleDate: null, warning: null, pruneWarning: null },
		backup_automatic_check: { enabled: true, contentRevision: 1, backedUpRevision: 1, lastSuccessAt: '2026-10-28T10:00:00Z', lastSuccessDate: '2026-10-28', nextEligibleDate: '2026-10-29', warning: null, pruneWarning: null },
		backup_automatic_set_enabled: null,
		backup_create: '/data/backups/notchy-backup-v6-0.2.1-01M3CGSB1ASS5VDMKWMHXE4HVJ.sqlite',
		backup_export_sqlite: null,
		backup_export_csv: ['/data/export/accounts.csv'],

		// Drafts
		draft_list: [],
		draft_get: null,
		draft_baseline: null,
		draft_claim: null,
		draft_release: null,
		draft_upsert: null,
		draft_discard: null,
		draft_submit: null,
		forecast_read: null,
		forecast_mutate: null,
		forecast_evaluate: null,

		// Schedules
		schedule_list: [{ id: 'sch1', name: 'Rent', kind: 'expense', amount: 5000000,
			account_id: 'acct1', transfer_account_id: null, tag_id: null, payee: 'Landlord',
			description: null, frequency: 'monthly', start_date: '2026-01-31', end_date: null,
			posts_transaction: 1, next_due_date: '2026-01-31', last_posted_date: null,
			completed: 0, enabled: 1, errored_at: null, created_at: 'x', updated_at: 'x' }],
		schedule_create: 'sch1',
		schedule_update: null,
		schedule_delete: null,
		schedule_list_due: [],
        schedule_post_due: {posted:0,reminder_due:false,capped:false,advanced:false},
		schedule_mark_posted: null,
		schedule_mark_errored: null,
	};

	const invokeMock = vi.fn(async (command: string, args?: unknown) => {
		calls.push({ command, args });
		// An unknown command must fail, not degrade to null. A command with no
		// fixture is a decision someone has to make explicitly: either it needs
		// a real shape, or its return value is not asserted here and the entry
		// says so with an explicit `null`.
		if (!Object.prototype.hasOwnProperty.call(FIXTURES, command)) {
			throw new Error(`no fixture declared for command: ${command}`);
		}
		return FIXTURES[command];
	});

	return { invokeMock, calls };
});

vi.mock('@tauri-apps/api/core', () => ({
	invoke: invokeMock,
}));

import { invoke } from '@tauri-apps/api/core';
import { NativeDatabaseClient } from '$lib/db/native/client';
import { createSessionInvoker, type SessionInvoker } from '$lib/profiles/session';
import {
	expectedArgKeys,
	invokeSites,
	loadCommandSurface,
} from './helpers/rust-command-surface';

function lastCall() {
	return calls[calls.length - 1];
}

// The Rust surface is the authority. Parsed once: it throws if the tree is
// unreadable, so a broken parse fails the suite rather than emptying it.
const surface = loadCommandSurface();

beforeEach(() => {
	calls.length = 0;
});

afterEach(() => {
	calls.length = 0;
});

describe('NativeDatabaseClient: command-name mapping (vs src-tauri/src/lib.rs)', () => {
	const client = new NativeDatabaseClient();

	it('accounts: getBalance issues account_get_balance', async () => {
		await client.accounts.getBalance('acc1');
		expect(lastCall().command).toBe('account_get_balance');
	});

	it('transactions: create issues transaction_create', async () => {
		await client.transactions.create({
			kind: 'expense',
			date: '2026-01-15',
			amount: 50000,
			account_id: 'acc1',
		});
		expect(lastCall().command).toBe('transaction_create');
	});

	it('categories: listBuckets issues category_list_buckets', async () => {
		await client.categories.listBuckets();
		expect(lastCall().command).toBe('category_list_buckets');
	});

	it('budgets: getForMonth issues budget_get_for_month', async () => {
		await client.budgets.getForMonth('2026-01');
		expect(lastCall().command).toBe('budget_get_for_month');
	});

	it('goals: list issues goal_list', async () => {
		await client.goals.list();
		expect(lastCall().command).toBe('goal_list');
	});

	it('rules: list issues rule_list', async () => {
		await client.rules.list();
		expect(lastCall().command).toBe('rule_list');
	});

	it('meta: get issues meta_get', async () => {
		await client.meta.get('locale');
		expect(lastCall().command).toBe('meta_get');
	});

	it('debts: list issues debt_list', async () => {
		await client.debts.list();
		expect(lastCall().command).toBe('debt_list');
	});

	it('reconciliations: getHistory issues reconciliation_get_history', async () => {
		await client.reconciliations.getHistory('acc1');
		expect(lastCall().command).toBe('reconciliation_get_history');
	});

	it('reports: getOverview issues report_get_overview', async () => {
		await client.reports.getOverview('2026-01');
		expect(lastCall().command).toBe('report_get_overview');
	});
});

describe('NativeDatabaseClient: serialization seam (camelCase keys -> snake_case Rust params)', () => {
	const client = new NativeDatabaseClient();

	// The suspected live bug from the inventory: JS passes `accountId` but the
	// Rust command takes `account_id`. Tauri v2 IPC converts camelCase invoke
	// keys to snake_case command args by default, so this is GREEN — the client
	// correctly sends `accountId`, which Tauri renames to `account_id`. A
	// regression here (key renamed to snake_case in JS, or a key typo) would
	// make every affected op fail arg deserialization in the real app.
	it('account_get_balance sends the camelCase accountId key', async () => {
		await client.accounts.getBalance('acc1');
		expect(lastCall().args).toMatchObject({ accountId: 'acc1' });
	});

	it('budget_get_spent_for_bucket sends typeId + month (-> type_id, month)', async () => {
		await client.budgets.getSpentForBucket('bucketType1', '2026-01');
		expect(lastCall().args).toMatchObject({ typeId: 'bucketType1', month: '2026-01' });
	});

	it('debt_write_off sends accountId + amount + tagId (-> account_id, amount, tag_id)', async () => {
		await client.debts.writeOff('acc1', 10000, 'tag1');
		expect(lastCall().args).toMatchObject({ accountId: 'acc1', amount: 10000, tagId: 'tag1' });
	});

	it('reconciliation_reconcile sends createAdjustment (-> create_adjustment)', async () => {
		await client.reconciliations.reconcile('acc1', 5000, true);
		expect(lastCall().args).toMatchObject({
			accountId: 'acc1',
			actualBalance: 5000,
			createAdjustment: true,
			notes: null,
		});
	});

	it('goal_create sends goalType/targetAmount/... (-> goal_type/target_amount/...)', async () => {
		await client.goals.create({
			name: 'Runway',
			type: 'savings', // GoalType: "savings" | "debt_payoff" | "net_worth"
			target_amount: 10000000,
			target_date: '2027-12-31', // target_date is a required string on create
			starting_amount: 0,
			show_on_dashboard: 1,
		});
		expect(lastCall().args).toMatchObject({
			name: 'Runway',
			goalType: 'savings',
			targetAmount: 10000000,
			targetDate: '2027-12-31',
			startingAmount: 0,
			showOnDashboard: 1,
		});
	});

	it('transaction_list forwards the filter object unchanged (no per-key rename needed)', async () => {
		const filter = { account_id: 'acc1', limit: 20, offset: 0 };
		await client.transactions.list(filter);
		expect(lastCall().args).toMatchObject({ filter });
	});

	it('schedule_create forwards the input object unchanged', async () => {
		await client.schedules.create({
			name: 'Rent', kind: 'expense', amount: 5000000, account_id: 'acct1',
			frequency: 'monthly', start_date: '2026-01-31',
		});
		expect(lastCall().args).toMatchObject({
			input: { name: 'Rent', kind: 'expense', amount: 5000000, account_id: 'acct1',
				frequency: 'monthly', start_date: '2026-01-31' },
		});
	});

	it('schedule_mark_posted uses camelCase argument keys', async () => {
		await client.schedules.markPosted('sch1', '2026-01-31', '2026-02-28', 0);
		expect(lastCall().args).toMatchObject({
			id: 'sch1', lastPostedDate: '2026-01-31', nextDueDate: '2026-02-28', completed: 0,
		});
	});
});

describe('NativeDatabaseClient: result shaping', () => {
	const client = new NativeDatabaseClient();

	it('accounts.list resolves to the deserialized AccountWithBalance[]', async () => {
		const accounts = await client.accounts.list();
		expect(Array.isArray(accounts)).toBe(true);
		expect(accounts[0]).toMatchObject({
			id: 'acct1',
			name: 'Cash',
			balance: 0,
		});
	});

	it('transaction.create resolves to the created id string', async () => {
		const id = await client.transactions.create({
			kind: 'expense',
			date: '2026-01-15',
			amount: 50000,
			account_id: 'acc1',
		});
		expect(id).toBe('txn1');
	});

	it('account_get_balance resolves to the numeric balance', async () => {
		const balance = await client.accounts.getBalance('acc1');
		expect(balance).toBe(50000);
	});

	it('meta.get resolves the raw stored string value', async () => {
		const locale = await client.meta.get('locale');
		expect(locale).toBe('vi');
	});
});

describe('NativeDatabaseClient: mutation idempotency contract', () => {
 it('preserves explicit operation ids across command attempts', async () => {
  const client=new NativeDatabaseClient();
  const input={kind:'expense' as const,date:'2026-01-15',amount:50000,account_id:'acc1'};
  const options={operationId:'01ARZ3NDEKTSV4RRFFQ69G5FAV'};
  await client.transactions.create(input,options);
  expect(lastCall().args).toEqual({input,operationId:options.operationId});
  await client.transactions.create(input,options);
  expect(lastCall().args).toEqual({input,operationId:options.operationId});
 });
});

describe('NativeDatabaseClient: full surface sweep (command name + camelCase arg key set)', () => {
	// Task 5 Step 3 response: the boundary test originally asserted ~10 ops, so
	// db/native/client.ts scored 23.53% total mutation / 54.37% covered, with 135
	// surviving mutants because the rest of the ~70-command surface was never
	// exercised. This sweep invokes every op and locks (a) the REGISTERED snake_case
	// command name and (b) the camelCase arg-KEY SET sent over the IPC seam. A
	// command-string mutant or an arg-key rename mutant now kills a test.
	//
	// The sweep asserts shape, not values: create/update inputs are cast minimal
	// literals because the ops pass the payload through untouched (no runtime
	// validation on the JS side). Precise multi-field assertions for the complex
	// creates are covered by the dedicated tests above.

	interface Row {
		label: string;
		run: () => Promise<unknown>;
		command: string;
	}

	const testSession = { profileId: 'profile-a', generation: 'generation-1' };
	const client = new NativeDatabaseClient(createSessionInvoker(testSession, invokeMock as unknown as SessionInvoker));

	const rows: Row[] = [
		// Lifecycle (module fns)

		// Accounts
		{ label: 'accounts.list', run: () => client.accounts.list(), command: 'account_list' },
		{ label: 'accounts.get', run: () => client.accounts.get('acc1'), command: 'account_get' },
		{ label: 'accounts.getBalanceAsOf', run: () => client.accounts.getBalanceAsOf('acc1', '2026-01-15'), command: 'account_get_balance_as_of' },
		{ label: 'accounts.create', run: () => client.accounts.create({ name: 'Cash', type: 'cash', currency: 'VND' } as NewAccount), command: 'account_create' },
		{ label: 'accounts.update', run: () => client.accounts.update('acc1', { name: 'Wallet' }), command: 'account_update' },
		{ label: 'accounts.delete', run: () => client.accounts.delete('acc1'), command: 'account_delete' },
		{ label: 'accounts.restore', run: () => client.accounts.restore('acc1'), command: 'account_restore' },

		// Transactions
		{ label: 'transactions.list', run: () => client.transactions.list(), command: 'transaction_list' },
		{ label: 'transactions.get', run: () => client.transactions.get('tx1'), command: 'transaction_get' },
		{ label: 'transactions.createBatch', run: () => client.transactions.createBatch([{ kind: 'expense', date: '2026-01-15', amount: 50000, account_id: 'acc1' } as NewTransaction]), command: 'transaction_create_batch' },
		{ label: 'transactions.update', run: () => client.transactions.update('tx1', { amount: 60000 }), command: 'transaction_update' },
		{ label: 'transactions.delete', run: () => client.transactions.delete('tx1'), command: 'transaction_delete' },
		{ label: 'transactions.restore', run: () => client.transactions.restore('tx1'), command: 'transaction_restore' },
		{ label: 'transactions.duplicate', run: () => client.transactions.duplicate('tx1'), command: 'transaction_duplicate' },
		{ label: 'transactions.deleteMany', run: () => client.transactions.deleteMany(['tx1', 'tx2']), command: 'transaction_delete_many' },
		{ label: 'transactions.setTagMany', run: () => client.transactions.setTagMany(['tx1'], 'tag1'), command: 'transaction_set_tag_many' },
		{ label: 'transactions.setAccountMany', run: () => client.transactions.setAccountMany(['tx1'], 'acc1'), command: 'transaction_set_account_many' },
		{ label: 'transactions.getFrequent', run: () => client.transactions.getFrequent('2026-01-01'), command: 'transaction_frequent' },

		// Categories
		{ label: 'categories.listBuckets', run: () => client.categories.listBuckets(), command: 'category_list_buckets' },
		{ label: 'categories.createBucket', run: () => client.categories.createBucket('Food'), command: 'category_create_bucket' },
		{ label: 'categories.renameBucket', run: () => client.categories.renameBucket('b1', 'Food'), command: 'category_rename_bucket' },
		{ label: 'categories.setRolloverEnabled', run: () => client.categories.setRolloverEnabled('b1', false), command: 'category_set_rollover_enabled' },
		{ label: 'categories.deleteBucket', run: () => client.categories.deleteBucket('b1'), command: 'category_delete_bucket' },
		{ label: 'categories.listTags', run: () => client.categories.listTags('b1'), command: 'category_list_tags' },
		{ label: 'categories.createTag', run: () => client.categories.createTag('Salary', 'b1'), command: 'category_create_tag' },
		{ label: 'categories.renameTag', run: () => client.categories.renameTag('t1', 'Wages'), command: 'category_rename_tag' },
		{ label: 'categories.moveTag', run: () => client.categories.moveTag('t1', 'b2'), command: 'category_move_tag' },
		{ label: 'categories.getTagTransactionInfo', run: () => client.categories.getTagTransactionInfo('t1'), command: 'category_get_tag_transaction_info' },
		{ label: 'categories.deleteTag', run: () => client.categories.deleteTag('t1', 'uncategorise'), command: 'category_delete_tag' },

		// Budgets
		{ label: 'budgets.getRolledOver', run: () => client.budgets.getRolledOver('bt1', '2026-01'), command: 'budget_get_rolled_over' },
		{ label: 'budgets.getToBudget', run: () => client.budgets.getToBudget('2026-01'), command: 'budget_get_to_budget' },
		{ label: 'budgets.setAllocation', run: () => client.budgets.setAllocation('bt1', '2026-01', 100000), command: 'budget_set_allocation' },
		{ label: 'budgets.copyFromPreviousMonth', run: () => client.budgets.copyFromPreviousMonth('2026-02'), command: 'budget_copy_from_previous_month' },
		{ label: 'budgets.hasAllocations', run: () => client.budgets.hasAllocations('2026-01'), command: 'budget_has_allocations' },

		// Goals
		{ label: 'goals.get', run: () => client.goals.get('g1'), command: 'goal_get' },
		{ label: 'goals.create', run: () => client.goals.create({ name: 'Runway', type: 'savings', target_amount: 10000000, target_date: '2027-12-31' } as NewGoal), command: 'goal_create' },
		{ label: 'goals.update', run: () => client.goals.update('g1', { status: 'active' }), command: 'goal_update' },
		{ label: 'goals.delete', run: () => client.goals.delete('g1'), command: 'goal_delete' },
		{ label: 'goals.restore', run: () => client.goals.restore('g1'), command: 'goal_restore' },

		// Rules
		{ label: 'rules.listAll', run: () => client.rules.listAll(), command: 'rule_list_all' },
		{ label: 'rules.create', run: () => client.rules.create({ payee_term: 'walmart', match_mode: 'substring', tag_id: 't1', source: 'manual' } as unknown as NewCategorizeRule), command: 'rule_create' },
		{ label: 'rules.update', run: () => client.rules.update('r1', { enabled: 0 }), command: 'rule_update' },
		{ label: 'rules.delete', run: () => client.rules.delete('r1'), command: 'rule_delete' },
		{ label: 'rules.upsertLearned', run: () => client.rules.upsertLearned('walmart', 't1'), command: 'rule_upsert_learned' },

		// Meta
		{ label: 'meta.set', run: () => client.meta.set('locale', 'vi'), command: 'meta_set' },
		{ label: 'meta.delete', run: () => client.meta.delete('locale'), command: 'meta_delete' },
		{ label: 'meta.isFirstRunComplete', run: () => client.meta.isFirstRunComplete(), command: 'meta_is_first_run_complete' },
		{ label: 'meta.getLocale', run: () => client.meta.getLocale(), command: 'meta_get_locale' },
		{ label: 'meta.getCurrency', run: () => client.meta.getCurrency(), command: 'meta_get_currency' },
		{ label: 'meta.isTourComplete', run: () => client.meta.isTourComplete(), command: 'meta_is_tour_complete' },
		{ label: 'meta.setTourComplete', run: () => client.meta.setTourComplete(), command: 'meta_set_tour_complete' },
		{ label: 'meta.setFirstRunComplete', run: () => client.meta.setFirstRunComplete(), command: 'meta_set_first_run_complete' },
		{ label: 'meta.getDefaultQuickAccount', run: () => client.meta.getDefaultQuickAccount(), command: 'meta_get_default_quick_account' },
		{ label: 'meta.setDefaultQuickAccount', run: () => client.meta.setDefaultQuickAccount('acc1'), command: 'meta_set_default_quick_account' },
		{ label: 'meta.clearDefaultQuickAccount', run: () => client.meta.clearDefaultQuickAccount(), command: 'meta_clear_default_quick_account' },

		// Debts
		{ label: 'debts.writeOff', run: () => client.debts.writeOff('acc1', 10000, 'tag1'), command: 'debt_write_off' },

		// Reconciliations
		{ label: 'reconciliations.reconcile', run: () => client.reconciliations.reconcile('acc1', 5000, true, 'note'), command: 'reconciliation_reconcile' },

		// Reports
		{ label: 'reports.getTrend', run: () => client.reports.getTrend(12), command: 'report_get_trend' },
		{ label: 'reports.getComparison', run: () => client.reports.getComparison('2026-01', '2026-02'), command: 'report_get_comparison' },
		{ label: 'reports.getCategoryTrend', run: () => client.reports.getCategoryTrend('t1', 12), command: 'report_get_category_trend' },
		{ label: 'reports.getStackedCategorySeries', run: () => client.reports.getStackedCategorySeries(12), command: 'report_get_stacked_category_series' },
		{ label: 'reports.getYearOverYear', run: () => client.reports.getYearOverYear(2025, 2026), command: 'report_get_year_over_year' },
		{ label: 'reports.getNetWorthSeries', run: () => client.reports.getNetWorthSeries(12), command: 'report_get_net_worth_series' },

		// Backup
		{ label: 'backup.automaticStatus', run: () => client.backup.automaticStatus(), command: 'backup_automatic_status' },
		{ label: 'backup.setAutomaticEnabled', run: () => client.backup.setAutomaticEnabled(false), command: 'backup_automatic_set_enabled' },
		{ label: 'backup.checkAutomatic', run: () => client.backup.checkAutomatic(), command: 'backup_automatic_check' },
		{ label: 'backup.create', run: () => client.backup.create(), command: 'backup_create' },
		{
			label: 'backup.exportSqlite',
			run: () => client.backup.exportSqlite('/tmp/x.sqlite'),
			command: 'backup_export_sqlite'
		},
		{
			label: 'backup.exportCsv',
			run: () => client.backup.exportCsv('/tmp/export'),
			command: 'backup_export_csv'
		},

		// Drafts
		{ label: 'drafts.list', run: () => client.drafts.list(), command: 'draft_list' },
		{ label: 'drafts.get', run: () => client.drafts.get('draft1'), command: 'draft_get' },
		{ label: 'drafts.baseline', run: () => client.drafts.baseline('tx1'), command: 'draft_baseline' },
		{ label: 'drafts.claim', run: () => client.drafts.claim('draft1'), command: 'draft_claim' },
		{ label: 'drafts.release', run: () => client.drafts.release('draft1'), command: 'draft_release' },
		{ label: 'drafts.upsert', run: () => client.drafts.upsert({ id: 'draft1', expectedRevision: 0, payload: {} } as DraftWrite), command: 'draft_upsert' },
		{ label: 'drafts.discard', run: () => client.drafts.discard('draft1', 1), command: 'draft_discard' },
		{ label: 'drafts.submit', run: () => client.drafts.submit({ id: 'draft1', expectedRevision: 1, baseTransaction: null, transaction: {} as DraftSubmit['transaction'] }), command: 'draft_submit' },

		// Forecast
		{ label: 'forecast.read', run: () => client.forecast.read(), command: 'forecast_read' },
		{ label: 'forecast.mutate', run: () => client.forecast.mutate({ expectedRevision: 0, kind: 'cancel-obligation', payload: { id: 'bill1' } }), command: 'forecast_mutate' },
		{ label: 'forecast.evaluate', run: () => client.forecast.evaluate(false), command: 'forecast_evaluate' },

		// Schedules
		{label:'schedules.postDue',run:()=>client.schedules.postDue('sch1','2026-01-01'),command:'schedule_post_due'},
        { label: 'schedules.list', run: () => client.schedules.list(), command: 'schedule_list' },
		{ label: 'schedules.create', run: () => client.schedules.create({ name: 'Rent', kind: 'expense', amount: 5000000, account_id: 'acct1', frequency: 'monthly', start_date: '2026-01-31' }), command: 'schedule_create' },
		{ label: 'schedules.update', run: () => client.schedules.update('sch1', { name: 'Rent', kind: 'expense', amount: 5000000, account_id: 'acct1', frequency: 'monthly', start_date: '2026-01-31', enabled: 1, next_due_date: null } as ScheduleUpdate), command: 'schedule_update' },
		{ label: 'schedules.remove', run: () => client.schedules.remove('sch1'), command: 'schedule_delete' },
		{ label: 'schedules.listDue', run: () => client.schedules.listDue('2026-01-31'), command: 'schedule_list_due' },
		{ label: 'schedules.markPosted', run: () => client.schedules.markPosted('sch1', '2026-01-31', '2026-02-28', 0), command: 'schedule_mark_posted' },
		{ label: 'schedules.markErrored', run: () => client.schedules.markErrored('sch1'), command: 'schedule_mark_errored' },
	];

	// `[label, command, run]` — the command comes second so the title's second
	// `%s` renders the command NAME, not the arrow function.
	it.each(rows.map((r) => [r.label, r.command, r.run] as const))(
		'%s issues the registered %s command with the camelCase arg keys Rust declares',
		async (_label, command, run) => {
			calls.length = 0;
			await run();

			expect(lastCall().command).toBe(command);
			expect(surface.registered).toContain(command);

			const actualKeys = lastCall().args
				? Object.keys(lastCall().args as object).sort()
				: [];
			expect(actualKeys).toEqual(expectedArgKeys(surface, command).sort());
		}
	);
});

describe('NativeDatabaseClient: every production invoke() site names a registered command', () => {
	// Gate 1's inverse direction (spec §3: "every invoked command is registered").
	// The sweep above is driven by a hand-written `rows` table, so it can only
	// catch a command it already lists; the client invokes commands the table has
	// no row for (the reviewer found 12). This reads the call sites themselves —
	// de-registering `database_initialize`, which the client really invokes at
	// `db/native/client.ts:78`, fails here instead of leaving the suite green.
	it('resolves every invoke() call site in src/ to a command in generate_handler!', () => {
		const sites = invokeSites();

		// Non-vacuity (spec §8: a scan that returns an empty set and is read as a
		// negative). The floor is coarse on purpose — 78 sites when this landed —
		// because its only job is to fail when the walk or the parse degrades, not
		// to pin the exact surface size.
		expect(sites.length).toBeGreaterThanOrEqual(60);

		const unregistered = sites
			.filter((site) => !surface.registered.includes(site.command))
			.map((site) => `${site.command} invoked at ${site.file}:${site.line}`);

		expect(unregistered).toEqual([]);
	});
});