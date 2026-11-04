import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDraftEditor, detachDurableEditors, flushDurableDrafts } from '$lib/drafts/editor.svelte';
import type { ProfileSession } from '$lib/profiles/types';
import { BrowserDatabaseClient } from '$lib/db/browser/client';
import { createTestDb } from './helpers/test-db';
import { runMigrations } from '$lib/db/browser/migrations/runner';
import { migrations } from '$lib/db/browser/migrations';
import { ulid } from '$lib/utils/id';
import { draftDbFixture, other, payloadFixture, session, txFixture } from './helpers/draft-fixture';

describe('durable draft editor', () => {
	beforeEach(() => { vi.useFakeTimers(); detachDurableEditors(); });
	afterEach(() => { detachDurableEditors(); vi.useRealTimers(); });

	it('autosaves after 250 ms of inactivity and not sooner', async () => {
		const fixture = draftDbFixture();
		const editor = createDraftEditor(fixture.db, session, payloadFixture());
		editor.update(payloadFixture({ amount: '30k' }));
		await vi.advanceTimersByTimeAsync(100);
		expect(fixture.upserts).toHaveLength(0);
		expect(editor.state).not.toBe('saved');
		await vi.advanceTimersByTimeAsync(150);
		expect(fixture.upserts).toHaveLength(1);
		expect(fixture.upserts[0].input).toMatchObject({ expectedRevision: 0, payload: { amount: '30k' } });
		expect(fixture.upserts[0].options?.operationId).toBeTypeOf('string');
		expect(editor.state).toBe('saved');
	});

	it('persists immediately on an explicit flush and coalesces debounce churn', async () => {
		const fixture = draftDbFixture();
		const editor = createDraftEditor(fixture.db, session, payloadFixture());
		editor.update(payloadFixture({ amount: '30k' }));
		editor.update(payloadFixture({ amount: '31k' }));
		await vi.advanceTimersByTimeAsync(150);
		await editor.flush();
		expect(fixture.upserts).toHaveLength(1);
		expect(fixture.upserts[0].input.payload.amount).toBe('31k');
		expect(editor.state).toBe('saved');
	});

	it('does not drop newer typing while a save is in flight', async () => {
		const fixture = draftDbFixture();
		fixture.hold();
		const editor = createDraftEditor(fixture.db, session, payloadFixture());
		editor.update(payloadFixture({ amount: '30k' }));
		await vi.advanceTimersByTimeAsync(250);
		expect(fixture.upserts).toHaveLength(1);
		editor.update(payloadFixture({ amount: '35k' }));
		expect(fixture.upserts).toHaveLength(1);
		fixture.gate().resolve();
		await editor.flush();
		expect(fixture.upserts).toHaveLength(2);
		expect(fixture.upserts[1].input).toMatchObject({ expectedRevision: 1, payload: { amount: '35k' } });
		expect(editor.state).toBe('saved');
	});

	it('keeps one stable operation id per queued mutation until it is acknowledged', async () => {
		const fixture = draftDbFixture();
		const editor = createDraftEditor(fixture.db, session, payloadFixture());
		editor.update(payloadFixture({ amount: '30k' }));
		fixture.plannedFailure(new Error('offline'));
		await vi.advanceTimersByTimeAsync(250);
		expect(fixture.upserts).toHaveLength(1);
		expect(editor.state).toBe('error');
		// The retry carries the same queued mutation: same request, same op id.
		await expect(editor.flush()).rejects.toThrow('offline');
		expect(fixture.upserts).toHaveLength(2);
		expect(fixture.upserts[1].options?.operationId).toBe(fixture.upserts[0].options?.operationId);
		// After the retry lands the queued mutation is acknowledged.
		fixture.clearFailure();
		await editor.flush();
		expect(fixture.upserts).toHaveLength(3);
		expect(fixture.upserts[2].options?.operationId).toBe(fixture.upserts[0].options?.operationId);
		expect(editor.state).toBe('saved');
		// A newer edit is a new queued mutation once the previous one was acknowledged.
		editor.update(payloadFixture({ amount: '35k' }));
		await editor.flush();
		expect(fixture.upserts).toHaveLength(4);
		expect(fixture.upserts[3].options?.operationId).not.toBe(fixture.upserts[0].options?.operationId);
	});

	it('never reports a failed save as saved and blocks the flush until it settles', async () => {
		const fixture = draftDbFixture();
		const editor = createDraftEditor(fixture.db, session, payloadFixture());
		editor.update(payloadFixture({ amount: '33k' }));
		fixture.plannedFailure(new Error('offline'));
		await vi.advanceTimersByTimeAsync(250);
		expect(editor.state).toBe('error');
		await expect(editor.flush()).rejects.toThrow('offline');
		await expect(flushDurableDrafts(session)).rejects.toThrow('offline');
		expect(editor.state).toBe('error');
		expect(editor.payload.amount).toBe('33k');
	});

	it('keeps local input on a revision conflict and raises it out of the barrier', async () => {
		const fixture = draftDbFixture();
		const editor = createDraftEditor(fixture.db, session, payloadFixture({ amount: '30k' }));
		editor.update(payloadFixture({ amount: '30k' }));
		fixture.plannedFailure(Object.assign(new Error('stale'), { code: 'draft_revision_conflict' }));
		await vi.advanceTimersByTimeAsync(250);
		expect(editor.state).toBe('conflict');
		await expect(editor.flush()).rejects.toMatchObject({ code: 'draft_revision_conflict' });
		expect(editor.payload.amount).toBe('30k');
	});

	it('writes nothing after a definitive submit retires the draft', async () => {
		const fixture = draftDbFixture();
		const editor = createDraftEditor(fixture.db, session, payloadFixture());
		const tx = txFixture(payloadFixture(), 25000);
		const pending = editor.submit(tx);
		// The submit's own pre-persist is the editor's only write.
		await expect(pending).resolves.toMatchObject({ draftId: editor.id, transactionId: 'transaction-1' });
		editor.update(payloadFixture({ amount: '90k' }));
		await vi.advanceTimersByTimeAsync(250);
		expect(fixture.upserts).toHaveLength(1);
		expect(fixture.upserts[0].input).toMatchObject({ expectedRevision: 0 });
		expect(editor.state).not.toBe('saving');
	});
});

