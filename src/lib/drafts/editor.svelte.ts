import type { AppDatabase } from '$lib/db/client';
import type { DraftPayloadV1, DraftSubmit, DraftSubmitResult } from '$lib/drafts/types';
import type { ProfileSession } from '$lib/profiles/types';
import { ulid } from '$lib/utils/id';

export type DraftEditorState = 'clean' | 'saving' | 'saved' | 'error' | 'conflict' | 'submitting';
type TransactionInput = DraftSubmit['transaction'];

export interface DraftEditorOptions {
	/**
	 * Treat the initial payload as carried user content, even when the
	 * amount/quick-text heuristic sees none. Conflict-copy and legacy-import
	 * paths pass `{ initialContent: true }` so the preserved input persists as a
	 * real draft; a fresh surface omits the option and stays unwritten until the
	 * user actually types.
	 */
	initialContent?: boolean;
}

export interface DraftEditor {
	id: string;
	readonly payload: DraftPayloadV1;
	readonly state: DraftEditorState;
	/** The conflict code behind `state === 'conflict'`, for distinct recovery UI. */
	readonly conflictCode: string | null;
	readonly session: ProfileSession;
	isTerminal(): boolean;
	update(payload: DraftPayloadV1): void;
	flush(): Promise<void>;
	submit(transaction: TransactionInput): Promise<DraftSubmitResult>;
	discard(): Promise<void>;
	dispose(): Promise<void>;
}

const AUTOSAVE_DEBOUNCE_MS = 250;
const MAX_RETAINED_OPERATION_IDS = 64;

/** Storage moved on independently of this webview: hold the local input and let the resolution path decide. */
function conflictCode(code: unknown): boolean {
	return code === 'draft_revision_conflict' || code === 'draft_ownership_conflict' || code === 'draft_terminal' || code === 'draft_unsupported';
}

function toState(error: unknown): DraftEditorState {
	return conflictCode((error as { code?: unknown } | undefined)?.code) ? 'conflict' : 'error';
}

function conflictCodeOf(error: unknown): string | null {
	const code = (error as { code?: unknown } | undefined)?.code;
	return typeof code === 'string' && conflictCode(code) ? code : null;
}

/** Key-sorted serialization so identical revisions hash identical request bodies (mirrors repo replay hashing). */
function canonical(value: unknown): string {
	if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
	if (value && typeof value === 'object') {
		const record = value as Record<string, unknown>;
		return '{' + Object.keys(record).filter((key) => record[key] !== undefined).sort()
			.map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',') + '}';
	}
	return JSON.stringify(value);
}

function deepClone(value: DraftPayloadV1): DraftPayloadV1 {
	return JSON.parse(JSON.stringify(value)) as DraftPayloadV1;
}

/** Whether a payload already carries user content worth a durable row without further typing. */
function carriesContent(value: DraftPayloadV1): boolean {
	return value.amount !== '' || value.quickText !== '' || value.baseTransaction !== null || value.transactionId !== null;
}

/** Key-sorted form of a payload for shape comparisons outside the editor class. */
export function canonicalPayload(value: unknown): string {
	return canonical(value);
}

class DurableDraftEditor implements DraftEditor {
	id: string;
	session: ProfileSession;
	private db: AppDatabase;
	private current = $state<DraftPayloadV1>(undefined as never);
	private editorState = $state<DraftEditorState>('clean');
	private conflictCodeState = $state<string | null>(null);
	private revision = 0;
	private typedSnapshot = '';
	private persistedSnapshot = '';
	/** A brand-new draft has no row on disk until its first acknowledged write lands. */
	private needsCreate: boolean;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private inFlight: { opId: string; snapshot: string } | null = null;
	private terminal = false;
	private unsupported = false;
	/** A submitted draft reopens one revision ahead of its original submit request. */
	private replayOffset = 0;
	private conflict: unknown = null;
	/** A failed hydration (held claim, missing row) is not recoverable by saving. */
	private hydrationFailure: unknown = null;
	private hydrated = false;
	/** Canonical payload at construction: divergence from it means the user typed. */
	private constructionSnapshot: string;
	/** A blank surface stays unwritten until the user actually types something. */
	private persistsByDefault: boolean;
	private ready: Promise<void>;
	private waiters: Array<{ resolve: () => void; reject: (error: unknown) => void }> = [];
	private operationIds = new Map<string, string>();
	private discardOperationId: string | null = null;
	private alive = true;

