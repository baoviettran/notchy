import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEditorDraft, registerDraft, resolveDrafts, markDraftChanged, cancelDraftTransition, prepareDraftAck, commitDraftTransition, isDraftsFrozen } from '$lib/profiles/drafts.svelte';
import { createDraftEditor, detachDurableEditors, flushDurableDrafts } from '$lib/drafts/editor.svelte';
import { draftDbFixture, other, payloadFixture } from './helpers/draft-fixture';

const session = { profileId: 'A', generation: 'g1' };

describe('profile draft barrier', () => {
	it('keeps a dirty form intact when the user cancels', async () => {
		const discard = vi.fn();
		const unregister = registerDraft('form-1', () => true, discard);
		expect(await resolveDrafts('cancel')).toBe(false);
		expect(discard).not.toHaveBeenCalled();
		unregister();
	});
	it('discards only when the draft has not changed while resolving', async () => {
		const discard = vi.fn();
		let dirty = true;
		const unregister = registerDraft('form-2', () => dirty, () => { dirty = false; discard(); });
		const pending = resolveDrafts('discard');
		markDraftChanged('form-2');
		expect(await pending).toBe(false);
		expect(discard).not.toHaveBeenCalled();
		expect(await resolveDrafts('discard')).toBe(true);
		expect(discard).toHaveBeenCalledOnce();
		unregister();
	});
	it('preserves acknowledged drafts when another window cancels, then discards only on commit', async () => {
		let value = 'unsaved';
		const discard = vi.fn(() => { value = ''; });
		const unregister = registerDraft('two-window-draft', () => value !== '', discard);
		expect(await prepareDraftAck(session, 'discard')).toBe(true);
		expect(value).toBe('unsaved');
		cancelDraftTransition();
		expect(value).toBe('unsaved');
		expect(discard).not.toHaveBeenCalled();
		expect(await prepareDraftAck(session, 'discard')).toBe(true);
		commitDraftTransition();
		expect(value).toBe('');
		expect(discard).toHaveBeenCalledOnce();
		unregister();
	});
	it('freezes acknowledged inputs until cancellation releases them', async () => {
		const unregister = registerDraft('form-3', () => false, vi.fn());
		expect(await prepareDraftAck(session, 'discard')).toBe(true);
		expect(isDraftsFrozen()).toBe(true);
		cancelDraftTransition();
		expect(isDraftsFrozen()).toBe(false);
		unregister();
	});
});


describe('editor draft tracking', () => {
  it('blocks a transition only for changed input and retains it after a failed save', async () => {
    let value = '';
    const discard = vi.fn(() => { value = ''; });
    const draft = createEditorDraft('editor-failed-save', () => value, discard);
    expect(await resolveDrafts('stay')).toBe(true);
    value = '123'; draft.changed();
    expect(await resolveDrafts('stay')).toBe(false);
    expect(value).toBe('123');
    draft.unregister();
  });
  it('clears dirtiness after a successful save without discarding another editor', async () => {
    let first = ''; let second = '';
    const a = createEditorDraft('editor-save-a', () => first, () => { first = ''; });
    const b = createEditorDraft('editor-save-b', () => second, () => { second = ''; });
    first = 'saved'; a.changed(); second = 'unsaved'; b.changed();
    a.saved();
    expect(await resolveDrafts('stay')).toBe(false);
    await resolveDrafts('discard');
    expect(first).toBe('saved');
    expect(second).toBe('');
    a.unregister(); b.unregister();
  });
});