describe('durable adapters against the real browser client', () => {
	let db: ReturnType<typeof createTestDb>;
	let client: BrowserDatabaseClient;
	let accountId: string;
	beforeEach(async () => {
		db = createTestDb(); await runMigrations(db, migrations); client = new BrowserDatabaseClient(db);
		accountId = await client.accounts.create({ name: 'Cash', type: 'cash', currency: 'VND' });
	});
	afterEach(() => detachDurableEditors());

	it('claims a taken-over draft before autosave and releases the lease after flush', async () => {
		const id = ulid();
		const base = payloadFixture({ accountId });
		await client.drafts.upsert({ id, expectedRevision: 0, payload: base });
		// Ownership is per live adapter instance: the old lease must go first.
		await client.drafts.release(id);
		// A fresh adapter owns nothing yet: the editor must claim before updating.
		const editor = createDraftEditor(new BrowserDatabaseClient(db), session, base, id);
		editor.update({ ...base, amount: '26k' });
		await editor.flush();
		const record = await client.drafts.get(id);
		if (!record || record.decoding !== 'supported') throw new Error('draft missing after flush');
		expect(record).toMatchObject({ revision: 2, status: 'active' });
		expect(record.payload.amount).toBe('26k');
		await editor.dispose();
		const incoming = new BrowserDatabaseClient(db);
		await incoming.drafts.claim(id); // succeeds only after the released lease
	});

	it('submits once with the draft ulid as its lifetime operation id and replays it on reopen', async () => {
		const editor = createDraftEditor(client, session, payloadFixture({ accountId }));
		editor.update(payloadFixture({ accountId, amount: '26k' }));
		await editor.flush();
		const transaction = txFixture(editor.payload, 26000);
		const result = await editor.submit(transaction);
		expect(result).toMatchObject({ draftId: editor.id, revision: 2 });
		const receipts = await db.query<{ operation_id: string; command: string }>("SELECT operation_id, command FROM draft_mutation_receipts WHERE command='submit'");
		expect(receipts).toHaveLength(1);
		expect(receipts[0].operation_id).toBe(editor.id);
		expect(await db.query('SELECT COUNT(*) AS n FROM transactions')).toEqual([{ n: 1 }]);

		const reopened = new BrowserDatabaseClient(db);
		const record = await reopened.drafts.get(editor.id);
		if (!record || record.decoding !== 'supported') throw new Error('submitted draft missing on reopen');
		expect(record).toMatchObject({ status: 'submitted', submittedTransactionId: result.transactionId });
		const again = createDraftEditor(reopened, session, record.payload, editor.id);
		const replayed = await again.submit(transaction);
		expect(replayed).toMatchObject({ transactionId: result.transactionId });
		expect(await db.query('SELECT COUNT(*) AS n FROM transactions')).toEqual([{ n: 1 }]);
	});

	it('leaves the active draft editable and receipt-less when validation rejects before commit', async () => {
		const editor = createDraftEditor(client, session, payloadFixture({ accountId, currency: 'USD' }));
		editor.update(payloadFixture({ accountId, currency: 'USD', amount: '25k' }));
		await editor.flush();
		const transaction = txFixture(editor.payload, 25000);
		await expect(editor.submit(transaction)).rejects.toMatchObject({ code: 'invalid_input' });
		expect((await client.drafts.get(editor.id))?.status).toBe('active');
		expect(await db.query("SELECT COUNT(*) AS n FROM draft_mutation_receipts WHERE command='submit'")).toEqual([{ n: 0 }]);
		expect(await db.query('SELECT COUNT(*) AS n FROM transactions')).toEqual([{ n: 0 }]);
		// Same lifetime operation id, repaired payload: the retry is a fresh request.
		editor.update(payloadFixture({ accountId }));
		await editor.flush();
		const result = await editor.submit(txFixture(editor.payload, 25000));
		expect(result).toMatchObject({ draftId: editor.id, revision: 3 });
		expect(await db.query('SELECT COUNT(*) AS n FROM transactions')).toEqual([{ n: 1 }]);
	});
});

