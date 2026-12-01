// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';
import { hasDirtyDrafts, resolveDrafts, prepareDraftAck, cancelDraftTransition } from '$lib/profiles/drafts.svelte';
import { createDraftEditor, detachDurableEditors } from '$lib/drafts/editor.svelte';
import { BrowserDatabaseClient } from '$lib/db/browser/client';
import { createTestDb } from '../helpers/test-db';
import { runMigrations } from '$lib/db/browser/migrations/runner';
import { migrations } from '$lib/db/browser/migrations';
import { payloadFixture, txFixture } from '../helpers/draft-fixture';

const session = { profileId: 'A', generation: 'g1' };

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/stores/settings.svelte', () => ({ settings: {
	locale: 'en', currency: 'VND', setLocale: vi.fn(async () => {}),
	setCurrency: vi.fn(async () => {}), completeOnboarding: vi.fn(async () => {})
} }));
vi.mock('$lib/stores/accounts.svelte', () => ({ accounts: { create: vi.fn(async () => 'account') } }));
vi.mock('$lib/stores/db.svelte', () => ({ dbStore: { firstRunComplete: false } }));

import Onboarding from '../../../routes/onboarding/+page.svelte';

describe('profile draft integration', () => {
	afterEach(() => detachDurableEditors());

	it('keeps an unfinished onboarding account when a profile switch is canceled', async () => {
		render(Onboarding);
		// The wizard's module-level step survives the previous unmount; Escape
		// walks back to step 1 the same way a user would (no-op when already there).
		await fireEvent.keyDown(window, { key: 'Escape' });
		await fireEvent.keyDown(window, { key: 'Escape' });
		await fireEvent.click(screen.getByRole('button', { name: 'Continue →' }));
		await fireEvent.click(screen.getByRole('button', { name: 'Continue →' }));
		await fireEvent.input(screen.getByLabelText('Name'), { target: { value: 'My cash' } });
		await waitFor(() => expect(hasDirtyDrafts()).toBe(true));
		expect(await resolveDrafts('stay')).toBe(false);
		expect(screen.getByLabelText('Name')).toHaveValue('My cash');
	});

	it('keeps a pending submit owned after a canceled transition', async () => {
		const db = createTestDb();
		await runMigrations(db, migrations);
		const client = new BrowserDatabaseClient(db);
		const accountId = await client.accounts.create({ name: 'Cash', type: 'cash', currency: 'VND' });
		const editor = createDraftEditor(client, session, payloadFixture({ accountId }));
		editor.update(payloadFixture({ accountId, amount: '25k' }));
		await editor.flush();
		// A canceled transition must not retroactively release the submitting editor.
		expect(await prepareDraftAck(session, 'stay')).toBe(true);
		cancelDraftTransition();
		const result = await editor.submit(txFixture(editor.payload, 25000));
		expect(result).toMatchObject({ draftId: editor.id });
		expect(await db.query('SELECT COUNT(*) AS n FROM transactions')).toEqual([{ n: 1 }]);
		// No financial payloads appear in localStorage: durable input lives in the DB.
		expect(localStorage.length).toBe(0);
		// A submitted draft exposes its terminal result without a second ledger effect.
		const again = createDraftEditor(client, session, payloadFixture({ accountId, amount: '25k' }), editor.id);
		await expect(again.submit(txFixture(again.payload, 25000))).resolves.toMatchObject({ transactionId: result.transactionId });
		expect(await db.query('SELECT COUNT(*) AS n FROM transactions')).toEqual([{ n: 1 }]);
		expect(localStorage.length).toBe(0);
	});

	it('does not clear the onboarding draft when a durable editor is disposed', async () => {
		render(Onboarding);
		// The wizard's module-level step survives the previous unmount; Escape
		// walks back to step 1 the same way a user would (no-op when already there).
		await fireEvent.keyDown(window, { key: 'Escape' });
		await fireEvent.keyDown(window, { key: 'Escape' });
		await fireEvent.click(screen.getByRole('button', { name: 'Continue →' }));
		await fireEvent.click(screen.getByRole('button', { name: 'Continue →' }));
		await fireEvent.input(screen.getByLabelText('Name'), { target: { value: 'My cash' } });
		await waitFor(() => expect(hasDirtyDrafts()).toBe(true));
		const db = createTestDb();
		await runMigrations(db, migrations);
		const client = new BrowserDatabaseClient(db);
		const accountId = await client.accounts.create({ name: 'Cash', type: 'cash', currency: 'VND' });
		const disposable = createDraftEditor(client, session, payloadFixture({ accountId }));
		disposable.update(payloadFixture({ accountId, amount: '10k' }));
		await disposable.flush();
		await disposable.dispose();
		expect(await resolveDrafts('stay')).toBe(false); // the onboarding draft survives the teardown
		expect(screen.getByLabelText('Name')).toHaveValue('My cash');
		expect(localStorage.length).toBe(0);
	});
});
