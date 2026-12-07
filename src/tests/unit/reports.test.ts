import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createTestDb } from './helpers/test-db';
import { runMigrations } from '$lib/db/migrations/runner';
import { migrations } from '$lib/db/migrations/index';
import * as reports from '$lib/db/repos/reports';
import * as catRepo from '$lib/db/repos/categories';
import type { DatabaseService } from '$lib/db';
import { ulid } from '$lib/utils/id';
import { todayIso } from '$lib/utils/date';

let db: DatabaseService;
const NOW = new Date().toISOString();

async function seedTx(kind: string, amount: number, date: string, tagId?: string) {
	await db.execute(
		`INSERT INTO transactions (id, kind, date, amount, account_id, tag_id, created_at, updated_at)
		 VALUES (?, ?, ?, ?, 'acc1', ?, ?, ?)`,
		[ulid(), kind, date, amount, tagId ?? null, NOW, NOW]
	);
}

beforeEach(async () => {
	db = createTestDb();
	await runMigrations(db, migrations);
	await db.execute(
		`INSERT INTO accounts (id, name, type, currency, created_at, updated_at) VALUES ('acc1', 'Test', 'checking', 'VND', ?, ?)`,
		[NOW, NOW]
	);
});

describe('getOverview', () => {
	it('computes income, expense, net cash flow', async () => {
		const tagId = await catRepo.createTag(db, 'Food', 'bucket_essentials');
		await seedTx('income', 10000000, '2026-05-01');
		await seedTx('expense', 3000000, '2026-05-10', tagId);
		await seedTx('refund', 500000, '2026-05-12', tagId);

		const report = await reports.getOverview(db, '2026-05');
		expect(report.total_income).toBe(10000000);
		expect(report.total_expense).toBe(2500000); // 3M - 500k refund
		expect(report.net_cash_flow).toBe(7500000);
	});

	it('excludes Adjustments-bucket transactions from totals by default', async () => {
		const tagId = await catRepo.createTag(db, 'Food', 'bucket_essentials');
		await seedTx('expense', 1000000, '2026-05-10', tagId);
		// Reconciliation expense (tagged in Adjustments bucket)
		await seedTx('expense', 500000, '2026-05-11', 'tag_reconciliation');

		const report = await reports.getOverview(db, '2026-05');
		expect(report.total_expense).toBe(1000000); // reconciliation excluded

		const reportWithAdj = await reports.getOverview(db, '2026-05', true);
		expect(reportWithAdj.total_expense).toBe(1500000); // included
	});

	it('returns spending by bucket', async () => {
		const tagId = await catRepo.createTag(db, 'Food', 'bucket_essentials');
		await seedTx('expense', 1000000, '2026-05-10', tagId);

		const report = await reports.getOverview(db, '2026-05');
		expect(report.spending_by_bucket).toHaveLength(1);
		expect(report.spending_by_bucket[0].name).toBe('Essentials');
	});
});

