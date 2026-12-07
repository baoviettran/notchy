import type { MutationOptions } from '$lib/native/mutation-intent';
import type { ForecastEvaluation, ForecastMutation, ForecastMutationResult, ForecastState } from '$lib/forecast/types';
import type { DraftBaseline, DraftRecord, DraftSubmit, DraftSubmitResult, DraftWrite } from '$lib/drafts/types';
/**
 * AppDatabase — domain port interface.
 *
 * Exposes domain services only: no `execute`, no `transaction`, no raw SQL.
 * Two adapters implement this interface:
 * - `BrowserDatabaseClient` — owns sql.js; used by Vitest and Playwright E2E.
 * - `NativeDatabaseClient` — production desktop adapter over Tauri IPC.
 */
import type { DatabaseService } from './browser/service';
import type {
	AccountType,
	AccountWithBalance,
	NewAccount,
} from './browser/repos/accounts';
import type {
	TransactionKind,
	Transaction,
	NewTransaction,
	TransactionFilter,
} from './browser/repos/transactions';
import type {
	Bucket,
	Tag,
	TagDeleteInfo,
} from './browser/repos/categories';
import type { BudgetSummary, ToBudgetBreakdown } from './browser/repos/budgets';
import type {
	GoalWithProgress,
	NewGoal,
	GoalStatus,
} from './browser/repos/goals';
import type {
	CategorizeRule,
	NewCategorizeRule,
	CategorizeRuleUpdate,
} from './browser/repos/rules';
import type { DebtAccount } from './browser/repos/debts';
import type {
	Reconciliation,
	ReconcileResult,
} from './browser/repos/reconciliations';
import type {
	OverviewReport,
	TrendPoint,
	CompareRow,
	CategoryTrendPoint,
	StackedCategoryPoint,
	YearOverYearPoint,
	NetWorthPoint,
} from './browser/repos/reports';

// ---------------------------------------------------------------------------
// Re-export domain types so consumers can import from '$lib/db/client'.
// ---------------------------------------------------------------------------
export type { AccountType, AccountWithBalance, NewAccount };
export { isAssetType, isLiabilityType, isLoanType } from './browser/repos/accounts';
export type { TransactionKind, Transaction, NewTransaction, TransactionFilter };
export type { Bucket, Tag, TagDeleteInfo };
export type { BudgetSummary, ToBudgetBreakdown } from './browser/repos/budgets';
export type { GoalWithProgress, NewGoal, GoalStatus };
export type { CategorizeRule, NewCategorizeRule, CategorizeRuleUpdate };
export type { DebtAccount };
export type { Reconciliation, ReconcileResult };
export type {
	OverviewReport,
	TrendPoint,
	CompareRow,
	CategoryTrendPoint,
	StackedCategoryPoint,
	YearOverYearPoint,
	NetWorthPoint,
};

// ---------------------------------------------------------------------------
// Schedule domain types.
//
// Defined here as the port shape Tasks 8 and 10 code against. Task 6 kept them
// here (rather than in `browser/repos`) because the browser repo landed with the
// browser adapter in Task 7; it now imports them from this module.
// ---------------------------------------------------------------------------

export type ScheduleKind = 'expense' | 'income' | 'transfer';
export type ScheduleFrequency = 'weekly' | 'biweekly' | 'monthly' | 'yearly';

export interface Schedule { id: string; name: string; kind: ScheduleKind; amount: number;
	account_id: string; transfer_account_id: string | null; tag_id: string | null;
	payee: string | null; description: string | null; frequency: ScheduleFrequency;
	start_date: string; end_date: string | null; posts_transaction: number;
	next_due_date: string | null; last_posted_date: string | null; completed: number;
	enabled: number; errored_at: string | null; created_at: string; updated_at: string; }

export interface NewSchedule { name: string; kind: ScheduleKind; amount: number;
	account_id: string; transfer_account_id?: string | null; tag_id?: string | null;
	payee?: string | null; description?: string | null;
	frequency: ScheduleFrequency; start_date: string; end_date?: string | null;
	posts_transaction?: number; }

export interface ScheduleUpdate { name: string; kind: ScheduleKind; amount: number;
	account_id: string; transfer_account_id: string | null; tag_id: string | null;
	payee: string | null; description: string | null; frequency: ScheduleFrequency;
	start_date: string; end_date: string | null; posts_transaction: number; enabled: number;
	/** `null` leaves the stored due date untouched — the one field where a null
	 *  does not mean "clear". See `ScheduleUpdate` in the Rust types (Task 4) and
	 *  `firstDueOnOrAfter` (Task 1). */
	next_due_date: string | null; }

// ---------------------------------------------------------------------------
// Operation interfaces — one per domain.
// ---------------------------------------------------------------------------

