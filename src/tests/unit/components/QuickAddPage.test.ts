import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/svelte';
import { AppError } from '$lib/errors';
import QuickAddPage from '../../../routes/quick-add/+page.svelte';
import { ulid } from '$lib/utils/id';
import { resetTestDb } from '../helpers/test-database-client';

const state = vi.hoisted(() => ({
	initialized: false,
	client: null as unknown,
	db: null as unknown,
	firstRunComplete: true,
	persistedFirstRunComplete: true,
	active: true,
	profileId: 'A',
	profileName: 'Personal',
	locale: 'en' as 'en' | 'vi',
	generation: 'g1',
	create: vi.fn(),
	checkBackup: vi.fn(),
	profileLoad: vi.fn(),
	showMain: vi.fn(),
	hide: vi.fn(),
	focus: null as null | ((event: { payload: boolean }) => void),
	eventHandlers: new Map<string, (event: { payload: unknown }) => void>(),
	list: vi.fn(),
	init: vi.fn(),
	initializeLifecycle: vi.fn(),
	profileListeners: null as null | { choose: (dirty: boolean) => Promise<string>; onTransitionCanceled?: () => void }
}));

vi.mock('$lib/db', async () => {
	const { makeTestClient } = await import('../helpers/test-database-client');
	const fresh = await makeTestClient();
	state.client = fresh.client;
	state.db = fresh.db;
	const client = fresh.client;
	return {
		isTauri: () => true,
		initDb: async () => { state.init(); state.initialized = true; },
		getDb: () => {
			if (!state.client) throw new Error('database not initialized');
			return {
				accounts: { list: () => state.list() },
				meta: { getDefaultQuickAccount: async () => null },
				drafts: client.drafts,
				backup: { checkAutomatic: () => state.checkBackup() }
			};
		},
		databaseInitialize: state.initializeLifecycle
	};
});
vi.mock('$lib/stores/profiles.svelte', () => ({ profiles: {
	get snapshot() { return { active: state.active ? { profileId: state.profileId, generation: state.generation } : null, profiles: [{ id: state.profileId, name: state.profileName }] }; },
	load: async () => { state.profileLoad(); state.initialized = true; return { active: state.active ? { profileId: state.profileId, generation: state.generation } : null, profiles: [{ id: state.profileId, name: state.profileName }] }; }
} }));
vi.mock('$lib/profiles/windows', () => ({ installProfileWindowListeners: async (options: typeof state.profileListeners) => { state.profileListeners = options; return () => {}; } }));
vi.mock('@tauri-apps/api/webviewWindow', () => ({ WebviewWindow: { getByLabel: () => ({ show: state.showMain, setFocus: vi.fn() }) } }));
vi.mock('$lib/stores/settings.svelte', () => ({
	settings: { load: async () => {}, loadProfileSettings: async () => { state.firstRunComplete = state.persistedFirstRunComplete; }, get locale() { return state.locale; }, currency: 'VND', get firstRunComplete() { return state.firstRunComplete; } }
}));
vi.mock('@tauri-apps/api/event', () => ({
	emit: vi.fn(),
	listen: vi.fn(async (event: string, handler: (event: { payload: unknown }) => void) => {
		state.eventHandlers.set(event, handler);
		return () => {};
	})
}));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({
	onFocusChanged: async (callback: typeof state.focus) => { state.focus = callback; return () => {}; },
	show: vi.fn(), setFocus: vi.fn(), hide: state.hide
}) }));

const handoff = vi.hoisted(() => ({ flush: vi.fn() }));
vi.mock('$lib/lifecycle/draft-handoff', () => ({
	runHandoffFlush: () => handoff.flush(),
	installCloseHandshake: async () => () => {}
}));

const client = () => state.client as { accounts: { list: () => Promise<unknown[]>; create: (input: unknown) => Promise<string> }; drafts: { list: () => Promise<{ id: string; status: string; revision: number; decoding: string; payload: Record<string, unknown> }[]>; get: (id: string) => Promise<{ status: string; revision: number; decoding: string; payload: Record<string, unknown> } | null> } };

