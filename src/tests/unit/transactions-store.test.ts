import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock paraglide messages — return distinct markers so we can prove
// the store calls m.*() instead of using hardcoded English strings.
vi.mock('$lib/paraglide/messages', () => ({
	transactions_deleted_toast: () => 'DELETED_I18N',
	transactions_undo: () => 'UNDO_I18N',
	transactions_restored_toast: () => 'RESTORED_I18N'
}));

// Mock getDb — the store calls getDb().transactions.*
vi.mock('$lib/db', () => ({
	getDb: vi.fn()
}));

// Mock mapError
vi.mock('$lib/utils/errors', () => ({
	mapError: vi.fn(() => 'Something went wrong')
}));

// Import mocks and the store module
import { getDb } from '$lib/db';
import { transactions } from '$lib/stores/transactions.svelte';
import { toast } from '$lib/stores/toast.svelte';
import { todayIso } from '$lib/utils/date';
import { makeTestClient } from './helpers/test-database-client';

describe('TransactionsStore.load merge behavior', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('reuses previous row objects for unchanged rows after a reload', async () => {
		const rowA = { id: 'a', kind: 'expense', amount: 1, date: '2026-01-01', payee: 'A' };
		const rowB = { id: 'b', kind: 'income', amount: 2, date: '2026-01-02', payee: 'B' };

		const db = {
			transactions: {
				list: vi.fn()
					.mockResolvedValueOnce([rowA, rowB])
					// rowB comes back as a fresh object with identical fields —
					// the store must still hand the previous object to consumers.
					.mockResolvedValueOnce([{ ...rowA, amount: 9 }, { ...rowB }])
			}
		};
		(getDb as ReturnType<typeof vi.fn>).mockReturnValue(db);

		await transactions.load();
		const first = transactions.items;
		await transactions.load();
		const second = transactions.items;

		expect(second[0]).not.toBe(first[0]);
		expect(second[0].amount).toBe(9);
		expect(second[1]).toBe(first[1]);
	});

	it('replaces the row object when its fields change after a reload', async () => {
		const rowA = { id: 'a', kind: 'expense', amount: 1, date: '2026-01-01', payee: 'A' };

		const db = {
			transactions: {
				list: vi.fn()
					.mockResolvedValueOnce([rowA])
					.mockResolvedValueOnce([{ ...rowA, payee: 'A2' }])
			}
		};
		(getDb as ReturnType<typeof vi.fn>).mockReturnValue(db);

		await transactions.load();
		const first = transactions.items;
		await transactions.load();

		expect(transactions.items[0]).not.toBe(first[0]);
		expect(transactions.items[0].payee).toBe('A2');
	});
});

describe('TransactionsStore.delete', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('shows i18n toast with translated text on delete', async () => {
		const mockTx = { id: 'tx1', kind: 'expense', amount: 5000, payee: 'Coffee' };
		const mockList = [{ id: 'tx1', kind: 'expense', amount: 5000, payee: 'Coffee' }];

		const db = {
			transactions: {
				get: vi.fn().mockResolvedValue(mockTx),
				delete: vi.fn().mockResolvedValue(undefined),
				restore: vi.fn().mockResolvedValue(undefined),
				list: vi.fn().mockResolvedValue(mockList)
			}
		};
		(getDb as ReturnType<typeof vi.fn>).mockReturnValue(db);

		const showSpy = vi.spyOn(toast, 'show');

		await transactions.delete('tx1');

		// The toast must use the paraglide mock values, not hardcoded English
		expect(showSpy).toHaveBeenCalledTimes(1);
		const firstCall = showSpy.mock.calls[0];
		expect(firstCall[0]).toBe('DELETED_I18N');
		expect(firstCall[1]!.action).toBe('UNDO_I18N');

		// Simulate the undo callback
		const onaction = firstCall[1]!.onaction as () => Promise<void>;
		await onaction();

		// The restore toast must also use paraglide
		const secondCall = showSpy.mock.calls[1];
		expect(secondCall[0]).toBe('RESTORED_I18N');
	});

	it('runs onRestored after undo and shows exactly one toast per delete', async () => {
		const { client } = await makeTestClient();
		(getDb as ReturnType<typeof vi.fn>).mockReturnValue(client);
		toast.dismiss();
		const accountId = await client.accounts.create({ name: 'Main', type: 'checking', currency: 'VND' });
		const id = await client.transactions.create({
			kind: 'expense',
			amount: 5000,
			date: todayIso(),
			account_id: accountId
		} as Parameters<typeof client.transactions.create>[0]);

		const onRestored = vi.fn();
		const show = vi.spyOn(toast, 'show');
		await transactions.delete(id, { onRestored });
		expect(show).toHaveBeenCalledTimes(1);
		await toast.current!.onaction!();
		expect(onRestored).toHaveBeenCalledOnce();
		expect(await getDb().transactions.get(id)).not.toBeNull();
	});
});

describe('TransactionsStore.loadMonthFlow', () => {
	it('derives the flow from the overview aggregate, uncapped and net of refunds', async () => {
		const { db, client } = await makeTestClient();
		(getDb as ReturnType<typeof vi.fn>).mockReturnValue(client);
		const accountId = await client.accounts.create({ name: 'Main', type: 'checking', currency: 'VND' });
		const today = todayIso();
		const insert = (id: string, kind: string, amount: number) =>
			db.execute(
				`INSERT INTO transactions (id, kind, date, amount, account_id, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
				[id, kind, today, amount, accountId, today, today]
			);
		for (let i = 0; i < 501; i++) await insert(`exp${i}`, 'expense', 1_000);
		await insert('inc', 'income', 2_000_000);
		await insert('ref', 'refund', 500);

		await transactions.loadMonthFlow();

		expect(transactions.monthFlow).toBe(2_000_000 - 501_000 + 500);
	});
});