describe('durable profile draft barrier', () => {
	beforeEach(() => detachDurableEditors());
	afterEach(() => detachDurableEditors());

	it('does wait for the final draft flush before switching profiles', async () => {
		let transitionAcknowledged = false;
		const fixture = draftDbFixture();
		fixture.hold();
		const editor = createDraftEditor(fixture.db, session, payloadFixture());
		vi.useFakeTimers();
		try {
			editor.update(payloadFixture({ amount: '30k' }));
			await vi.advanceTimersByTimeAsync(250); // the final autosave is in flight
			expect(editor.state).toBe('saving');
			const switcher = (async () => {
				await flushDurableDrafts(session);
				transitionAcknowledged = await prepareDraftAck(session, 'stay');
			})();
			await Promise.resolve();
			// While the final autosave is in flight the switch is not acknowledged.
			expect(transitionAcknowledged).toBe(false);
			fixture.gate().resolve();
			await switcher;
			expect(transitionAcknowledged).toBe(true);
			expect(editor.state).toBe('saved');
		} finally { vi.useRealTimers(); }
	});

	it('blocks the acknowledgment when the final flush fails and keeps the input', async () => {
		let transitionAcknowledged: boolean | null = null;
		const fixture = draftDbFixture();
		fixture.hold();
		const editor = createDraftEditor(fixture.db, session, payloadFixture({ amount: '30k' }));
		editor.update(payloadFixture({ amount: '30k' }));
		vi.useFakeTimers();
		try {
			await vi.advanceTimersByTimeAsync(250);
			const switcher = (async () => {
				try { await flushDurableDrafts(session); } catch { return; } // blocked
				transitionAcknowledged = await prepareDraftAck(session, 'stay');
			})();
			await Promise.resolve();
			expect(transitionAcknowledged).toBe(null);
			fixture.gate().reject(new Error('offline'));
			await expect(switcher).resolves.toBeUndefined();
			expect(transitionAcknowledged).toBe(null); // never acknowledged
			expect(editor.state).toBe('error');
			expect(editor.payload.amount).toBe('30k'); // input is never cleared
		} finally { vi.useRealTimers(); }
	});

	it('is not held by a slow save of another profile and acks the current one', async () => {
		let currentAcknowledged = false;
		const late = draftDbFixture();
		late.hold();
		const lateEditor = createDraftEditor(late.db, session, payloadFixture());
		vi.useFakeTimers();
		try {
			lateEditor.update(payloadFixture({ amount: '30k' }));
			await vi.advanceTimersByTimeAsync(250);
			const switcher = (async () => {
				await flushDurableDrafts(other); // profile B only
				currentAcknowledged = await prepareDraftAck(other, 'stay');
			})();
			await vi.advanceTimersByTimeAsync(0);
			// B acks without waiting for A's parked save.
			await expect(switcher).resolves.toBeUndefined();
			expect(currentAcknowledged).toBe(true);
			expect(lateEditor.state).toBe('saving'); // A is still pending but isolated
			late.gate().resolve();
			await flushDurableDrafts(session);
			expect(lateEditor.state).toBe('saved');
		} finally { vi.useRealTimers(); }
	});

	it('editor teardown cannot clear another draft', async () => {
		let sync = 'unsaved';
		const discard = vi.fn(() => { sync = ''; });
		const syncDraft = createEditorDraft('sync-form', () => sync, discard);
		sync = 'touched';
		syncDraft.changed();
		const first = createDraftEditor(draftDbFixture().db, session, payloadFixture());
		const survivor = draftDbFixture();
		const second = createDraftEditor(survivor.db, session, payloadFixture());
		second.update(payloadFixture({ amount: '30k' }));
		survivor.plannedFailure(new Error('offline'));
		vi.useFakeTimers();
		try {
			await vi.advanceTimersByTimeAsync(250);
			await first.dispose();
			expect(syncDraft.isDirty()).toBe(true); // the sync draft keeps its input
			expect(sync).toBe('touched');
			expect(discard).not.toHaveBeenCalled();
			// The surviving editor is still flushable through the session barrier.
			await expect(flushDurableDrafts(session)).rejects.toThrow('offline');
			survivor.clearFailure();
			await expect(flushDurableDrafts(session)).resolves.toBeUndefined();
			expect(second.state).toBe('saved');
			expect(survivor.discards).toHaveLength(0); // dispose tears down one editor's lease, never drafts
		} finally { vi.useRealTimers(); }
	});
});
