/**
 * Every hand-written domain DTO is deserialized from two places: the browser
 * adapter's SQL rows and the native adapter's Rust command results, whose TS
 * mirror is generated into `contracts.generated.ts`. `pnpm check:db-contracts`
 * only proves the generated file matches its generator, so a rename or retype on
 * either side could leave every check green while the desktop build read
 * `undefined` at runtime. Requiring each pair to be mutually assignable turns
 * that drift into a `pnpm check` failure in this file.
 *
 * `native-dto-guards.test.ts` fails when a name shared by `$lib/db/client` and
 * the generated contracts has neither a guard here nor an entry in
 * `DTO_GUARD_EXCLUSIONS`.
 */
import type {
	AccountType,
	AccountWithBalance,
	TransactionKind,
	Transaction,
	Bucket,
	Tag,
	TagDeleteInfo,
	BudgetSummary,
	ToBudgetBreakdown,
	GoalWithProgress,
	GoalStatus,
	CategorizeRule,
	DebtAccount,
	Reconciliation,
	ReconcileResult,
	OverviewReport,
	TrendPoint,
	CompareRow,
	CategoryTrendPoint,
	StackedCategoryPoint,
	YearOverYearPoint,
	NetWorthPoint,
	ScheduleKind,
	ScheduleFrequency,
	Schedule,
	ScheduleUpdate,
	SchedulePostResult,
} from '$lib/db/client';
import type {
	AccountType as GeneratedAccountType,
	AccountWithBalance as GeneratedAccountWithBalance,
	TransactionKind as GeneratedTransactionKind,
	Transaction as GeneratedTransaction,
	Bucket as GeneratedBucket,
	Tag as GeneratedTag,
	TagDeleteInfo as GeneratedTagDeleteInfo,
	BudgetSummary as GeneratedBudgetSummary,
	ToBudgetBreakdown as GeneratedToBudgetBreakdown,
	GoalWithProgress as GeneratedGoalWithProgress,
	GoalStatus as GeneratedGoalStatus,
	CategorizeRule as GeneratedCategorizeRule,
	DebtAccount as GeneratedDebtAccount,
	Reconciliation as GeneratedReconciliation,
	ReconcileResult as GeneratedReconcileResult,
	OverviewReport as GeneratedOverviewReport,
	TrendPoint as GeneratedTrendPoint,
	CompareRow as GeneratedCompareRow,
	CategoryTrendPoint as GeneratedCategoryTrendPoint,
	StackedCategoryPoint as GeneratedStackedCategoryPoint,
	YearOverYearPoint as GeneratedYearOverYearPoint,
	NetWorthPoint as GeneratedNetWorthPoint,
	ScheduleKind as GeneratedScheduleKind,
	ScheduleFrequency as GeneratedScheduleFrequency,
	Schedule as GeneratedSchedule,
	ScheduleUpdate as GeneratedScheduleUpdate,
	SchedulePostResult as GeneratedSchedulePostResult,
} from '$lib/native/contracts.generated';

export type MutuallyAssignable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

export const accountTypeIsRustShaped: MutuallyAssignable<AccountType, GeneratedAccountType> = true;
export const accountWithBalanceIsRustShaped: MutuallyAssignable<AccountWithBalance, GeneratedAccountWithBalance> = true;
export const transactionKindIsRustShaped: MutuallyAssignable<TransactionKind, GeneratedTransactionKind> = true;
export const transactionIsRustShaped: MutuallyAssignable<Transaction, GeneratedTransaction> = true;
export const bucketIsRustShaped: MutuallyAssignable<Bucket, GeneratedBucket> = true;
export const tagIsRustShaped: MutuallyAssignable<Tag, GeneratedTag> = true;
export const tagDeleteInfoIsRustShaped: MutuallyAssignable<TagDeleteInfo, GeneratedTagDeleteInfo> = true;
export const budgetSummaryIsRustShaped: MutuallyAssignable<BudgetSummary, GeneratedBudgetSummary> = true;
export const toBudgetBreakdownIsRustShaped: MutuallyAssignable<ToBudgetBreakdown, GeneratedToBudgetBreakdown> = true;
export const goalWithProgressIsRustShaped: MutuallyAssignable<GoalWithProgress, GeneratedGoalWithProgress> = true;
export const goalStatusIsRustShaped: MutuallyAssignable<GoalStatus, GeneratedGoalStatus> = true;
export const categorizeRuleIsRustShaped: MutuallyAssignable<CategorizeRule, GeneratedCategorizeRule> = true;
// Rust stores the loan type as a String; the client keeps the narrower loan union, so `type` is checked one way only.
export const debtAccountIsRustShaped: MutuallyAssignable<
	Omit<DebtAccount, 'type'>,
	Omit<GeneratedDebtAccount, 'type'>
> = true;
export const debtAccountTypeFitsRust: DebtAccount['type'] extends GeneratedDebtAccount['type'] ? true : false = true;
export const reconciliationIsRustShaped: MutuallyAssignable<Reconciliation, GeneratedReconciliation> = true;
export const reconcileResultIsRustShaped: MutuallyAssignable<ReconcileResult, GeneratedReconcileResult> = true;
export const overviewReportIsRustShaped: MutuallyAssignable<OverviewReport, GeneratedOverviewReport> = true;
export const trendPointIsRustShaped: MutuallyAssignable<TrendPoint, GeneratedTrendPoint> = true;
export const compareRowIsRustShaped: MutuallyAssignable<CompareRow, GeneratedCompareRow> = true;
export const categoryTrendPointIsRustShaped: MutuallyAssignable<CategoryTrendPoint, GeneratedCategoryTrendPoint> = true;
export const stackedCategoryPointIsRustShaped: MutuallyAssignable<StackedCategoryPoint, GeneratedStackedCategoryPoint> = true;
export const yearOverYearPointIsRustShaped: MutuallyAssignable<YearOverYearPoint, GeneratedYearOverYearPoint> = true;
export const netWorthPointIsRustShaped: MutuallyAssignable<NetWorthPoint, GeneratedNetWorthPoint> = true;
export const scheduleKindIsRustShaped: MutuallyAssignable<ScheduleKind, GeneratedScheduleKind> = true;
export const scheduleFrequencyIsRustShaped: MutuallyAssignable<ScheduleFrequency, GeneratedScheduleFrequency> = true;
export const scheduleIsRustShaped: MutuallyAssignable<Schedule, GeneratedSchedule> = true;
export const scheduleUpdateIsRustShaped: MutuallyAssignable<ScheduleUpdate, GeneratedScheduleUpdate> = true;
export const schedulePostResultIsRustShaped: MutuallyAssignable<SchedulePostResult, GeneratedSchedulePostResult> = true;

export const DTO_GUARD_EXCLUSIONS: Record<string, string> = {
	AutomaticBackupStatus:
		're-exported directly from contracts.generated.ts, so both names are the same declaration',
	NewAccount:
		'ts-rs emits required `T | null` keys while the client input makes them optional (counterparty, initial_balance, initial_balance_date); serde accepts omitted Option fields',
	NewTransaction:
		'ts-rs emits required `T | null` keys while the client input makes them optional (transfer_account_id, refund_of_id, tag_id, payee, description); serde accepts omitted Option fields',
	TransactionFilter:
		'ts-rs emits required `T | null` keys while the client filter makes every column optional (account_id, kind, tag_id, payee, date_from, date_to, query, limit, offset); serde accepts omitted Option fields',
	NewSchedule:
		'ts-rs emits required `T | null` keys while the client input makes them optional (transfer_account_id, tag_id, payee, description, end_date, posts_transaction); serde accepts omitted Option fields',
};
