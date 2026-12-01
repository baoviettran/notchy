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

	it('an untouched blank editor creates no draft row until it is really edited', async () => {
		const blank = payloadFixture({ accountId, amount: '', quickText: '' });
		const editor = createDraftEditor(client, session, blank);
		await editor.flush(); // settled with nothing to persist
		expect(await db.query('SELECT COUNT(*) AS n FROM transaction_drafts')).toEqual([{ n: 0 }]);
		editor.update(blank); // identical re-binding of the same blank input
		await editor.flush();
		expect(await db.query('SELECT COUNT(*) AS n FROM transaction_drafts')).toEqual([{ n: 0 }]);
		await editor.discard(); // nothing was ever persisted: no tombstone either
		expect(await db.query('SELECT COUNT(*) AS n FROM transaction_drafts')).toEqual([{ n: 0 }]);
		expect(await db.query('SELECT COUNT(*) AS n FROM draft_mutation_receipts')).toEqual([{ n: 0 }]);
		await editor.dispose();
		expect(await db.query('SELECT COUNT(*) AS n FROM transaction_drafts')).toEqual([{ n: 0 }]);
		// A meaningful user edit materializes the row with its default-only change.
		const typed = createDraftEditor(client, session, blank);
		typed.update({ ...blank, amount: '30k' });
		await typed.flush();
		expect(await db.query('SELECT COUNT(*) AS n FROM transaction_drafts')).toEqual([{ n: 1 }]);
		const row = await client.drafts.get(typed.id);
		if (!row || row.decoding !== 'supported') throw new Error('materialized draft missing');
		expect(row.payload.amount).toBe('30k');
		await typed.dispose();
	});

	it('a fresh editor with only non-amount fields writes nothing without the explicit option', async () => {
		// The same payload the conflict copy carries: its only content is fields the
		// heuristic deliberately ignores, so a fresh surface must stay unwritten.
		const carried = payloadFixture({ accountId, amount: '', quickText: '', payee: 'Market' });
		const editor = createDraftEditor(client, session, carried);
		await editor.flush(); // settled: nothing the heuristic considers content
		expect(await db.query('SELECT COUNT(*) AS n FROM transaction_drafts')).toEqual([{ n: 0 }]);
		editor.update(carried); // identical re-binding stays unwritten
		await editor.flush();
		expect(await db.query('SELECT COUNT(*) AS n FROM transaction_drafts')).toEqual([{ n: 0 }]);
		await editor.discard(); // no row was ever created, so no tombstone either
		expect(await db.query('SELECT COUNT(*) AS n FROM transaction_drafts')).toEqual([{ n: 0 }]);
		expect(await db.query('SELECT COUNT(*) AS n FROM draft_mutation_receipts')).toEqual([{ n: 0 }]);
		await editor.dispose();
		expect(await db.query('SELECT COUNT(*) AS n FROM transaction_drafts')).toEqual([{ n: 0 }]);
	});

	it('a conflict preserves input that the amount heuristic misses and still permits an explicit copy', async () => {
		const id = ulid();
		// No amount/quick text/base/transaction content: only the explicit
		// `initialContent` option can tell this carried copy to persist.
		const base = payloadFixture({ accountId, amount: '', quickText: '', payee: 'Market' });
		await client.drafts.upsert({ id, expectedRevision: 0, payload: base });
		// Two editors share one adapter (one lease owner); the first write moves
		// the stored revision, so the other editor's queued save collides.
		const first = createDraftEditor(client, session, base, id);
		const second = createDraftEditor(client, session, base, id);
		first.update({ ...base, amount: '26k' });
		await first.flush();
		// The second editor's save is now a stale revision: the conflict raises.
		await expect(second.flush()).rejects.toMatchObject({ code: 'draft_revision_conflict' });
		expect(second.state).toBe('conflict');
		expect(second.payload).toEqual(base); // input preserved exactly
		// The explicit copy persists the preserved input under a fresh id.
		const copy = createDraftEditor(new BrowserDatabaseClient(db), session, second.payload, undefined, { initialContent: true });
		await copy.flush();
		expect(await db.query('SELECT COUNT(*) AS n FROM transaction_drafts')).toEqual([{ n: 2 }]);
		const carried = await client.drafts.get(copy.id);
		if (!carried || carried.decoding !== 'supported') throw new Error('copy row missing');
		expect(carried.payload).toEqual(second.payload);
		await first.dispose();
		await second.dispose();
		await copy.dispose();
	});

	it('a hydration ownership conflict surfaces as a conflict state and recovers by copy', async () => {
		const id = ulid();
		const base = payloadFixture({ accountId, amount: '26k' });
		await client.drafts.upsert({ id, expectedRevision: 0, payload: base });
		// Another live webview owns the claim (the previous process before the restart).
		await client.drafts.claim(id);
		const conflicted = createDraftEditor(new BrowserDatabaseClient(db), session, base, id);
		await expect(conflicted.flush()).rejects.toMatchObject({ code: 'draft_ownership_conflict' });
		expect(conflicted.state).toBe('conflict');
		// Typing on the conflicted editor keeps the local input editable.
		conflicted.update({ ...base, amount: '27k' });
		expect(conflicted.payload.amount).toBe('27k');
		// Recovery: a fresh-id editor carries the preserved input as a new draft.
		const copy = createDraftEditor(new BrowserDatabaseClient(db), session, conflicted.payload);
		await copy.flush();
		const rows = await db.query<{ amount: string }>("SELECT json_extract(payload, '$.amount') AS amount FROM transaction_drafts");
		expect(rows).toHaveLength(2);
		expect(rows.some((row) => row.amount === '27k')).toBe(true);
		await conflicted.dispose();
		await copy.dispose();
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

	it('recovers a committed submit whose response was lost without posting twice', async () => {
		const editor = createDraftEditor(client, session, payloadFixture({ accountId }));
		editor.update(payloadFixture({ accountId, amount: '26k' }));
		await editor.flush();
		const transaction = txFixture(editor.payload, 26000);
		const realSubmit = client.drafts.submit.bind(client.drafts);
		let committed: { transactionId: string } | null = null;
		let lose = true;
		client.drafts.submit = async (input, options) => {
			const result = await realSubmit(input, options);
			committed = result;
			if (lose) { lose = false; throw new Error('response lost'); }
			return result;
		};
		await expect(editor.submit(transaction)).rejects.toThrow('response lost');
		expect(await db.query('SELECT COUNT(*) AS n FROM transactions')).toEqual([{ n: 1 }]);
		expect(editor.state).toBe('error');
		// Retrying the same request must recover the committed result: the row is
		// terminal, so the receipt — not another write — answers the retry.
		const retried = await editor.submit(transaction);
		expect(retried.transactionId).toBe(committed!.transactionId);
		expect(await db.query('SELECT COUNT(*) AS n FROM transactions')).toEqual([{ n: 1 }]);
		expect(editor.state).toBe('clean');
		expect(editor.isTerminal()).toBe(true);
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
