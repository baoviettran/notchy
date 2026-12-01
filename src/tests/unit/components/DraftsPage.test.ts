// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/svelte';
import { ulid } from '$lib/utils/id';
import { resetTestDb } from '../helpers/test-database-client';

const state = vi.hoisted(() => ({
	client: null as unknown,
	db: null as unknown,
	goto: vi.fn(),
	emitTo: vi.fn(),
	show: vi.fn(),
	setFocus: vi.fn(),
	resume: vi.fn()
}));

vi.mock('$app/navigation', () => ({ goto: state.goto }));
vi.mock('$lib/db', async () => {
	const { makeTestClient } = await import('../helpers/test-database-client');
	const fresh = await makeTestClient();
	state.client = fresh.client;
	state.db = fresh.db;
	return { getDb: () => fresh.client, isTauri: () => true, initDb: async () => {}, databaseInitialize: vi.fn() };
});
vi.mock('$lib/stores/accounts.svelte', () => ({ accounts: { items: [], load: vi.fn() } }));
vi.mock('$lib/stores/settings.svelte', () => ({ settings: { locale: 'en' } }));
vi.mock('$lib/stores/toast.svelte', () => ({ toast: { show: vi.fn() } }));
vi.mock('$lib/stores/draft-resume.svelte', () => ({ draftResume: { resume: state.resume } }));
vi.mock('@tauri-apps/api/event', () => ({ emitTo: state.emitTo }));
vi.mock('@tauri-apps/api/webviewWindow', () => ({ WebviewWindow: { getByLabel: async () => ({ show: state.show, setFocus: state.setFocus }) } }));

import DraftsPage from '../../../routes/drafts/+page.svelte';

const client = () => state.client as { drafts: { upsert: (input: unknown) => Promise<unknown> } };

function quickPayload() {
	return {
		version: 1, surface: 'quick', mode: 'new', transactionId: null, baseTransaction: null,
		kind: 'expense', amount: '7k', date: '2026-10-30', accountId: '', transferAccountId: '',
		refundOfId: '', tagId: '', payee: 'lunch', description: '', quickText: '7k lunch',
		parsingLocale: 'en', currency: 'VND'
	};
}

beforeEach(async () => {
	vi.clearAllMocks();
	await resetTestDb(state.db as Parameters<typeof resetTestDb>[0]);
});

describe('drafts page resume', () => {
	it('does resume a quick capture in the tape window instead of navigating the main window', async () => {
		const id = ulid();
		await client().drafts.upsert({ id, expectedRevision: 0, payload: quickPayload() });
		render(DraftsPage);
		await fireEvent.click(await screen.findByRole('button', { name: 'Resume' }));
		// The main window stays the shell; the quick-add webview receives the draft.
		await waitFor(() => expect(state.emitTo).toHaveBeenCalledWith('quick-add', 'draft:resume-quick', { id }));
		expect(state.show).toHaveBeenCalled();
		expect(state.setFocus).toHaveBeenCalled();
		expect(state.goto).not.toHaveBeenCalled();
		expect(state.resume).not.toHaveBeenCalled();
	});
});