beforeEach(async () => {
	vi.clearAllMocks();
	// The $lib/db mock binds ONE migrated DB for the whole module; purge its
	// rows so each test starts on a clean ledger.
	await resetTestDb(state.db as Parameters<typeof resetTestDb>[0]);
	state.checkBackup.mockResolvedValue({ enabled: true, contentRevision: 0, backedUpRevision: 0, lastSuccessAt: null, lastSuccessDate: null, nextEligibleDate: null, warning: null, pruneWarning: null });
	state.initialized = false;
	state.firstRunComplete = true;
	state.persistedFirstRunComplete = true;
	state.active = true;
	state.profileId = 'A';
	state.profileName = 'Personal';
	state.locale = 'en';
	state.generation = 'g1';
	state.focus = null;
	state.eventHandlers.clear();
	state.profileListeners = null;
	state.list.mockImplementation(async () => client().accounts.list());
	await client().accounts.create({ name: 'Cash', type: 'cash', currency: 'VND' });
});

describe('native Quick Add startup', () => {
	it('becomes ready on focus after onboarding completes in the main window', async () => {
		state.firstRunComplete = false;
		state.persistedFirstRunComplete = false;
		render(QuickAddPage);
		await waitFor(() => expect(screen.getByRole('button', { name: /open main/i })).toBeInTheDocument());
		state.persistedFirstRunComplete = true;
		state.focus!({ payload: true });
		await waitFor(() => expect(screen.getByRole('textbox')).toBeEnabled());
	});
	it('shows the active profile name and updates it after a switch', async () => {
		render(QuickAddPage);
		await waitFor(() => expect(screen.getByText('Personal')).toBeInTheDocument());
		state.profileId = 'B'; state.profileName = 'Travel'; state.generation = 'g2';
		state.focus!({ payload: true });
		await waitFor(() => expect(screen.getByText('Travel')).toBeInTheDocument());
		expect(screen.queryByText('Personal')).not.toBeInTheDocument();
	});
	it('releases a pending draft choice when another window cancels the transition', async () => {
		render(QuickAddPage);
		await waitFor(() => expect(state.profileListeners).not.toBeNull());
		const input = screen.getByRole('textbox');
		await fireEvent.input(input, { target: { value: '50k lunch' } });
		const answer = state.profileListeners!.choose(true);
		await waitFor(() => expect(screen.getByRole('alertdialog')).toBeInTheDocument());
		expect(state.profileListeners!.onTransitionCanceled).toBeTypeOf('function');
		state.profileListeners!.onTransitionCanceled!();
		await expect(answer).resolves.toBe('cancel');
		expect(input).toHaveValue('50k lunch');
	});
	it('does not save an A draft into B when the session changes before Enter', async () => {
		render(QuickAddPage);
		await waitFor(() => expect(screen.getByRole('textbox')).toBeEnabled());
		await fireEvent.input(screen.getByRole('textbox'), { target: { value: '50k lunch' } });
		state.profileId = 'B';
		await fireEvent.keyDown(window, { key: 'Enter' });
		await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue(''));
		const ledger = await (state.db as { query: (sql: string) => Promise<{ n: number }[]> }).query('SELECT COUNT(*) AS n FROM transactions');
		expect(ledger[0].n).toBe(0);
	});
	it('drops the stale account selection after a reset advances generation', async () => {
		render(QuickAddPage);
		await waitFor(() => expect(screen.getByRole('textbox')).toBeEnabled());
		await fireEvent.input(screen.getByRole('textbox'), { target: { value: '50k lunch' } });
		state.generation = 'g2';
		await fireEvent.keyDown(window, { key: 'Enter' });
		await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue(''));
		const ledger = await (state.db as { query: (sql: string) => Promise<{ n: number }[]> }).query('SELECT COUNT(*) AS n FROM transactions');
		expect(ledger[0].n).toBe(0);
	});
	it('blocks input with no active profile and offers to open the main window', async () => {
		state.active = false;
		render(QuickAddPage);
		await waitFor(() => expect(screen.getByRole('button', { name: /open main/i })).toBeInTheDocument());
		expect(screen.getByRole('textbox')).toBeDisabled();
		expect(state.list).not.toHaveBeenCalled();
	});
	it('creates its window adapter without initializing the database lifecycle', async () => {
		render(QuickAddPage);
		await waitFor(() => expect(screen.getByRole('textbox')).toBeEnabled());
		expect(state.profileLoad).toHaveBeenCalledTimes(1);
		expect(state.init).not.toHaveBeenCalled();
		expect(state.initializeLifecycle).not.toHaveBeenCalled();
	});

	it('retries account loading when focused after the main window finishes startup', async () => {
		state.list.mockRejectedValueOnce(new AppError('database_update_required'));
		render(QuickAddPage);
		await waitFor(() => expect(state.focus).not.toBeNull());
		await waitFor(() => expect(state.list).toHaveBeenCalledTimes(1));
		expect(screen.getByRole('textbox')).toBeDisabled();
		state.focus!({ payload: true });
		await waitFor(() => expect(screen.getByRole('textbox')).toBeEnabled());
		await waitFor(() => expect(screen.getByRole('textbox')).toHaveFocus());
		expect(screen.queryByText('Something went wrong. Please try again')).not.toBeInTheDocument();
	});
});