	constructor(db: AppDatabase, session: ProfileSession, initial: DraftPayloadV1, draftId?: string, options?: DraftEditorOptions) {
		this.db = db;
		this.session = { profileId: session.profileId, generation: session.generation };
		this.id = draftId ?? ulid();
		this.current = deepClone(initial);
		this.typedSnapshot = canonical(initial);
		this.constructionSnapshot = this.typedSnapshot;
		this.persistsByDefault = options?.initialContent ?? carriesContent(initial);
		// A taken-over draft starts from its stored revision; a brand-new id has
		// nothing on disk yet and only materializes when it actually persists.
		this.persistedSnapshot = this.typedSnapshot;
		this.needsCreate = !draftId;
		// Hydration failures (an held claim, a lost row) surface as a conflict state
		// instead of an orphaned rejection; flush() keeps rejecting it for callers.
		this.ready = draftId
			? this.hydrate(draftId).catch((error) => {
				this.hydrationFailure = error;
				this.markConflict(error);
				this.editorState = toState(error);
			})
			: Promise.resolve();
		editors.add(this);
	}

	get payload(): DraftPayloadV1 { return this.current; }
	get state(): DraftEditorState { return this.editorState; }
	get conflictCode(): string | null { return this.conflictCodeState; }

	/** True after a definitive submit; the draft's terminal result is final. */
	isTerminal(): boolean { return this.terminal; }

	private async hydrate(id: string): Promise<void> {
		const record = await this.db.drafts.get(id);
		if (!record) throw new Error(`draft not found: ${id}`);
		this.revision = record.revision;
		if (record.decoding !== 'supported') { this.unsupported = true; return; }
		if (record.status === 'active') {
			// Ownership travels through the adapter claim, never caller-supplied identity.
			await this.db.drafts.claim(id);
		} else if (record.status === 'submitted') {
			this.terminal = true;
			this.replayOffset = 1;
		} else this.terminal = true;
		this.hydrated = true;
	}

	update(payload: DraftPayloadV1): void {
		this.current = deepClone(payload);
		this.typedSnapshot = canonical(payload);
		// A retired draft keeps the input visible only; its record cannot take writes.
		if (this.terminal || this.unsupported || this.editorState === 'submitting') return;
		// An untouched blank surface (or an identical re-bind of its input) has
		// nothing to persist: no row, no timer.
		if (this.needsCreate && !this.persistsByDefault && !this.inFlight && this.typedSnapshot === this.constructionSnapshot) {
			this.cancelTimer();
			this.resolveWaiters();
			return;
		}
		if (this.typedSnapshot === this.persistedSnapshot && !this.needsCreate && !this.inFlight) {
			this.cancelTimer();
			if (this.editorState !== 'conflict') this.editorState = 'saved';
			this.resolveWaiters();
			return;
		}
		this.armTimer();
	}

	flush(): Promise<void> {
		if (!this.alive) return Promise.reject(new Error('draft editor detached'));
		if (this.state === 'conflict') return Promise.reject(this.conflict);
		if (this.terminal || this.unsupported) return Promise.resolve(); // a retired record cannot take writes; input stays put
		return new Promise<void>((resolve, reject) => {
			this.waiters.push({ resolve, reject });
			// A brand-new blank surface settles immediately (it has nothing to write).
			if (this.needsCreate && !this.persistsByDefault && this.settled() && !this.inFlight) { this.resolveWaiters(); return; }
			// Wait out hydration before declaring a taken-over draft settled, and
			// verify the stored row still matches: storage may have moved since.
			if (this.hydrated && this.settled()) { void this.verifyPersisted(); return; }
			this.cancelTimer();
			void this.start();
		});
	}

