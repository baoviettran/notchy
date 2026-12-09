// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { tick } from 'svelte';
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
import { categories } from '$lib/stores/categories.svelte';
import { toast } from '$lib/stores/toast.svelte';
import { setLanguageTag } from '$lib/paraglide/runtime';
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

	it('groups a saved USD amount without changing its cents when editing', async () => {
		await client().meta.set('currency', 'USD');
		const accountId = await client().accounts.create({ name: 'Cash', type: 'cash', currency: 'USD' });
		const id = await client().transactions.create({ kind: 'expense', date: '2026-10-20', amount: 123456, account_id: accountId });
		const existing = (await client().transactions.get(id))!;
		const onsave = vi.fn();
		render(TransactionForm, { existing, onsave });
		await screen.findByText('Draft saved.');
		expect(screen.getByLabelText('Amount')).toHaveValue('1,234.56');
		await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
		await waitFor(() => expect(onsave).toHaveBeenCalledOnce());
		expect((await client().transactions.get(id))?.amount).toBe(123456);
	});

	it('stores the typed decimal without generated separators in the draft', async () => {
		render(TransactionForm);
		await screen.findByText('Draft saved.');
		const amount = screen.getByLabelText('Amount');
		await fireEvent.input(amount, { target: { value: '1234.50' } });
		expect(amount).toHaveValue('1,234.50');
		await waitFor(async () => {
			const [draft] = await client().drafts.list();
			expect(draft?.decoding === 'supported' && draft.payload.amount).toBe('1234.50');
		});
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

	function suggestHighlands() {
		(categories as unknown as { tags: unknown[] }).tags = [{ id: 'tag_food', name: 'Food' }, { id: 'tag_transport', name: 'Transport' }];
		mockMatchTag.mockImplementation((p: string) => (p === 'Highlands' ? 'tag_food' : p === 'Grab' ? 'tag_transport' : null));
	}
	async function clearTag(tag: HTMLElement) {
		await fireEvent.focus(tag);
		await fireEvent.input(tag, { target: { value: '' } });
		await fireEvent.blur(tag);
		await new Promise((r) => requestAnimationFrame(() => r(null)));
		await tick();
	}

	it('keeps a tag cleared on a resumed draft with a matching payee', async () => {
		suggestHighlands();
		sessionStorage.setItem('notchy_tx_draft:A', JSON.stringify({ kind: 'expense', amount: '5', tagId: '', payee: 'Highlands', description: '', date: '2026-10-20' }));
		render(TransactionForm, { mode: 'full' });
		await waitFor(() => expect(screen.getByLabelText('Amount')).toHaveValue('5'));
		await tick();
		expect(screen.getByLabelText('Tag')).toHaveValue('');
	});

	it('keeps a tag cleared when editing a saved transaction with a matching payee', async () => {
		suggestHighlands();
		const accountId = await client().accounts.create({ name: 'Cash', type: 'cash', currency: 'VND' });
		const txId = await client().transactions.create({ kind: 'expense', date: '2026-10-20', amount: 5, account_id: accountId, tag_id: null });
		const existing = { ...(await client().transactions.get(txId))!, tag_id: 'tag_food', payee: 'Highlands' };
		render(TransactionForm, { existing });
		const tag = screen.getByLabelText('Tag');
		await waitFor(() => expect(tag).toHaveValue('Food'));
		await clearTag(tag);
		expect(tag).toHaveValue('');
	});

	it('keeps a manually picked tag cleared when the payee already matches a rule', async () => {
		suggestHighlands();
		mockMatchTag.mockImplementation((p: string) => (p === 'Highlands' ? 'tag_food' : null));
		render(TransactionForm, { mode: 'full' });
		const tag = screen.getByLabelText('Tag');
		await fireEvent.focus(tag);
		await fireEvent.mouseDown(await screen.findByRole('option', { name: 'Transport' }));
		await fireEvent.blur(tag);
		await new Promise((r) => requestAnimationFrame(() => r(null)));
		await fireEvent.input(screen.getByLabelText('Payee'), { target: { value: 'Highlands' } });
		await tick();
		expect(tag).toHaveValue('Transport');
		await clearTag(tag);
		expect(tag).toHaveValue('');
	});

	it('keeps a cleared suggested tag cleared until the payee changes', async () => {
		const tags = [{ id: 'tag_food', name: 'Food' }, { id: 'tag_transport', name: 'Transport' }];
		(categories as unknown as { tags: unknown[] }).tags = tags;
		mockMatchTag.mockImplementation((p: string) => (p === 'Highlands' ? 'tag_food' : p === 'Grab' ? 'tag_transport' : null));
		render(TransactionForm, { mode: 'full' });
		const payee = screen.getByLabelText('Payee');
		const tag = screen.getByLabelText('Tag');

		await fireEvent.input(payee, { target: { value: 'Highlands' } });
		await waitFor(() => expect(tag).toHaveValue('Food'));

		await clearTag(tag);
		expect(tag).toHaveValue('');

		await fireEvent.input(payee, { target: { value: 'Grab' } });
		await waitFor(() => expect(tag).toHaveValue('Transport'));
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

	it('selects an advanced kind after expanding', async () => {
		render(TransactionForm, { mode: 'full' });
		await fireEvent.click(screen.getByText('More'));
		await fireEvent.click(screen.getByText('Transfer'));
		// Transfer is selected, so the Transfer kind button should show pressed state
		const transferButton = screen.getByText('Transfer');
		expect(transferButton).toHaveAttribute('aria-pressed', 'true');
		expect(screen.getByText('Expense')).toHaveAttribute('aria-pressed', 'false');
	});

	it('attaches the invalid-amount error to the amount field, not the form header', async () => {
		const { container } = render(TransactionForm, { mode: 'full' });
		const amountInput = screen.getByLabelText('Amount');
		await fireEvent.input(amountInput, { target: { value: 'not a number' } });
		await fireEvent.submit(container.querySelector('form')!);

		expect(screen.getByText('Invalid amount')).toBeInTheDocument();
		const alert = screen.getByRole('alert');
		// The alert lives inside the same wrapper as the Amount input
		expect(alert.closest('div')!.contains(amountInput)).toBe(true);
	});

	it('attaches the missing-account error to the account select', async () => {
		const { container } = render(TransactionForm, { mode: 'full' });
		await fireEvent.input(screen.getByLabelText('Amount'), { target: { value: '100' } });
		await fireEvent.submit(container.querySelector('form')!);

		expect(screen.getByText('Select an account')).toBeInTheDocument();
		const alert = screen.getByRole('alert');
		const accountSelect = screen.getByLabelText('Account');
		expect(alert.closest('div')!.contains(accountSelect)).toBe(true);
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
		// The app switches language mid-edit: the stored interpretation must not move on its own.
		settingsState.locale = 'vi';
		settingsState.currency = 'USD';
		await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
		await waitFor(() => expect(screen.getByRole('alertdialog')).toBeInTheDocument());
		// Nothing reached the ledger while the choice was pending.
		expect(await draftTableCount(dbState.db)).toBe(0);
		await fireEvent.click(screen.getByRole('button', { name: 'Keep original interpretation' }));
		await waitFor(async () => expect(await draftTableCount(dbState.db)).toBe(1));
		const rows = await (dbState.db as { query: (sql: string) => Promise<{ amount: number }[]> }).query('SELECT amount FROM transactions');
		expect(rows[0].amount).toBe(150);
	});

	it('does submit the reinterpreted amount and offers no impossible keep-original after a currency change', async () => {
		await client().meta.set('currency', 'VND');
		settingsState.currency = 'VND';
		const accountId = await client().accounts.create({ name: 'Cash', type: 'cash', currency: 'VND' });
		const id = ulid();
		await client().drafts.upsert({
			id, expectedRevision: 0,
			payload: payloadFixture({ accountId, amount: '1.5', parsingLocale: 'en', currency: 'USD' })
		});
		render(TransactionForm, { draftId: id });
		await waitFor(() => expect(screen.getByLabelText('Amount')).toHaveValue('1.5'));
		await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
		await waitFor(() => expect(screen.getByRole('alertdialog')).toBeInTheDocument());
		// The profile now uses VND, so the captured USD payload can never satisfy
		// the ledger; only reinterpreting the stored text can submit.
		expect(screen.queryByRole('button', { name: 'Keep original interpretation' })).not.toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: 'Reinterpret with current' }));
		await waitFor(async () => expect(await draftTableCount(dbState.db)).toBe(1));
		const rows = await (dbState.db as { query: (sql: string) => Promise<{ amount: number }[]> }).query('SELECT amount FROM transactions');
		expect(rows[0].amount).toBe(2);
	});

	it('does clear kind-inapplicable fields so a switched kind can submit', async () => {
		await client().meta.set('currency', 'VND');
		settingsState.currency = 'VND';
		const accountId = await client().accounts.create({ name: 'Cash', type: 'cash', currency: 'VND' });
		const toAccount = await client().accounts.create({ name: 'Bank', type: 'cash', currency: 'VND' });
		accounts.items = [{ id: accountId, name: 'Cash', balance: 0 }, { id: toAccount, name: 'Bank', balance: 0 }] as unknown as AccountWithBalance[];
		const id = ulid();
		await client().drafts.upsert({
			id, expectedRevision: 0,
			payload: payloadFixture({ accountId, kind: 'transfer', transferAccountId: toAccount, amount: '25k', currency: 'VND' })
		});
		render(TransactionForm, { draftId: id });
		await waitFor(() => expect(screen.getByLabelText('Amount')).toHaveValue('25k'));
		await fireEvent.click(screen.getByRole('button', { name: 'Expense' }));
		await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
		await waitFor(async () => expect(await draftTableCount(dbState.db)).toBe(1));
		const rows = await (dbState.db as { query: (sql: string) => Promise<{ kind: string; transfer_account_id: string | null }[]> }).query('SELECT kind, transfer_account_id FROM transactions');
		expect(rows[0]).toMatchObject({ kind: 'expense', transfer_account_id: null });
	});

	it('never reports a conflicted draft as saved and recovers it by copying', async () => {
		await client().meta.set('currency', 'VND');
		settingsState.currency = 'VND';
		const accountId = await client().accounts.create({ name: 'Cash', type: 'cash', currency: 'VND' });
		const id = ulid();
		const payload = payloadFixture({ accountId, amount: '10k', currency: 'VND' });
		await client().drafts.upsert({ id, expectedRevision: 0, payload });
		render(TransactionForm, { draftId: id });
		await waitFor(() => expect(screen.getByLabelText('Amount')).toHaveValue('10k'));
		// Another window moves the stored revision after this editor hydrated.
		const current = await client().drafts.get(id);
		await client().drafts.upsert({ id, expectedRevision: current!.revision, payload: { ...payload, amount: '11k' } });
		await fireEvent.input(screen.getByLabelText('Amount'), { target: { value: '12k' } });
		await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
		await waitFor(() => expect(screen.getByRole('alertdialog')).toBeInTheDocument());
		expect(screen.getByRole('alertdialog')).toHaveAttribute('aria-label', "Draft conflict — changes here aren't saved.");
		// A conflict is not a save: the chip must not claim "Draft saved."
		expect(screen.queryByText('Draft saved.')).not.toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: 'Copy to a new draft' }));
		await waitFor(async () => expect(await client().drafts.list()).toHaveLength(2));
		expect(await draftTableCount(dbState.db)).toBe(0); // a copy is a draft, never an implicit insert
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

	it('does keep an existing refund link when an edit touches another field', async () => {
		const accountId = await client().accounts.create({ name: 'Cash', type: 'cash', currency: 'VND' });
		const originalId = await client().transactions.create({ kind: 'expense', date: '2026-10-26', amount: 20000, account_id: accountId });
		const refundId = await client().transactions.create({ kind: 'refund', date: '2026-10-27', amount: 5000, account_id: accountId, refund_of_id: originalId });
		const base = await client().drafts.baseline(refundId);
		const id = ulid();
		await client().drafts.upsert({
			id, expectedRevision: 0,
			payload: payloadFixture({ mode: 'edit', transactionId: refundId, baseTransaction: base, kind: 'refund', amount: '60k', date: '2026-10-27', accountId, refundOfId: originalId })
		});
		render(TransactionForm, { draftId: id });
		await waitFor(() => expect(screen.getByLabelText('Amount')).toHaveValue('60k'));
		await fireEvent.input(screen.getByLabelText('Payee'), { target: { value: 'Store' } });
		await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
		// The async submit must land: wait on the ledger row itself, not the
		// count (both transactions already exist regardless of the edit).
		await waitFor(async () => {
			const rows = await (dbState.db as { query: (sql: string, params?: unknown[]) => Promise<{ id: string; refund_of_id: string | null; payee: string | null }[]> })
				.query('SELECT id, refund_of_id, payee FROM transactions WHERE id=?', [refundId]);
			expect(rows[0]).toEqual({ id: refundId, refund_of_id: originalId, payee: 'Store' });
		});
		// The stored structured fields stay authoritative: the link is not the edit's casualty.
		const rows = await (dbState.db as { query: (sql: string, params?: unknown[]) => Promise<{ id: string; refund_of_id: string | null; payee: string | null }[]> })
			.query('SELECT id, refund_of_id, payee FROM transactions WHERE id=?', [refundId]);
		expect(rows[0]).toEqual({ id: refundId, refund_of_id: originalId, payee: 'Store' });
	});

	it('does submit the copy-to-new resolution without raising the conflict again', async () => {
		const accountId = await client().accounts.create({ name: 'Cash', type: 'cash', currency: 'VND' });
		const txId = await client().transactions.create({ kind: 'expense', date: '2026-10-26', amount: 20000, account_id: accountId });
		const base = await client().drafts.baseline(txId);
		const id = ulid();
		await client().drafts.upsert({
			id, expectedRevision: 0,
			payload: payloadFixture({ mode: 'edit', transactionId: txId, baseTransaction: base, accountId, amount: '30k', payee: 'Store' })
		});
		await client().transactions.update(txId, { amount: 21000 });
		render(TransactionForm, { draftId: id });
		await waitFor(() => expect(screen.getByText(/changed in another window/)).toBeInTheDocument());
		await fireEvent.click(screen.getByRole('button', { name: 'Copy to a new draft' }));
		// The carry binds a new draft; its baseline must stay the fresh one the resolution chose.
		await waitFor(async () => expect(await client().drafts.list()).toHaveLength(2));
		await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
		// First submit lands: the ledger is updated, no second conflict banner appears.
		await waitFor(async () => {
			const rows = await (dbState.db as { query: (sql: string, params?: unknown[]) => Promise<{ amount: number; payee: string | null }[]> })
				.query('SELECT amount, payee FROM transactions WHERE id=?', [txId]);
			expect(rows[0]).toEqual({ amount: 30000, payee: 'Store' });
		});
		expect(screen.queryByText(/changed in another window/)).not.toBeInTheDocument();
	});

	it('does keep the typed capture locale when another field changes afterwards', async () => {
		render(TransactionForm, { mode: 'full' });
		await waitFor(() => expect(screen.getByLabelText('Amount')).toBeInTheDocument());
		// The mount is async: only after the editor is constructed do we switch,
		// so the capture-under-A ordering is deterministic.
		await screen.findByText('Draft saved.');
		settingsState.locale = 'vi';
		settingsState.currency = 'VND';
		// The amount text is captured under the CURRENT settings.
		await fireEvent.input(screen.getByLabelText('Amount'), { target: { value: '25k' } });
		await waitFor(async () => {
			const drafts = await client().drafts.list();
			const [active] = drafts.filter(d => d.decoding === 'supported');
			expect(active.payload).toMatchObject({ amount: '25k', parsingLocale: 'vi', currency: 'VND' });
		});
		// Editing an unrelated field must not rebind the amount's captured format.
		await fireEvent.input(screen.getByLabelText('Payee'), { target: { value: 'Cafe' } });
		// Tie the capture assertion to the persisted edit so a later revert is
		// observed, not skipped past by the first passing poll.
		await waitFor(async () => {
			const drafts = await client().drafts.list();
			const [active] = drafts.filter(d => d.decoding === 'supported');
			expect(active.payload).toMatchObject({ amount: '25k', payee: 'Cafe', parsingLocale: 'vi', currency: 'VND' });
		});
		// A silent revert can still land after the edit settles; keep observing.
		await new Promise((resolve) => setTimeout(resolve, 400));
		const drafts = await client().drafts.list();
		const [active] = drafts.filter(d => d.decoding === 'supported');
		expect(active.payload).toMatchObject({ amount: '25k', payee: 'Cafe', parsingLocale: 'vi', currency: 'VND' });
	});

	describe('forecast links', () => {
		const BILL = '01JB000000000000000000B111';
		async function seedBill(accountId: string): Promise<void> {
			const state = await client().forecast.read();
			await client().forecast.mutate({
				expectedRevision: state.contentRevision, kind: 'save-obligation',
				payload: { id: BILL, name: 'Rent', kind: 'expense', accountId, transferAccountId: null, amount: 1_000_000,
					dueDate: '2026-10-30', bucketId: null, treatment: 'exceptional' }
			});
		}

		it('does settle the chosen bill when a new expense is saved', async () => {
			await client().meta.set('currency', 'VND');
			settingsState.currency = 'VND';
			const accountId = await client().accounts.create({ name: 'Cash', type: 'cash', currency: 'VND' });
			accounts.items = [{ id: accountId, name: 'Cash', balance: 0 }] as unknown as AccountWithBalance[];
			await seedBill(accountId);
			render(TransactionForm, { mode: 'full' });
			await waitFor(() => expect(screen.getByLabelText('Forecast link')).toBeInTheDocument());
			await fireEvent.input(screen.getByLabelText('Amount'), { target: { value: '400000' } });
			await fireEvent.change(screen.getByLabelText('Account'), { target: { value: accountId } });
			await fireEvent.change(screen.getByLabelText('Forecast link'), { target: { value: `bill:${BILL}` } });
			await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
			await waitFor(async () => expect(await draftTableCount(dbState.db)).toBe(1));
			const settled = await (dbState.db as { query: (sql: string) => Promise<{ amount: number }[]> }).query('SELECT amount FROM obligation_settlements');
			expect(settled).toEqual([{ amount: 400_000 }]);
		});

		it('does resume a linked draft with its link selected', async () => {
			const accountId = await client().accounts.create({ name: 'Cash', type: 'cash', currency: 'VND' });
			accounts.items = [{ id: accountId, name: 'Cash', balance: 0 }] as unknown as AccountWithBalance[];
			await seedBill(accountId);
			const id = ulid();
			await client().drafts.upsert({
				id, expectedRevision: 0,
				payload: payloadFixture({ accountId, version: 2, forecastLinks: { obligationId: BILL, reserveId: null, allocatedAmount: '', treatment: 'ordinary' } })
			});
			render(TransactionForm, { draftId: id });
			await waitFor(() => expect(screen.getByLabelText('Forecast link')).toHaveValue(`bill:${BILL}`));
		});

		it('does keep a resumed draft\'s links when forecast state cannot be read', async () => {
			const accountId = await client().accounts.create({ name: 'Cash', type: 'cash', currency: 'VND' });
			accounts.items = [{ id: accountId, name: 'Cash', balance: 0 }] as unknown as AccountWithBalance[];
			await seedBill(accountId);
			const id = ulid();
			const forecastLinks = { obligationId: BILL, reserveId: null, allocatedAmount: '', treatment: 'ordinary' } as const;
			await client().drafts.upsert({ id, expectedRevision: 0, payload: payloadFixture({ accountId, version: 2, forecastLinks }) });
			vi.spyOn(client().forecast, 'read').mockRejectedValue(new Error('offline'));
			render(TransactionForm, { draftId: id });
			await waitFor(() => expect(screen.getByLabelText('Amount')).toHaveValue('25k'));
			await new Promise((r) => setTimeout(r, 50));
			await fireEvent.input(screen.getByLabelText('Payee'), { target: { value: 'Landlord' } });
			await waitFor(async () => {
				const record = await client().drafts.get(id);
				expect(record).toMatchObject({ payload: { payee: 'Landlord', version: 2, forecastLinks } });
			});
		});

		it('does not send an exceptional treatment once the kind is no longer an expense', async () => {
			const accountId = await client().accounts.create({ name: 'Cash', type: 'cash', currency: 'VND' });
			const savings = await client().accounts.create({ name: 'Savings', type: 'savings', currency: 'VND' });
			accounts.items = [{ id: accountId, name: 'Cash', balance: 0 }, { id: savings, name: 'Savings', balance: 0 }] as unknown as AccountWithBalance[];
			await seedBill(accountId);
			render(TransactionForm, { mode: 'full' });
			await waitFor(() => expect(screen.getByLabelText('Forecast link')).toBeInTheDocument());
			await fireEvent.input(screen.getByLabelText('Amount'), { target: { value: '400000' } });
			await fireEvent.click(screen.getByRole('checkbox'));
			await fireEvent.click(screen.getByRole('button', { name: /more/i }));
			await fireEvent.click(screen.getByRole('button', { name: /transfer/i }));
			await fireEvent.input(screen.getByLabelText('Payee'), { target: { value: 'Move' } });
			await waitFor(async () => {
				const [active] = (await client().drafts.list()).filter((d) => d.decoding === 'supported');
				expect(active.payload).toMatchObject({ kind: 'transfer', payee: 'Move', version: 1 });
			});
		});

		it('hides forecast links while editing a posted transaction', async () => {
			const accountId = await client().accounts.create({ name: 'Cash', type: 'cash', currency: 'VND' });
			await seedBill(accountId);
			const txId = await client().transactions.create({ kind: 'expense', date: '2026-10-20', amount: 5, account_id: accountId,
				tag_id: null });
			const existing = await client().transactions.get(txId);
			render(TransactionForm, { existing });
			await waitFor(() => expect(screen.getByLabelText('Amount')).toBeInTheDocument());
			await new Promise((r) => setTimeout(r, 50));
			expect(screen.queryByLabelText('Forecast link')).toBeNull();
		});
	});

	it('localizes the transaction kind in the saved toast', async () => {
		const accountId = await client().accounts.create({ name: 'Cash', type: 'cash', currency: 'VND' });
		accounts.items = [{ id: accountId, name: 'Cash', balance: 0 }] as unknown as AccountWithBalance[];
		setLanguageTag('vi');
		settingsState.locale = 'vi';
		try {
			render(TransactionForm, { mode: 'full' });
			await fireEvent.input(screen.getByLabelText('Số tiền'), { target: { value: '50k' } });
			await fireEvent.change(screen.getByLabelText('Tài khoản'), { target: { value: accountId } });
			await fireEvent.click(screen.getByRole('button', { name: 'Lưu' }));
			await waitFor(() => expect(toast.show).toHaveBeenCalled());
			expect(vi.mocked(toast.show).mock.calls[0][0]).toMatch(/^Đã lưu · Chi tiêu · /);
		} finally {
			setLanguageTag('en');
			settingsState.locale = 'en';
		}
	});
});
