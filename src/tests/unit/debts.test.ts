import { describe, it, expect, beforeEach } from 'vitest';
import { createTestDb } from './helpers/test-db';
import { runMigrations } from '$lib/db/migrations/runner';
import { migrations } from '$lib/db/migrations/index';
import * as debts from '$lib/db/repos/debts';
import * as accounts from '$lib/db/repos/accounts';
import type { DatabaseService } from '$lib/db';

let db: DatabaseService;

beforeEach(async () => {
	db = createTestDb();
	await runMigrations(db, migrations);
});

describe('listDebts', () => {
	it('separates I owe and owed to me', async () => {
		await accounts.createAccount(db, { name: 'Bob owes me', type: 'loan_to_person', currency: 'VND', counterparty: 'Bob', initial_balance: 500000 });
		await accounts.createAccount(db, { name: 'I owe Alice', type: 'loan_from_person', currency: 'VND', counterparty: 'Alice', initial_balance: 300000 });

		const result = await debts.listDebts(db);
		expect(result.owed_to_me).toHaveLength(1);
		expect(result.owed_to_me[0].counterparty).toBe('Bob');
		expect(result.i_owe).toHaveLength(1);
		expect(result.i_owe[0].counterparty).toBe('Alice');
	});

	it('includes balance', async () => {
		await accounts.createAccount(db, { name: 'Loan', type: 'loan_to_person', currency: 'VND', counterparty: 'Bob', initial_balance: 1000000 });
		const result = await debts.listDebts(db);
		// loan_to_person is an asset (Bob owes me) → positive balance.
		expect(result.owed_to_me[0].balance).toBe(1000000);
	});
});

describe('writeOff', () => {
	it('creates expense for loan_to_person (we lose money)', async () => {
		const id = await accounts.createAccount(db, { name: 'Loan', type: 'loan_to_person', currency: 'VND', counterparty: 'Bob', initial_balance: 1000000 });
		await debts.writeOff(db, id, 500000);

		const balance = await accounts.getBalance(db, id);
		expect(balance).toBe(500000); // 1M asset − 500k expense written off
	});

	it('creates income for loan_from_person (debt forgiven)', async () => {
		const id = await accounts.createAccount(db, { name: 'Debt', type: 'loan_from_person', currency: 'VND', counterparty: 'Alice', initial_balance: 1000000 });
		await debts.writeOff(db, id, 500000, 'tag_gift');

		const balance = await accounts.getBalance(db, id);
		// loan_from_person opening balance is owed → stored −1,000,000.
		// Forgiving 500k of the debt = income (+500k) → −500,000 (I owe less).
		expect(balance).toBe(-500000);
	});

	it('rejects a missing account as invalid_input', async () => {
		await expect(debts.writeOff(db, 'missing', 1000)).rejects.toMatchObject({ code: 'invalid_input' });
	});

	it('rejects a non-loan account as invalid_input', async () => {
		const id = await accounts.createAccount(db, { name: 'Checking', type: 'checking', currency: 'VND', initial_balance: 1000000 });
		const before = await accounts.getBalance(db, id);
		await expect(debts.writeOff(db, id, 1000)).rejects.toMatchObject({ code: 'invalid_input' });
		expect(await accounts.getBalance(db, id)).toBe(before);
	});

	it('rejects an over-cap amount as amount_out_of_range', async () => {
		const id = await accounts.createAccount(db, { name: 'Loan', type: 'loan_to_person', currency: 'VND', counterparty: 'Bob', initial_balance: 1000000 });
		await expect(debts.writeOff(db, id, 1_000_000_000_000)).rejects.toMatchObject({ code: 'amount_out_of_range' });
		await expect(debts.writeOff(db, id, -1_000_000_000_000)).rejects.toMatchObject({ code: 'amount_out_of_range' });
	});

	it('rejects zero, negative and fractional amounts as invalid_input', async () => {
		const id = await accounts.createAccount(db, { name: 'Loan', type: 'loan_to_person', currency: 'VND', counterparty: 'Bob', initial_balance: 1000000 });
		const before = await accounts.getBalance(db, id);
		for (const amount of [0, -5, 1.5]) {
			await expect(debts.writeOff(db, id, amount)).rejects.toMatchObject({ code: 'invalid_input' });
		}
		expect(await accounts.getBalance(db, id)).toBe(before);
	});

	it('records an expense row for a loan_to_person write-off', async () => {
		const id = await accounts.createAccount(db, { name: 'Loan', type: 'loan_to_person', currency: 'VND', counterparty: 'Bob', initial_balance: 1000000 });
		const txId = await debts.writeOff(db, id, 1000);
		const rows = await db.query<{ kind: string; amount: number }>(`SELECT kind, amount FROM transactions WHERE id = ?`, [txId]);
		expect(rows).toEqual([{ kind: 'expense', amount: 1000 }]);
	});
});