it('does check automatic backups after its profile binds and cleans up on unmount', async () => {
	const view = render(QuickAddPage);
	await waitFor(() => expect(state.checkBackup).toHaveBeenCalledTimes(1));
	view.unmount();
	window.dispatchEvent(new Event('focus'));
	await Promise.resolve();
	expect(state.checkBackup).toHaveBeenCalledTimes(1);
});

describe('quick add durable drafts', () => {
	const client = () => state.client as { drafts: { list: () => Promise<{ id: string; status: string; revision: number; decoding: string; payload: Record<string, unknown> }[]>; get: (id: string) => Promise<{ status: string; revision: number; decoding: string; payload: Record<string, unknown> } | null> } };
	const rows = async () => await (state.db as { query: (sql: string) => Promise<{ n: number }[]> }).query('SELECT COUNT(*) AS n FROM transactions');

	it('does reset to a fresh editor after a successful quick add without recreating its terminal draft', async () => {
		render(QuickAddPage);
		await waitFor(() => expect(screen.getByRole('textbox')).toBeEnabled());
		await fireEvent.input(screen.getByRole('textbox'), { target: { value: '50k lunch' } });
		let firstId = '';
		await waitFor(async () => {
			const drafts = await client().drafts.list();
			expect(drafts).toHaveLength(1);
			firstId = drafts[0].id;
		});
		await fireEvent.keyDown(window, { key: 'Enter' });
		await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue(''));
		// The entry reached the ledger; the draft became a terminal record.
		await waitFor(async () => expect(await rows()).toEqual([{ n: 1 }]));
		const terminal = await client().drafts.get(firstId);
		await waitFor(async () => {
			const record = await client().drafts.get(firstId);
			expect(record?.status).toBe('submitted');
		});
		expect(terminal).not.toBeNull();
		expect(await client().drafts.list()).toHaveLength(0);
		// New typing never touches the retired draft: a fresh editor takes over.
		await fireEvent.input(screen.getByRole('textbox'), { target: { value: '30k bus' } });
		await waitFor(async () => expect(await client().drafts.list()).toHaveLength(1));
		const revived = await client().drafts.get(firstId);
		expect(revived?.status).toBe('submitted');
		expect(revived?.revision).toBe(terminal?.revision);
	});

	it('does not submit a previously parsed entry once the text becomes invalid', async () => {
		render(QuickAddPage);
		await waitFor(() => expect(screen.getByRole('textbox')).toBeEnabled());
		await fireEvent.input(screen.getByRole('textbox'), { target: { value: '50k lunch' } });
		await waitFor(async () => expect(await client().drafts.list()).toHaveLength(1));
		// A valid→invalid retype rebuilds the structured fields from the current text.
		await fireEvent.input(screen.getByRole('textbox'), { target: { value: 'unfinished ??' } });
		await waitFor(async () => {
			const drafts = await client().drafts.list();
			expect(drafts[0].payload).toMatchObject({ amount: '', quickText: 'unfinished ??' });
		});
		await fireEvent.keyDown(window, { key: 'Enter' });
		expect(await screen.findByText('Invalid amount')).toBeInTheDocument();
		expect(await rows()).toEqual([{ n: 0 }]);
		// The exact raw text stays preserved with the draft.
		const drafts = await client().drafts.list();
		expect(drafts).toHaveLength(1);
		expect(drafts[0].payload).toMatchObject({ quickText: 'unfinished ??' });
	});

	it('does clear a wiped tape so its stale amount can never submit', async () => {
		render(QuickAddPage);
		await waitFor(() => expect(screen.getByRole('textbox')).toBeEnabled());
		await fireEvent.input(screen.getByRole('textbox'), { target: { value: '50k lunch' } });
		await waitFor(async () => expect(await client().drafts.list()).toHaveLength(1));
		// Backspacing to an empty tape is a parse failure: stale structured fields
		// (amount/kind/payee) must clear with the text.
		await fireEvent.input(screen.getByRole('textbox'), { target: { value: '' } });
		await waitFor(async () => {
			const drafts = await client().drafts.list();
			expect(drafts).toHaveLength(1);
			expect(drafts[0].payload).toMatchObject({ amount: '', payee: '', kind: 'expense', quickText: '' });
		});
		// Enter on the empty tape posts nothing.
		await fireEvent.keyDown(window, { key: 'Enter' });
		await waitFor(async () => expect(await rows()).toEqual([{ n: 0 }]));
	});

	it('does restore an unfinished quick entry when the window reloads', async () => {
		const view = render(QuickAddPage);
		await waitFor(() => expect(screen.getByRole('textbox')).toBeEnabled());
		await fireEvent.input(screen.getByRole('textbox'), { target: { value: '49k bus' } });
		await waitFor(async () => {
			const drafts = await client().drafts.list();
			expect(drafts.some((d) => d.payload.quickText === '49k bus')).toBe(true);
		});
		view.unmount();
		render(QuickAddPage);
		await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue('49k bus'));
	});

	it('does submit a capture typed without a payee', async () => {
		render(QuickAddPage);
		await waitFor(() => expect(screen.getByRole('textbox')).toBeEnabled());
		await fireEvent.input(screen.getByRole('textbox'), { target: { value: '15k' } });
		await fireEvent.keyDown(window, { key: 'Enter' });
		await waitFor(async () => expect(await rows()).toEqual([{ n: 1 }]));
		const ledger = await (state.db as { query: (sql: string) => Promise<{ payee: string | null; amount: number }[]> }).query('SELECT payee, amount FROM transactions');
		expect(ledger).toEqual([{ payee: null, amount: 15000 }]);
	});

	const accounts = () => (state.client as { accounts: { list: () => Promise<{ id: string }[]>; create: (input: unknown) => Promise<string> } }).accounts;
	const seed = (id: string, payload: Record<string, unknown>) => (state.client as { drafts: { upsert: (input: unknown) => Promise<unknown> } }).drafts.upsert({ id, expectedRevision: 0, payload });
	function quickPayload(accountId: string, quickText: string, amount: string, payee: string) {
		return {
			version: 1, surface: 'quick', mode: 'new', transactionId: null, baseTransaction: null,
			kind: 'expense', amount, date: '2026-10-30', accountId, transferAccountId: '', refundOfId: '', tagId: '',
			payee, description: '', quickText, parsingLocale: 'en', currency: 'VND'
		};
	}

	it('shows the captured amount and date after resuming in a different locale', async () => {
		const bankId = await accounts().create({ name: 'Bank', type: 'cash', currency: 'VND' });
		await seed(ulid(), quickPayload(bankId, '1.234k lunch', '1.234k', 'lunch'));
		state.locale = 'vi';
		render(QuickAddPage);
		await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue('1.234k lunch'));
		expect(screen.getByText(/^1\.234\s₫$/)).toBeInTheDocument();
		expect(screen.getByText('30/10/2026')).toBeInTheDocument();
		await fireEvent.keyDown(window, { key: 'Enter' });
		await waitFor(async () => {
			const ledger = await (state.db as { query: (sql: string) => Promise<{ amount: number; date: string }[]> }).query('SELECT amount, date FROM transactions');
			expect(ledger).toEqual([{ amount: 1234, date: '2026-10-30' }]);
		});
	});

	it('does resume a parked capture on the account it was captured with', async () => {
		const bankId = await accounts().create({ name: 'Bank', type: 'cash', currency: 'VND' });
		const id = ulid();
		await seed(id, quickPayload(bankId, '7k lunch', '7k', 'lunch'));
		render(QuickAddPage);
		await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue('7k lunch'));
		// The capture belongs to Bank, not the default account.
		expect(screen.getByText(/Bank/)).toBeInTheDocument();
		await fireEvent.keyDown(window, { key: 'Enter' });
		await waitFor(async () => expect(await rows()).toEqual([{ n: 1 }]));
		const ledger = await (state.db as { query: (sql: string) => Promise<{ account_id: string; amount: number }[]> }).query('SELECT account_id, amount FROM transactions');
		expect(ledger).toEqual([{ account_id: bankId, amount: 7000 }]);
	});

	it('does stamp a new capture with the day it is typed, not the day the editor was made', async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			vi.setSystemTime(new Date('2026-11-01T09:00:00Z'));
			render(QuickAddPage);
			// The blank editor exists (and is focused) by the time the next capture starts.
			await waitFor(() => expect(screen.getByRole('textbox')).toHaveFocus());
			vi.setSystemTime(new Date('2026-11-03T09:00:00Z'));
			await fireEvent.input(screen.getByRole('textbox'), { target: { value: '3k bus' } });
			await fireEvent.keyDown(window, { key: 'Enter' });
			await waitFor(async () => expect(await rows()).toEqual([{ n: 1 }]));
			const ledger = await (state.db as { query: (sql: string) => Promise<{ date: string }[]> }).query('SELECT date FROM transactions');
			expect(ledger).toEqual([{ date: '2026-11-03' }]);
		} finally {
			vi.useRealTimers();
		}
	});

	it('does load the quick draft the main window asks to resume', async () => {
		const defaultId = (await accounts().list())[0].id;
		const firstId = ulid();
		await seed(firstId, quickPayload(defaultId, '7k lunch', '7k', 'lunch'));
		render(QuickAddPage);
		await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue('7k lunch'));
		await waitFor(() => expect(state.eventHandlers.has('draft:resume-quick')).toBe(true));
		const bankId = await accounts().create({ name: 'Bank', type: 'cash', currency: 'VND' });
		const secondId = ulid();
		await seed(secondId, quickPayload(bankId, '9k snack', '9k', 'snack'));
		state.eventHandlers.get('draft:resume-quick')!({ payload: { id: secondId } });
		await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue('9k snack'));
		expect(screen.getByText(/Bank/)).toBeInTheDocument();
	});
});