	async submit(transaction: TransactionInput): Promise<DraftSubmitResult> {
		if (!this.alive) throw new Error('draft editor detached');
		if (this.editorState === 'submitting') throw new Error('draft already submitting');
		// Persist the exact final payload first; a brand-new draft also writes its row.
		// A terminal row means an earlier submit committed but its response was lost:
		// replaying the stored receipt is the only safe recovery, never another write.
		try {
			await this.flush();
		} catch (error) {
			if (conflictCodeOf(error) === 'draft_terminal') return this.replaySubmit(transaction);
			throw error;
		}
		if (this.needsCreate) await this.save(this.typedSnapshot, this.current);
		// Freeze the exact final payload until a definitive result: the lifetime
		// `draft_submit` operation id is the persisted draft ULID itself.
		const frozen = this.typedSnapshot;
		this.editorState = 'submitting';
		try {
			const result = await this.db.drafts.submit({
				id: this.id,
				expectedRevision: this.revision - this.replayOffset,
				baseTransaction: this.current.baseTransaction,
				transaction
			}, { operationId: this.id });
			if (!this.alive) return result;
			this.revision = result.revision;
			this.terminal = true;
			this.persistedSnapshot = frozen;
			this.conflictCodeState = null;
			this.editorState = 'clean';
			this.resolveWaiters();
			return result;
		} catch (error) {
			if (!this.alive) throw error;
			if (!this.terminal) {
				// Validation committed nothing: the draft stays active and editable,
				// and the next edit or flush re-persists it at the live revision.
				this.persistedSnapshot = '';
			}
			this.markConflict(error);
			this.editorState = toState(error);
			this.rejectWaiters(error);
			throw error;
		}
	}

	/** Retrieve the stored result of a submit that already committed. */
	private async replaySubmit(transaction: TransactionInput): Promise<DraftSubmitResult> {
		this.editorState = 'submitting';
		try {
			const result = await this.db.drafts.submit({
				id: this.id,
				expectedRevision: this.revision - this.replayOffset,
				baseTransaction: this.current.baseTransaction,
				transaction
			}, { operationId: this.id });
			if (!this.alive) return result;
			this.revision = result.revision;
			this.terminal = true;
			this.persistedSnapshot = this.typedSnapshot;
			this.conflictCodeState = null;
			this.editorState = 'clean';
			this.resolveWaiters();
			return result;
		} catch (error) {
			if (!this.alive) throw error;
			this.markConflict(error);
			this.editorState = toState(error);
			this.rejectWaiters(error);
			throw error;
		}
	}

	private markConflict(error: unknown): void {
		if (conflictCodeOf(error)) {
			this.conflict = error;
			this.conflictCodeState = conflictCodeOf(error);
		}
	}

	async discard(): Promise<void> {
		if (this.terminal) { this.editorState = 'clean'; return; }
		// An untouched brand-new editor has no row: retiring it is a no-op.
		if (this.needsCreate && !this.persistsByDefault && !this.inFlight && this.typedSnapshot === this.constructionSnapshot) {
			this.editorState = 'clean';
			this.resolveWaiters();
			return;
		}
		this.cancelTimer();
		await this.flush().catch(() => {}); // settle the in-flight autosave first
		this.terminal = true;
		try {
			const id = this.discardOperationId ?? ulid();
			this.discardOperationId = id;
			await this.db.drafts.discard(this.id, this.revision, { operationId: id });
			this.revision += 1;
		} catch (error) {
			if (conflictCode((error as { code?: unknown } | undefined)?.code)) {
				const record = await this.db.drafts.get(this.id);
				if (record && record.status === 'active') {
					await this.db.drafts.discard(this.id, record.revision, { operationId: ulid() });
					this.revision = record.revision + 1;
				} else this.terminal = true; // already retired elsewhere
			} else {
				this.terminal = false; // the tombstone never landed; edits may continue
				this.armTimer();
				throw error;
			}
		}
		this.persistedSnapshot = this.typedSnapshot;
		this.editorState = 'clean';
		this.resolveWaiters();
	}

	async dispose(): Promise<void> {
		if (this.alive) {
			try { await this.flush(); } catch { /* never discard on failure: input stays */ }
			this.alive = false;
			this.cancelTimer();
			editors.delete(this);
			try { await this.db.drafts.release(this.id); } catch { /* lease already gone */ }
		} else editors.delete(this);
		this.resolveWaiters();
	}

	/** Release one editor: late native acks must not resolve a newer session's flush. */
	detach(): void {
		// Late native acks must not resolve a flush a newer session barrier no longer waits on.
		if (!this.alive) return;
		this.alive = false;
		editors.delete(this);
		this.cancelTimer();
		this.rejectWaiters(new Error('draft editor detached'));
	}

	private settled(): boolean { return this.typedSnapshot === this.persistedSnapshot && !this.inFlight; }

	/** A settled editor still verifies the stored row: storage may have moved since. */
	private async verifyPersisted(): Promise<void> {
		try {
			const record = await this.db.drafts.get(this.id);
			if (record && record.status !== 'active') { this.terminal = true; this.resolveWaiters(); return; }
			if (!record || record.revision !== this.revision) {
				throw Object.assign(new Error(`draft row diverged (stored ${record ? `revision ${record.revision}` : 'missing'} vs local ${this.revision})`), { code: 'draft_revision_conflict' });
			}
			this.resolveWaiters();
		} catch (error) {
			if (!this.alive) return;
			this.markConflict(error);
			this.editorState = toState(error); // a failed save never reports saved
			this.rejectWaiters(error);
		}
	}

