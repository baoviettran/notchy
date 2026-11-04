// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { waitFor, render, screen, fireEvent, cleanup } from '@testing-library/svelte';

const mockMatchTag = vi.hoisted(() => vi.fn());
const draftProfile = vi.hoisted(() => ({ id: 'A' }));
const dbState = vi.hoisted(() => ({ client: null as unknown, db: null as unknown }));
vi.mock('$lib/profiles/current', () => ({ getBoundProfileSession: () => ({ profileId: draftProfile.id, generation: 'g1' }) }));

vi.mock('$lib/db', async () => ({
	getDb: () => {
		if (!dbState.client) throw new Error('database not initialized');
		return dbState.client;
	},
	isTauri: () => false,
	initDb: vi.fn(async () => {}),
	databaseInitialize: vi.fn()
}));

// Mock stores to avoid sql.js wasm initialization in jsdom
vi.mock('$lib/stores/transactions.svelte', () => ({
	transactions: { items: [], load: vi.fn(), create: vi.fn(), update: vi.fn() }
}));
vi.mock('$lib/stores/accounts.svelte', () => ({
	accounts: { items: [], load: vi.fn() }
}));
vi.mock('$lib/stores/categories.svelte', () => ({
	categories: { tags: [], load: vi.fn() }
}));
const settingsState = vi.hoisted(() => ({ locale: 'en', currency: 'USD' }));
vi.mock('$lib/stores/settings.svelte', () => ({
	settings: settingsState
}));
vi.mock('$lib/stores/session.svelte', () => ({
	session: { lastUsedAccountId: '', lastEnteredDate: '' }
}));
vi.mock('$lib/stores/toast.svelte', () => ({
	toast: { show: vi.fn() }
}));
vi.mock('$lib/stores/rules.svelte', () => ({
	rules: { matchTag: mockMatchTag, learnRule: vi.fn() }
}));

import TransactionForm from '$lib/components/forms/TransactionForm.svelte';
import { accounts } from '$lib/stores/accounts.svelte';
import { hasDirtyDrafts, resolveDrafts } from '$lib/profiles/drafts.svelte';
import { ulid } from '$lib/utils/id';
import type { BrowserDatabaseClient } from '$lib/db/browser/client';
import { payloadFixture } from '../helpers/draft-fixture';
import { makeTestClient } from '../helpers/test-database-client';
import type { DraftPayloadV1 } from '$lib/drafts/types';
import type { AccountWithBalance } from '$lib/db/client';

function client(): BrowserDatabaseClient {
	if (!dbState.client) throw new Error('client missing');
	return dbState.client as BrowserDatabaseClient;
}

async function draftTableCount(db: unknown): Promise<number> {
	return ((await (db as { query: (sql: string) => Promise<{ n: number }[]> }).query('SELECT COUNT(*) AS n FROM transactions'))[0].n);
}

describe('TransactionForm', () => {
	beforeEach(async () => {
		vi.resetAllMocks();
		sessionStorage.clear();
		settingsState.locale = 'en';
		settingsState.currency = 'USD';
		const fresh = await makeTestClient();
		dbState.client = fresh.client;
		dbState.db = fresh.db;
	});
	it('preserves an edited transaction when a profile switch is canceled', async () => {
		const close = vi.fn();
		render(TransactionForm, { mode: 'full', onclose: close });
		await waitFor(() => expect(screen.getByLabelText('Amount')).toBeInTheDocument());
		await fireEvent.input(screen.getByLabelText('Amount'), { target: { value: '123' } });
		await waitFor(() => expect(hasDirtyDrafts()).toBe(true));
		expect(await resolveDrafts('stay')).toBe(false);
		expect(screen.getByLabelText('Amount')).toHaveValue('123');
		expect(close).not.toHaveBeenCalled();
	});
	it('renders the Amount input focused before the kind toggles', async () => {
		const { container } = render(TransactionForm, { mode: 'full' });
		await waitFor(() => {
			const amountInput = container.querySelector('input');
			expect(amountInput).toHaveFocus();
		});
		// The kind toggle labels exist (Expense, Income, Transfer, Refund, Adjustment)
		expect(screen.getByText('Expense')).toBeInTheDocument();
	});

	it('renders Amount before the Account select', () => {
		const { container } = render(TransactionForm, { mode: 'full' });
		const amountInput = container.querySelector('input#input-') ?? screen.getByLabelText('Amount');
		const accountSelect = screen.queryByLabelText('Account');
		expect(accountSelect).toBeInTheDocument();
		// Amount appears before Account in DOM order
		expect(amountInput.compareDocumentPosition(accountSelect!))
			.toBe(Node.DOCUMENT_POSITION_FOLLOWING);
	});

	it('shows auto indicator when tag is auto-filled by rule', () => {
		const tagId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
		mockMatchTag.mockReturnValue(tagId);
		render(TransactionForm, { mode: 'full' });
		expect(screen.getByText('Auto')).toBeInTheDocument();
	});

	it('shows only expense and income kind buttons by default', () => {
		render(TransactionForm, { mode: 'full' });
		expect(screen.getByText('Expense')).toBeInTheDocument();
		expect(screen.getByText('Income')).toBeInTheDocument();
		expect(screen.queryByText('Transfer')).not.toBeInTheDocument();
		expect(screen.queryByText('Refund')).not.toBeInTheDocument();
		expect(screen.queryByText('Adjustment')).not.toBeInTheDocument();
	});

	it('expands advanced kinds when More is clicked', async () => {
		render(TransactionForm, { mode: 'full' });
		const moreButton = screen.getByText('More');
		expect(moreButton).toHaveAttribute('aria-expanded', 'false');

		await fireEvent.click(moreButton);

		expect(moreButton).toHaveAttribute('aria-expanded', 'true');
		expect(screen.getByText('Transfer')).toBeInTheDocument();
		expect(screen.getByText('Refund')).toBeInTheDocument();
		expect(screen.getByText('Adjustment')).toBeInTheDocument();
	});

	it('submits from a real form so Enter saves', () => {
		const { container } = render(TransactionForm, { mode: 'full' });
		// The wrapper must be a <form> with a submit button — the n-shortcut
		// flow ends hands-on-keyboard, so Enter in any field submits.
		expect(container.querySelector('form')).not.toBeNull();
		expect(screen.getByRole('button', { name: 'Save' })).toHaveAttribute('type', 'submit');
	});
});