describe('getTrend', () => {
	it('returns monthly trend data', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-10-26T00:00:00Z'));
		try {
			await seedTx('expense', 1000000, '2026-05-10');
			await seedTx('income', 5000000, '2026-05-01');

			const trend = await reports.getTrend(db, 6);
			expect(trend).toHaveLength(6);
			const may = trend.find((t) => t.month === '2026-05');
			expect(may?.income).toBe(5000000);
			expect(may?.expense).toBe(1000000);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('getNetWorthSeries', () => {
	function fmtMonth(date: Date): string {
		return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
	}

	function midOfMonth(date: Date): string {
		return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-15`;
	}

	it('returns cumulative net worth over N months (oldest first, like native)', async () => {
		const now = new Date();
		const twoMonthsAgo = new Date(now.getFullYear(), now.getMonth() - 2, 15);
		const oneMonthAgo = new Date(now.getFullYear(), now.getMonth() - 1, 15);

		await db.execute(
			`INSERT INTO transactions (id, kind, date, amount, account_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			[ulid(), 'income', midOfMonth(twoMonthsAgo), 5000000, 'acc1', NOW, NOW]
		);
		await db.execute(
			`INSERT INTO transactions (id, kind, date, amount, account_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			[ulid(), 'income', midOfMonth(oneMonthAgo), 3000000, 'acc1', NOW, NOW]
		);

		const series = await reports.getNetWorthSeries(db, 3);
		expect(series).toHaveLength(3);
		expect(series[0].month).toBe(fmtMonth(twoMonthsAgo));
		expect(series[2].month).toBe(fmtMonth(now));
		// Cumulative: latest month should have all income
		expect(series[2].netWorth).toBe(8000000);
	});

	it('transfer between own accounts is flat (net-neutral)', async () => {
		const now = new Date();
		await db.execute(
			`INSERT INTO accounts (id, name, type, currency, created_at, updated_at) VALUES ('acc2', 'Savings', 'savings', 'VND', ?, ?)`,
			[NOW, NOW]
		);
		await db.execute(
			`INSERT INTO transactions (id, kind, date, amount, account_id, transfer_account_id, transfer_pair_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			[ulid(), 'transfer', midOfMonth(now), 1000000, 'acc1', 'acc2', 'tp1', NOW, NOW]
		);

		const series = await reports.getNetWorthSeries(db, 1);
		expect(series).toHaveLength(1);
		// Transfer: acc1 loses 1M, acc2 gains 1M, net = 0
		expect(series[0].netWorth).toBe(0);
	});

	it('excludes deleted transactions', async () => {
		const now = new Date();
		await db.execute(
			`INSERT INTO transactions (id, kind, date, amount, account_id, deleted_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			[ulid(), 'income', midOfMonth(now), 5000000, 'acc1', NOW, NOW, NOW]
		);

		const series = await reports.getNetWorthSeries(db, 1);
		expect(series).toHaveLength(1);
		expect(series[0].netWorth).toBe(0);
	});

	it('excludes soft-deleted accounts, matching the native query', async () => {
		const now = new Date();
		await db.execute(
			`INSERT INTO accounts (id, name, type, currency, created_at, updated_at, deleted_at) VALUES ('acc_archived', 'Old Account', 'checking', 'VND', ?, ?, ?)`,
			[NOW, NOW, NOW]
		);
		await db.execute(
			`INSERT INTO transactions (id, kind, date, amount, account_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			[ulid(), 'income', midOfMonth(now), 2000000, 'acc_archived', NOW, NOW]
		);

		const series = await reports.getNetWorthSeries(db, 1);
		expect(series).toHaveLength(1);
		expect(series[0].netWorth).toBe(0);
	});

	it('returns negative net worth when liabilities exceed assets', async () => {
		const now = new Date();
		await db.execute(
			`INSERT INTO accounts (id, name, type, currency, created_at, updated_at) VALUES ('acc_cc', 'Credit Card', 'credit_card', 'VND', ?, ?)`,
			[NOW, NOW]
		);
		await db.execute(
			`INSERT INTO transactions (id, kind, date, amount, account_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			[ulid(), 'expense', midOfMonth(now), 3000000, 'acc_cc', NOW, NOW]
		);

		const series = await reports.getNetWorthSeries(db, 1);
		expect(series).toHaveLength(1);
		expect(series[0].netWorth).toBe(-3000000);
	});

	it('counts only live accounts, like the native query, in one query per month', async () => {
		const now = new Date();
		const prev = new Date(now.getFullYear(), now.getMonth() - 1, 15);
		const date = midOfMonth(prev);
		for (const [id, deleted] of [['L2', null], ['D', NOW]]) {
			await db.execute(
				`INSERT INTO accounts (id, name, type, currency, created_at, updated_at, deleted_at) VALUES (?, ?, 'checking', 'VND', ?, ?, ?)`,
				[id, id, NOW, NOW, deleted]
			);
		}
		const insert = (kind: string, amount: number, account: string, transferTo: string | null) =>
			db.execute(
				`INSERT INTO transactions (id, kind, date, amount, account_id, transfer_account_id, transfer_pair_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[ulid(), kind, date, amount, account, transferTo, transferTo ? ulid() : null, NOW, NOW]
			);
		await insert('income', 1_000_000, 'acc1', null);
		await insert('transfer', 200_000, 'acc1', 'L2');
		await insert('transfer', 300_000, 'acc1', 'D');
		await insert('expense', 50_000, 'D', null);

		const querySpy = vi.spyOn(db, 'query');
		const series = await reports.getNetWorthSeries(db, 3);

		const previous = series.find((p) => p.month === fmtMonth(prev));
		expect(previous?.netWorth).toBe(700_000);
		expect(querySpy.mock.calls.length).toBeLessThanOrEqual(3);
	});

	it('returns all zeros for empty database', async () => {
		const series = await reports.getNetWorthSeries(db, 3);
		expect(series).toHaveLength(3);
		series.forEach((point) => {
			expect(point.netWorth).toBe(0);
		});
	});
});

describe('getComparison', () => {
	it('compares two months', async () => {
		const tagId = await catRepo.createTag(db, 'Food', 'bucket_essentials');
		await seedTx('expense', 1000000, '2026-04-10', tagId);
		await seedTx('expense', 1500000, '2026-05-10', tagId);

		const rows = await reports.getComparison(db, '2026-04', '2026-05');
		expect(rows).toHaveLength(1);
		expect(rows[0].month_a).toBe(1000000);
		expect(rows[0].month_b).toBe(1500000);
		expect(rows[0].change).toBe(500000);
	});
});

describe('getCategoryTrend', () => {
	function fmtMonth(date: Date): string {
		return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
	}

	it('returns per-month expense sum for one tag (oldest first, like native)', async () => {
		const tagId = await catRepo.createTag(db, 'Food', 'bucket_essentials');
		const now = new Date();
		const currentMonth = fmtMonth(now);
		const oneMonthAgo = new Date(now.getFullYear(), now.getMonth() - 1, 1);
		const twoMonthsAgo = new Date(now.getFullYear(), now.getMonth() - 2, 1);
		const month1 = fmtMonth(twoMonthsAgo);
		const month2 = fmtMonth(oneMonthAgo);

		await seedTx('expense', 1000000, `${month1}-10`, tagId);
		await seedTx('expense', 2000000, `${month2}-10`, tagId);
		await seedTx('expense', 3000000, `${currentMonth}-10`, tagId);

		const trend = await reports.getCategoryTrend(db, tagId, 3);
		expect(trend).toHaveLength(3);
		// Most recent first
		expect(trend[0].month).toBe(currentMonth);
		expect(trend[0].spent).toBe(3000000);
		expect(trend[1].month).toBe(month2);
		expect(trend[1].spent).toBe(2000000);
		expect(trend[2].month).toBe(month1);
		expect(trend[2].spent).toBe(1000000);
	});

	it('refund reduces the refund-month expense', async () => {
		const tagId = await catRepo.createTag(db, 'Food', 'bucket_essentials');
		const now = new Date();
		const monthStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

		await seedTx('expense', 3000000, `${monthStr}-10`, tagId);
		await seedTx('refund', 500000, `${monthStr}-15`, tagId);

		const trend = await reports.getCategoryTrend(db, tagId, 1);
		expect(trend).toHaveLength(1);
		expect(trend[0].month).toBe(monthStr);
		expect(trend[0].spent).toBe(2500000); // 3M - 500k refund
	});

	it('returns all zeros for empty tag', async () => {
		const tagId = await catRepo.createTag(db, 'Food', 'bucket_essentials');

		const trend = await reports.getCategoryTrend(db, tagId, 3);
		expect(trend).toHaveLength(3);
		trend.forEach((point) => {
			expect(point.spent).toBe(0);
		});
	});

	it('adjustments excluded by default', async () => {
		const tagId = await catRepo.createTag(db, 'Food', 'bucket_essentials');
		const now = new Date();
		const monthStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

		await seedTx('expense', 1000000, `${monthStr}-10`, tagId);
		await seedTx('adjustment', 500000, `${monthStr}-15`, tagId);

		const trend = await reports.getCategoryTrend(db, tagId, 1);
		expect(trend).toHaveLength(1);
		expect(trend[0].spent).toBe(1000000); // adjustment excluded
	});

	it('adjustments included when flag is true', async () => {
		const tagId = await catRepo.createTag(db, 'Food', 'bucket_essentials');
		const now = new Date();
		const monthStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

		await seedTx('expense', 1000000, `${monthStr}-10`, tagId);
		await seedTx('adjustment', 500000, `${monthStr}-15`, tagId);

		const trend = await reports.getCategoryTrend(db, tagId, 1, true);
		expect(trend).toHaveLength(1);
		expect(trend[0].spent).toBe(1500000); // 1M expense + 500k adjustment
	});
});

describe('getStackedCategorySeries', () => {
	function fmtMonth(date: Date): string {
		return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
	}

	it('returns per-month per-tag breakdown', async () => {
		const tagId1 = await catRepo.createTag(db, 'Food', 'bucket_essentials');
		const tagId2 = await catRepo.createTag(db, 'Transport', 'bucket_essentials');
		const now = new Date();
		const currentMonth = fmtMonth(now);
		const oneMonthAgo = new Date(now.getFullYear(), now.getMonth() - 1, 1);
		const month2 = fmtMonth(oneMonthAgo);

		await seedTx('expense', 1000000, `${month2}-10`, tagId1);
		await seedTx('expense', 2000000, `${month2}-15`, tagId2);
		await seedTx('expense', 3000000, `${currentMonth}-10`, tagId1);
		await seedTx('expense', 4000000, `${currentMonth}-15`, tagId2);

		const series = await reports.getStackedCategorySeries(db, 2);
		expect(series).toHaveLength(2);

		// Most recent first
		expect(series[0].month).toBe(currentMonth);
		expect(series[0].tags).toHaveLength(2);
		const foodTag = series[0].tags.find((t) => t.tagId === tagId1);
		const transportTag = series[0].tags.find((t) => t.tagId === tagId2);
		expect(foodTag?.total).toBe(3000000);
		expect(transportTag?.total).toBe(4000000);

		expect(series[1].month).toBe(month2);
		expect(series[1].tags).toHaveLength(2);
		const foodTag2 = series[1].tags.find((t) => t.tagId === tagId1);
		const transportTag2 = series[1].tags.find((t) => t.tagId === tagId2);
		expect(foodTag2?.total).toBe(1000000);
		expect(transportTag2?.total).toBe(2000000);
	});

	it('includes Uncategorised slice for null tag_id', async () => {
		const tagId = await catRepo.createTag(db, 'Food', 'bucket_essentials');
		const now = new Date();
		const monthStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

		await seedTx('expense', 1000000, `${monthStr}-10`, tagId);
		await seedTx('expense', 2000000, `${monthStr}-15`); // null tag_id

		const series = await reports.getStackedCategorySeries(db, 1);
		expect(series).toHaveLength(1);
		expect(series[0].tags).toHaveLength(2);

		const uncategorised = series[0].tags.find((t) => t.tagId === null);
		expect(uncategorised?.name).toBe('Uncategorised');
		expect(uncategorised?.total).toBe(2000000);
	});

	it('orders tags by total desc, then tag id asc with untagged first', async () => {
		const bucketId = await catRepo.createBucket(db, 'Food');
		for (const id of ['tag_a', 'tag_b', 'tag_c']) {
			await db.execute(
				`INSERT INTO category_tags (id, type_id, name, sort_order, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)`,
				[id, bucketId, id, NOW, NOW]
			);
		}
		const date = `${todayIso().slice(0, 7)}-05`;
		await seedTx('expense', 100, date, 'tag_a');
		await seedTx('expense', 300, date, 'tag_c');
		await seedTx('expense', 300, date, 'tag_b');
		await seedTx('expense', 50, date);

		const series = await reports.getStackedCategorySeries(db, 1);
		expect(series[0].tags.map((t) => t.tagId)).toEqual(['tag_b', 'tag_c', 'tag_a', null]);
	});

	it('puts the untagged slice first when its total ties a tag', async () => {
		const bucketId = await catRepo.createBucket(db, 'Food');
		await db.execute(
			`INSERT INTO category_tags (id, type_id, name, sort_order, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)`,
			['tag_a', bucketId, 'tag_a', NOW, NOW]
		);
		const date = `${todayIso().slice(0, 7)}-05`;
		await seedTx('expense', 200, date, 'tag_a');
		await seedTx('expense', 200, date);

		const series = await reports.getStackedCategorySeries(db, 1);
		expect(series[0].tags.map((t) => t.tagId)).toEqual([null, 'tag_a']);
	});

	it('returns empty tag arrays for empty database', async () => {
		const series = await reports.getStackedCategorySeries(db, 3);
		expect(series).toHaveLength(3);
		series.forEach((point) => {
			expect(point.tags).toHaveLength(0);
		});
	});

	it('refunds reduce the month total', async () => {
		const tagId = await catRepo.createTag(db, 'Food', 'bucket_essentials');
		const now = new Date();
		const monthStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

		await seedTx('expense', 3000000, `${monthStr}-10`, tagId);
		await seedTx('refund', 500000, `${monthStr}-15`, tagId);

		const series = await reports.getStackedCategorySeries(db, 1);
		expect(series).toHaveLength(1);
		expect(series[0].tags).toHaveLength(1);
		expect(series[0].tags[0].total).toBe(2500000); // 3M - 500k refund
	});

	it('adjustments excluded by default', async () => {
		const tagId = await catRepo.createTag(db, 'Food', 'bucket_essentials');
		const now = new Date();
		const monthStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

		await seedTx('expense', 1000000, `${monthStr}-10`, tagId);
		await seedTx('adjustment', 500000, `${monthStr}-15`, tagId);

		const series = await reports.getStackedCategorySeries(db, 1);
		expect(series).toHaveLength(1);
		expect(series[0].tags).toHaveLength(1);
		expect(series[0].tags[0].total).toBe(1000000); // adjustment excluded
	});

	it('adjustments included when flag is true', async () => {
		const tagId = await catRepo.createTag(db, 'Food', 'bucket_essentials');
		const now = new Date();
		const monthStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

		await seedTx('expense', 1000000, `${monthStr}-10`, tagId);
		await seedTx('adjustment', 500000, `${monthStr}-15`, tagId);

		const series = await reports.getStackedCategorySeries(db, 1, true);
		expect(series).toHaveLength(1);
		expect(series[0].tags).toHaveLength(1);
		expect(series[0].tags[0].total).toBe(1500000); // 1M expense + 500k adjustment
	});
});

describe('getYearOverYear', () => {
	it('returns 12 months comparing two years', async () => {
		await seedTx('income', 10000000, '2025-03-01');
		await seedTx('expense', 3000000, '2025-03-10');
		await seedTx('income', 12000000, '2026-03-01');
		await seedTx('expense', 4000000, '2026-03-10');

		const result = await reports.getYearOverYear(db, 2025, 2026);
		expect(result).toHaveLength(12);

		const march = result.find((p) => p.month === '03');
		expect(march?.yearAIncome).toBe(10000000);
		expect(march?.yearAExpense).toBe(3000000);
		expect(march?.yearBIncome).toBe(12000000);
		expect(march?.yearBExpense).toBe(4000000);
	});

	it('returns zeros for missing months', async () => {
		const result = await reports.getYearOverYear(db, 2025, 2026);
		expect(result).toHaveLength(12);
		result.forEach((point) => {
			expect(point.yearAIncome).toBe(0);
			expect(point.yearAExpense).toBe(0);
			expect(point.yearBIncome).toBe(0);
			expect(point.yearBExpense).toBe(0);
		});
	});

	it('refunds reduce the expense total', async () => {
		await seedTx('expense', 3000000, '2025-05-10');
		await seedTx('refund', 500000, '2025-05-15');
		await seedTx('expense', 4000000, '2026-05-10');

		const result = await reports.getYearOverYear(db, 2025, 2026);
		const may = result.find((p) => p.month === '05');
		expect(may?.yearAExpense).toBe(2500000); // 3M - 500k refund
		expect(may?.yearBExpense).toBe(4000000);
	});

	it('excludes adjustments by default', async () => {
		await seedTx('expense', 1000000, '2025-06-10');
		await seedTx('adjustment', 500000, '2025-06-15');

		const result = await reports.getYearOverYear(db, 2025, 2026);
		const june = result.find((p) => p.month === '06');
		expect(june?.yearAExpense).toBe(1000000); // adjustment excluded
	});

	it('includes adjustments when flag is true', async () => {
		await seedTx('expense', 1000000, '2025-06-10');
		await seedTx('adjustment', 500000, '2025-06-15');

		const result = await reports.getYearOverYear(db, 2025, 2026, true);
		const june = result.find((p) => p.month === '06');
		expect(june?.yearAIncome).toBe(500000); // adjustment goes to income
		expect(june?.yearAExpense).toBe(1000000); // expense unchanged
	});
});