	/** One queued mutation = one stable operation id until it is acknowledged. */

	private async start(): Promise<void> {
		if (this.inFlight || !this.alive || this.terminal || this.unsupported || this.editorState === 'submitting') return;
		try {
			await this.ready;
			if (!this.alive) return;
			if (this.terminal || this.unsupported) { this.resolveWaiters(); return; }
			if (this.hydrationFailure) {
				// Hydration never completed: the stored claim or row is the authority.
				this.rejectWaiters(this.hydrationFailure);
				return;
			}
			// A brand-new editor only writes real user content (or the carried copy).
			const mustCreate = this.needsCreate && (this.persistsByDefault || this.typedSnapshot !== this.constructionSnapshot);
			if (this.typedSnapshot !== this.persistedSnapshot || mustCreate) {
				await this.save(this.typedSnapshot, this.current);
			}
			if (this.typedSnapshot === this.persistedSnapshot) { this.conflictCodeState = null; this.editorState = 'saved'; this.resolveWaiters(); }
			else void this.start(); // newer typing queued behind this ack: never dropped
		} catch (error) {
			if (!this.alive) return;
			this.markConflict(error);
			this.editorState = toState(error);
			// A failed save never reports saved and blocks every open flush.
			this.rejectWaiters(error);
		}
	}

	private async save(snapshot: string, payload: DraftPayloadV1): Promise<void> {
		const key = `${this.revision}:${snapshot}`;
		let opId = this.operationIds.get(key);
		if (!opId) {
			opId = ulid();
			this.operationIds.set(key, opId);
			for (const stale of [...this.operationIds.keys()]) { if (this.operationIds.size <= MAX_RETAINED_OPERATION_IDS) break; this.operationIds.delete(stale); }
		}
		this.inFlight = { opId, snapshot };
		this.editorState = 'saving';
		try {
			const record = await this.db.drafts.upsert({ id: this.id, expectedRevision: this.revision, payload: deepClone(payload) }, { operationId: opId });
			this.inFlight = null;
			if (!this.alive) return;
			this.revision = record.revision;
			this.persistedSnapshot = snapshot;
			this.needsCreate = false;
		} catch (error) {
			this.inFlight = null;
			throw error;
		}
	}

	private armTimer(): void {
		this.cancelTimer();
		this.timer = setTimeout(() => { this.timer = undefined; void this.start(); }, AUTOSAVE_DEBOUNCE_MS);
	}

	private cancelTimer(): void {
		if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined; }
	}

	private resolveWaiters(): void {
		const settled = this.waiters;
		this.waiters = [];
		for (const waiter of settled) waiter.resolve();
	}

	private rejectWaiters(error: unknown): void {
		const settled = this.waiters;
		this.waiters = [];
		for (const waiter of settled) waiter.reject(error);
	}
}

const editors = new Set<DurableDraftEditor>();

/** Async hydration happens inside; the editor object is usable immediately. */
export function createDraftEditor(db: AppDatabase, session: ProfileSession, initial: DraftPayloadV1, draftId?: string, options?: DraftEditorOptions): DraftEditor {
	return new DurableDraftEditor(db, session, initial, draftId, options);
}

function matchesSession(editor: DurableDraftEditor, session: ProfileSession | null): boolean {
	return !session || (editor.session.profileId === session.profileId && editor.session.generation === session.generation);
}

/**
 * The profile/window barrier seam: durable editors persist before the
 * sync dirty-state acknowledgment, and a failure blocks the transition.
 */
export async function flushDurableDrafts(session: ProfileSession | null): Promise<void> {
	const targets = [...editors].filter((editor) => matchesSession(editor, session));
	await Promise.all(targets.map((editor) => editor.flush()));
}

/** The handoff's discard choice: retire every unhappily saved draft. */
export async function discardDurableDrafts(session: ProfileSession | null): Promise<void> {
	const targets = [...editors].filter((editor) => matchesSession(editor, session));
	await Promise.all(targets.map((editor) => editor.discard()));
}

/** Late saves of the previous profile session must not mutate the next one. */
export function detachDurableEditors(): void {
	for (const editor of [...editors]) editor.detach();
}
