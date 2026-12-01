import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
	const handlers = new Map<string, (event: { payload: unknown }) => void>();
	const invoke = vi.fn();
	const listen = vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
		handlers.set(name, handler);
		return () => { handlers.delete(name); };
	});
	return { handlers, invoke, listen };
});
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: mocks.listen }));

import { requestProfileTransition, installProfileWindowListeners, type DraftChoice } from '$lib/profiles/windows';
import { createDraftEditor, detachDurableEditors } from '$lib/drafts/editor.svelte';
import { draftDbFixture, payloadFixture } from './helpers/draft-fixture';

const session = { profileId: 'A', generation: 'g1' };

beforeEach(() => { mocks.handlers.clear(); mocks.invoke.mockReset(); });
afterEach(() => detachDurableEditors());

/** Drain enough microtasks for the respond chain to reach its next await. */
async function settleRespond(): Promise<void> { for (let i = 0; i < 25; i++) await Promise.resolve(); }

describe('profile window transition', () => {
	it('keeps a ready event emitted before prepare returns', async () => {
		mocks.invoke.mockImplementation(async (command: string) => {
			if (command === 'profile_prepare_transition') {
				mocks.handlers.get('profile:transition-ready')?.({ payload: { requestId: 'request-1', transitionToken: 'token-1' } });
				return { requestId: 'request-1', expectedSession: session, requiredLabels: ['main'] };
			}
		});
		const pending = await requestProfileTransition(session);
		expect(await pending.token).toBe('token-1');
		expect(mocks.handlers.has('profile:transition-ready')).toBe(false);
	});
});

describe('app preference updates', () => {
	it('applies broadcasts in a second window and releases the listener', async () => {
		const { installAppPreferencesListener } = await import('$lib/profiles/windows');
		const onChange = vi.fn();
		const dispose = await installAppPreferencesListener(onChange);
		const preferences = { locale: 'vi', theme: 'dark' };
		mocks.handlers.get('app:preferences-changed')?.({ payload: preferences });
		expect(onChange).toHaveBeenCalledWith(preferences);
		dispose();
		expect(mocks.handlers.has('app:preferences-changed')).toBe(false);
	});
});


describe('profile window prepare-transition flush barrier', () => {
	/** The last `profile_ack_transition` args the production respond path sent. */
	let lastAck: { dirty: boolean; resolved: boolean } | null = null;

	function wireInvoke(currentRequest: unknown = null): void {
		mocks.invoke.mockReset();
		mocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
			if (command === 'profile_ack_transition') {
				lastAck = { dirty: args.dirty as boolean, resolved: args.resolved as boolean };
				return {};
			}
			if (command === 'profile_window_ready') return currentRequest;
			if (command === 'profile_prepare_transition') {
				return { requestId: 'request-1', expectedSession: session, requiredLabels: ['main'] };
			}
			return undefined;
		});
	}
	const prepare = () => {
		mocks.handlers.get('profile:prepare-transition')?.({ payload: { requestId: 'request-1', expectedSession: session, requiredLabels: ['main'] } });
	};

	beforeEach(() => { lastAck = null; });

	it('does not acknowledge the transition until the final draft flush resolves', async () => {
		wireInvoke();
		const fixture = draftDbFixture();
		fixture.hold();
		const teardown = await installProfileWindowListeners({
			currentSession: () => session,
			choose: async () => 'stay' as DraftChoice,
			onSessionChanged: () => {}
		});
		const editor = createDraftEditor(fixture.db, session, payloadFixture());
		vi.useFakeTimers();
		try {
			editor.update(payloadFixture({ amount: '30k' }));
			await vi.advanceTimersByTimeAsync(250); // the final autosave is in flight
			expect(editor.state).toBe('saving');
			prepare();
			await settleRespond();
			expect(lastAck).toBe(null); // nothing was acknowledged while the flush pends
			fixture.gate().resolve();
			await settleRespond();
			await settleRespond();
			expect(lastAck).toMatchObject({ dirty: false, resolved: true });
		} finally {
			vi.useRealTimers();
			editor.dispose();
			teardown();
		}
	});

	it('blocks the transition acknowledgment when the final draft flush fails', async () => {
		wireInvoke();
		const fixture = draftDbFixture();
		fixture.hold();
		const teardown = await installProfileWindowListeners({
			currentSession: () => session,
			choose: async () => 'stay' as DraftChoice,
			onSessionChanged: () => {}
		});
		const editor = createDraftEditor(fixture.db, session, payloadFixture());
		editor.update(payloadFixture({ amount: '30k' }));
		vi.useFakeTimers();
		try {
			await vi.advanceTimersByTimeAsync(250);
			prepare();
			await settleRespond();
			fixture.gate().reject(new Error('offline'));
			await settleRespond();
			await settleRespond();
			// The failing flush must answer the coordinator with an unresolved ack.
			expect(lastAck).toMatchObject({ dirty: true, resolved: false });
			expect(editor.payload.amount).toBe('30k');
		} finally {
			vi.useRealTimers();
			editor.dispose();
			teardown();
		}
	});
});