describe('durable drafts on the capture form', () => {
	beforeEach(async () => {
		vi.resetAllMocks();
		sessionStorage.clear();
		settingsState.locale = 'en';
		settingsState.currency = 'VND';
		const fresh = await makeTestClient();
		dbState.client = fresh.client;
		dbState.db = fresh.db;
	});

	it('does import a bound legacy draft once and removes the key after acknowledgement', async () => {
		sessionStorage.setItem('notchy_tx_draft:A', JSON.stringify({ kind: 'expense', amount: '1+', tagId: '', payee: 'Market', description: '', date: '2026-10-20' }));
		render(TransactionForm, { mode: 'full' });
		await waitFor(() => expect(screen.getByLabelText('Amount')).toHaveValue('1+'));
		const drafts = await client().drafts.list();
		expect(drafts).toHaveLength(1);
		expect((drafts[0] as { payload: DraftPayloadV1 }).payload)
			.toMatchObject({ amount: '1+', payee: 'Market', date: '2026-10-20', surface: 'full', mode: 'new' });
		expect(sessionStorage.getItem('notchy_tx_draft:A')).toBeNull();
		// A retry (fresh capture surface) doesn't re-import: the content already lives durably.
		cleanup();
		render(TransactionForm, { mode: 'full' });
		await waitFor(() => expect(screen.getByLabelText('Amount')).toBeInTheDocument());
		expect(screen.getByLabelText('Amount')).toHaveValue('');
		expect(await client().drafts.list()).toHaveLength(1);
	});

	it('leaves a malformed legacy draft untouched and recoverable', async () => {
		sessionStorage.setItem('notchy_tx_draft:A', '{broken');
		render(TransactionForm, { mode: 'full' });
		await waitFor(() => expect(screen.getByLabelText('Amount')).toBeInTheDocument());
		expect(await client().drafts.list()).toHaveLength(0);
		expect(sessionStorage.getItem('notchy_tx_draft:A')).toBe('{broken');
	});

	it('does not import another profile\'s legacy draft', async () => {
		sessionStorage.setItem('notchy_tx_draft:B', JSON.stringify({ kind: 'expense', amount: '9', payee: 'Other profile', date: '2026-10-20' }));
		render(TransactionForm, { mode: 'full' });
		await waitFor(() => expect(screen.getByLabelText('Amount')).toBeInTheDocument());
		expect(await client().drafts.list()).toHaveLength(0);
		expect(sessionStorage.getItem('notchy_tx_draft:B')).not.toBeNull();
	});

	it('does preserve both drafts when another capture starts', async () => {
		render(TransactionForm, { mode: 'full' });
		await fireEvent.input(screen.getByLabelText('Amount'), { target: { value: '25k' } });
		await waitFor(async () => expect(await client().drafts.list()).toHaveLength(1));
		expect(screen.getByLabelText('Amount')).toHaveValue('25k');
		cleanup();
		// Another capture starts on a fresh surface instead of overwriting the first draft.
		render(TransactionForm, { mode: 'full' });
		await waitFor(() => expect(screen.getByLabelText('Amount')).toBeInTheDocument());
		await fireEvent.input(screen.getByLabelText('Amount'), { target: { value: '12k coffee' } });
		await waitFor(async () => expect(await client().drafts.list()).toHaveLength(2));
		const activeDrafts = await client().drafts.list();
		expect(activeDrafts).toHaveLength(2);
		expect(activeDrafts.map((d) => (d as { payload: DraftPayloadV1 }).payload.amount).sort()).toEqual(['12k coffee', '25k']);
	});

	it('does resume an invalid partial draft with its original date, account and destination', async () => {
		const accountId = await client().accounts.create({ name: 'Cash', type: 'cash', currency: 'VND' });
		const toAccount = await client().accounts.create({ name: 'Bank', type: 'cash', currency: 'VND' });
		const id = ulid();
		await client().drafts.upsert({
			id, expectedRevision: 0,
			payload: payloadFixture({ accountId, amount: '1+', kind: 'transfer', transferAccountId: toAccount, date: '2026-10-20' })
		});
		accounts.items = [{ id: accountId, name: 'Cash', balance: 0 }, { id: toAccount, name: 'Bank', balance: 0 }] as unknown as AccountWithBalance[];
		render(TransactionForm, { draftId: id });
		await waitFor(() => expect(screen.getByLabelText('Amount')).toHaveValue('1+'));
		// Kind proposes a transfer with the stored destination intact.
		expect(screen.getByLabelText('To Account')).toHaveValue(toAccount);
		expect(screen.getByLabelText('From Account')).toHaveValue(accountId);
		expect(screen.getByLabelText('Date').textContent).toContain('10/20/2026');
	});

	it('does keep the captured amount interpretation across a locale switch and ask before reinterpreting', async () => {
		await client().meta.set('currency', 'USD');
		const accountId = await client().accounts.create({ name: 'Card', type: 'cash', currency: 'USD' });
		const id = ulid();
		await client().drafts.upsert({
			id, expectedRevision: 0,
			payload: payloadFixture({ accountId, amount: '1.5', parsingLocale: 'en', currency: 'USD' })
		});
		render(TransactionForm, { draftId: id });
		await waitFor(() => expect(screen.getByLabelText('Amount')).toHaveValue('1.5'));
		// The app switches mid-edit: the stored interpretation must not move on its own.
		settingsState.locale = 'vi';
		settingsState.currency = 'VND';
		await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
		await waitFor(() => expect(screen.getByRole('alertdialog')).toBeInTheDocument());
		// Nothing reached the ledger while the choice was pending.
		expect(await draftTableCount(dbState.db)).toBe(0);
		await fireEvent.click(screen.getByRole('button', { name: 'Keep original interpretation' }));
		await waitFor(async () => expect(await draftTableCount(dbState.db)).toBe(1));
		const rows = await (dbState.db as { query: (sql: string) => Promise<{ amount: number }[]> }).query('SELECT amount FROM transactions');
		expect(rows[0].amount).toBe(150);
	});

	it('does require resolve, copy or discard when the edited transaction changed elsewhere', async () => {
		const accountId = await client().accounts.create({ name: 'Cash', type: 'cash', currency: 'VND' });
		const txId = await client().transactions.create({ kind: 'expense', date: '2026-10-26', amount: 20000, account_id: accountId });
		const base = await client().drafts.baseline(txId);
		const id = ulid();
		await client().drafts.upsert({
			id, expectedRevision: 0,
			payload: payloadFixture({ mode: 'edit', transactionId: txId, baseTransaction: base, amount: '30k', payee: 'Store' })
		});
		await client().transactions.update(txId, { amount: 21000 });
		render(TransactionForm, { draftId: id });
		// The conflict banner names all three exits before anything is written.
		await waitFor(() => expect(screen.getByText(/changed in another window/)).toBeInTheDocument());
		expect(screen.getByLabelText('Amount')).toHaveValue('30k'); // proposed input preserved
		expect(await draftTableCount(dbState.db)).toBe(1);
		await fireEvent.click(screen.getByRole('button', { name: 'Copy to a new draft' }));
		await waitFor(() => expect(client().drafts.list()).resolves.toHaveLength(2));
		const drafts: DraftPayloadV1[] = (await client().drafts.list()).map((d) => d.decoding === 'supported' ? d.payload : null).filter(Boolean) as DraftPayloadV1[];
		expect(drafts.some((p) => p.payee === 'Store' && p.mode === 'edit')).toBe(true);
		const ledger: number = await draftTableCount(dbState.db);
		expect(ledger).toBe(1); // the copy is a draft, never an implicit insert
	});
});