describe('quick add escape hint', () => {
	it('localises the Escape key label under vi', async () => {
		const { setLanguageTag } = await import('$lib/paraglide/runtime');
		setLanguageTag('vi');
		try {
			render(QuickAddPage);
			expect(screen.getByRole('img', { name: 'Phím Escape' })).toBeInTheDocument();
		} finally {
			setLanguageTag('en');
		}
	});
});

describe('quick add hide handoff', () => {
	beforeEach(() => { handoff.flush.mockReset(); });

	it('does not hide the window while the awaited handoff flush is pending', async () => {
		render(QuickAddPage);
		await waitFor(() => expect(screen.getByRole('textbox')).toBeEnabled());
		await fireEvent.input(screen.getByRole('textbox'), { target: { value: '50k lunch' } });
		let release: ((ok: boolean) => void) | undefined;
		handoff.flush.mockImplementation(() => new Promise<boolean>((resolve) => { release = resolve; }));
		await fireEvent.keyDown(window, { key: 'Escape' });
		await waitFor(() => expect(handoff.flush).toHaveBeenCalled());
		// An awaited handshake: the window stays visible with the input intact.
		expect(state.hide).not.toHaveBeenCalled();
		expect(screen.getByRole('textbox')).toHaveValue('50k lunch');
		release?.(true);
		await waitFor(() => expect(state.hide).toHaveBeenCalled());
	});

	it('never hides or clears the input when the handoff keeps the window open', async () => {
		render(QuickAddPage);
		await waitFor(() => expect(screen.getByRole('textbox')).toBeEnabled());
		await fireEvent.input(screen.getByRole('textbox'), { target: { value: '50k lunch' } });
		handoff.flush.mockResolvedValue(false); // the user kept the window open
		await fireEvent.keyDown(window, { key: 'Escape' });
		await waitFor(() => expect(handoff.flush).toHaveBeenCalled());
		await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue('50k lunch'));
		expect(state.hide).not.toHaveBeenCalled();
	});
});