export interface AccountOps {
	list(): Promise<AccountWithBalance[]>;
	get(id: string): Promise<AccountWithBalance | null>;
	getBalance(accountId: string): Promise<number>;
	getBalanceAsOf(accountId: string, date: string): Promise<number>;
	create(input: NewAccount, options?: MutationOptions): Promise<string>;
	update(id: string, patch: { name?: string; type?: AccountType; counterparty?: string | null; archived?: number }, options?: MutationOptions): Promise<void>;
	delete(id: string, options?: MutationOptions): Promise<void>;
	restore(id: string, options?: MutationOptions): Promise<void>;
}

export interface TransactionOps {
	list(filter?: TransactionFilter): Promise<Transaction[]>;
	get(id: string): Promise<Transaction | null>;
	create(input: NewTransaction, options?: MutationOptions): Promise<string>;
	createBatch(inputs: NewTransaction[], options?: MutationOptions): Promise<string[]>;
	update(id: string, patch: Partial<NewTransaction>, options?: MutationOptions): Promise<void>;
	delete(id: string, options?: MutationOptions): Promise<void>;
	restore(id: string, options?: MutationOptions): Promise<void>;
	duplicate(id: string, options?: MutationOptions): Promise<string>;
	deleteMany(ids: string[], options?: MutationOptions): Promise<void>;
	setTagMany(ids: string[], tagId: string | null, options?: MutationOptions): Promise<void>;
	setAccountMany(ids: string[], accountId: string, options?: MutationOptions): Promise<void>;
	getFrequent(sinceDate: string): Promise<FrequentTx[]>;
}

export interface FrequentTx {
	payee: string;
	tag_id: string | null;
	account_id: string;
	amount: number;
	kind: string;
	count: number;
}

export interface CategoryOps {
	listBuckets(): Promise<Bucket[]>;
	createBucket(name: string, budgetable?: number, options?: MutationOptions): Promise<string>;
	renameBucket(id: string, name: string, options?: MutationOptions): Promise<void>;
	setRolloverEnabled(id: string, enabled: boolean, options?: MutationOptions): Promise<void>;
	deleteBucket(id: string, options?: MutationOptions): Promise<void>;
	listTags(bucketId?: string): Promise<Tag[]>;
	createTag(name: string, bucketId: string, options?: MutationOptions): Promise<string>;
	renameTag(id: string, name: string, options?: MutationOptions): Promise<void>;
	moveTag(tagId: string, newBucketId: string, options?: MutationOptions): Promise<TagDeleteInfo>;
	getTagTransactionInfo(tagId: string): Promise<TagDeleteInfo>;
	deleteTag(id: string, option: 'uncategorise' | { merge_into: string }, options?: MutationOptions): Promise<void>;
}

export interface BudgetOps {
	getForMonth(month: string): Promise<BudgetSummary[]>;
	getSpentForBucket(typeId: string, month: string): Promise<number>;
	getRolledOver(typeId: string, month: string): Promise<number>;
	getToBudget(month: string): Promise<ToBudgetBreakdown>;
	setAllocation(typeId: string, month: string, allocated: number, options?: MutationOptions): Promise<void>;
	copyFromPreviousMonth(targetMonth: string, options?: MutationOptions): Promise<void>;
	hasAllocations(month: string): Promise<boolean>;
}

export interface GoalOps {
	list(): Promise<GoalWithProgress[]>;
	get(id: string): Promise<GoalWithProgress | null>;
	create(input: NewGoal, options?: MutationOptions): Promise<string>;
	update(id: string, patch: Partial<NewGoal> & { status?: GoalStatus }, options?: MutationOptions): Promise<void>;
	delete(id: string, options?: MutationOptions): Promise<void>;
	restore(id: string, options?: MutationOptions): Promise<void>;
}

export interface RuleOps {
	list(): Promise<CategorizeRule[]>;
	listAll(): Promise<CategorizeRule[]>;
	create(input: NewCategorizeRule, options?: MutationOptions): Promise<CategorizeRule>;
	update(id: string, patch: CategorizeRuleUpdate, options?: MutationOptions): Promise<CategorizeRule>;
	delete(id: string, options?: MutationOptions): Promise<void>;
	upsertLearned(payeeTerm: string, tagId: string, options?: MutationOptions): Promise<CategorizeRule>;
}

export interface MetaOps {
	get(key: string): Promise<string | null>;
	set(key: string, value: string): Promise<void>;
	delete(key: string, options?: MutationOptions): Promise<void>;
	isFirstRunComplete(): Promise<boolean>;
	setFirstRunComplete(): Promise<void>;
	getLocale(): Promise<string>;
	getCurrency(): Promise<string>;
	isTourComplete(): Promise<boolean>;
	setTourComplete(): Promise<void>;
	getDefaultQuickAccount(): Promise<string | null>;
	setDefaultQuickAccount(accountId: string): Promise<void>;
	clearDefaultQuickAccount(): Promise<void>;
}

export interface DebtOps {
	list(): Promise<{ i_owe: DebtAccount[]; owed_to_me: DebtAccount[] }>;
	writeOff(accountId: string, amount: number, tagId?: string, options?: MutationOptions): Promise<string>;
}