describe('durable flush barrier', () => {
	beforeEach(() => { vi.useFakeTimers(); detachDurableEditors(); });
	afterEach(() => { detachDurableEditors(); vi.useRealTimers(); });

	it('waits for a slow same-session editor and releases its lease after the final flush', async () => {
		const fixture = draftDbFixture();
		fixture.hold();
		const editor = createDraftEditor(fixture.db, session, payloadFixture());
		editor.update(payloadFixture({ amount: '30k' }));
		await vi.advanceTimersByTimeAsync(250);
		const barrier = flushDurableDrafts(session);
		let flushed = false;
		void barrier.then(() => { flushed = true; });
		await Promise.resolve();
		expect(flushed).toBe(false);
		fixture.gate().resolve();
		await barrier;
		expect(flushed).toBe(true);
		expect(editor.state).toBe('saved');
		await editor.dispose();
		expect(fixture.log.at(-1)).toBe(`release ${editor.id}`); // the lease lasts until the flush settles
	});

	it('does not let a slow profile A save hold the profile B barrier', async () => {
		const late = draftDbFixture();
		late.hold();
		const lateEditor = createDraftEditor(late.db, session, payloadFixture());
		lateEditor.update(payloadFixture({ amount: '30k' }));
		await vi.advanceTimersByTimeAsync(250);
		expect(late.upserts).toHaveLength(1);
		// B's barrier runs while A's final autosave is still parked.
		await expect(flushDurableDrafts(other)).resolves.toBeUndefined();
		expect(lateEditor.state).toBe('saving');
		late.gate().resolve();
		await expect(flushDurableDrafts(session)).resolves.toBeUndefined();
		expect(lateEditor.state).toBe('saved');
	});

	it('blocks the transition barrier when the flush fails and preserves the input', async () => {
		const fixture = draftDbFixture();
		const editor = createDraftEditor(fixture.db, session, payloadFixture({ amount: '30k' }));
		editor.update(payloadFixture({ amount: '30k' }));
		fixture.plannedFailure(new Error('offline'));
		await vi.advanceTimersByTimeAsync(250);
		await expect(flushDurableDrafts(session)).rejects.toThrow('offline');
		expect(editor.payload.amount).toBe('30k');
	});

	it('releasing a failing editor leaves the other editor flushable', async () => {
		const first = draftDbFixture();
		const second = draftDbFixture();
		const a = createDraftEditor(first.db, session, payloadFixture());
		const b = createDraftEditor(second.db, session, payloadFixture());
		b.update(payloadFixture({ amount: '44k' }));
		second.plannedFailure(new Error('offline'));
		await vi.advanceTimersByTimeAsync(250);
		expect(await a.dispose()).toBeUndefined();
		await expect(flushDurableDrafts(session)).rejects.toThrow('offline'); // b errored
		second.clearFailure();
		await expect(flushDurableDrafts(session)).resolves.toBeUndefined();
		expect(b.state).toBe('saved');
	});
});