export interface ReconciliationOps {
	getHistory(accountId: string): Promise<Reconciliation[]>;
	reconcile(accountId: string, actualBalance: number, createAdjustment: boolean, notes?: string, options?: MutationOptions): Promise<ReconcileResult>;
}

export interface ReportOps {
	getOverview(month: string, includeAdjustments?: boolean): Promise<OverviewReport>;
	getTrend(months: number, includeAdjustments?: boolean, bucketId?: string): Promise<TrendPoint[]>;
	getComparison(monthA: string, monthB: string, includeAdjustments?: boolean): Promise<CompareRow[]>;
	getCategoryTrend(tagId: string, months: number, includeAdjustments?: boolean): Promise<CategoryTrendPoint[]>;
	getStackedCategorySeries(months: number, includeAdjustments?: boolean): Promise<StackedCategoryPoint[]>;
	getYearOverYear(yearA: number, yearB: number, includeAdjustments?: boolean): Promise<YearOverYearPoint[]>;
	getNetWorthSeries(months: number, includeAdjustments?: boolean): Promise<NetWorthPoint[]>;
}

/**
 * Backup and export operations. Both adapters publish through one crash-safe
 * path: the browser adapter over sql.js, the native adapter over Rust's
 * publication protocol. No op exposes a query handle — a caller gets a path or
 * an error, never SQL.
 */
export type { AutomaticBackupStatus } from '$lib/native/contracts.generated';
export interface BackupOps {
	automaticStatus(): Promise<import('$lib/native/contracts.generated').AutomaticBackupStatus>;
	setAutomaticEnabled(enabled: boolean, options?: MutationOptions): Promise<void>;
	checkAutomatic(): Promise<import('$lib/native/contracts.generated').AutomaticBackupStatus>;
	/**
	 * Publish a routine backup into the app's routine backup directory and
	 * resolve to its canonical path. Records `last_backup_at` only if the
	 * publication succeeded.
	 */
	create(options?: MutationOptions): Promise<string>;
	/**
	 * Write a validated copy of the live database to exactly `targetPath`.
	 *
	 * Replacement differs by adapter: the native adapter atomically replaces an
	 * existing target, while the browser adapter refuses one — `VACUUM INTO`
	 * errors on an existing file — and leaves that file untouched.
	 */
	exportSqlite(targetPath: string): Promise<void>;
	/**
	 * Write one CSV per exported table into `dir`, replacing existing files.
	 * Resolves to the written paths — one per table, including a table with no
	 * rows.
	 */
	exportCsv(dir: string): Promise<string[]>;
}

export interface SchedulePostResult { posted: number; reminder_due: boolean; capped: boolean; advanced: boolean; }

export interface ScheduleOps {
	postDue(id: string, today: string, options?: MutationOptions): Promise<SchedulePostResult>;
	list(): Promise<Schedule[]>;
	create(input: NewSchedule, options?: MutationOptions): Promise<string>;
	update(id: string, input: ScheduleUpdate, options?: MutationOptions): Promise<void>;
	remove(id: string, options?: MutationOptions): Promise<void>;
	/** Active schedules whose `next_due_date` is on or before `today`, oldest first. */
	listDue(today: string): Promise<Schedule[]>;
	markPosted(id: string, lastPostedDate: string | null, nextDueDate: string | null, completed: number, options?: MutationOptions): Promise<void>;
	markErrored(id: string, options?: MutationOptions): Promise<void>;
}

// ---------------------------------------------------------------------------
// Domain port
// ---------------------------------------------------------------------------

export interface DraftOps {
	list(): Promise<DraftRecord[]>;
	get(id: string): Promise<DraftRecord | null>;
	baseline(transactionId: string): Promise<DraftBaseline>;
	claim(id: string): Promise<DraftRecord>;
	release(id: string): Promise<void>;
	upsert(input: DraftWrite, options?: MutationOptions): Promise<DraftRecord>;
	discard(id: string, expectedRevision: number, options?: MutationOptions): Promise<void>;
	submit(input: DraftSubmit, options?: MutationOptions): Promise<DraftSubmitResult>;
}

export interface ForecastOps {
	read(): Promise<ForecastState>;
	mutate(input: ForecastMutation, options?: MutationOptions): Promise<ForecastMutationResult>;
	evaluate(includeDrafts: boolean): Promise<ForecastEvaluation>;
}

export interface AppDatabase {
	readonly drafts: DraftOps;
	readonly forecast: ForecastOps;
	readonly accounts: AccountOps;
	readonly transactions: TransactionOps;
	readonly categories: CategoryOps;
	readonly budgets: BudgetOps;
	readonly goals: GoalOps;
	readonly rules: RuleOps;
	readonly meta: MetaOps;
	readonly debts: DebtOps;
	readonly reconciliations: ReconciliationOps;
	readonly reports: ReportOps;
	readonly backup: BackupOps;
	readonly schedules: ScheduleOps;
}
