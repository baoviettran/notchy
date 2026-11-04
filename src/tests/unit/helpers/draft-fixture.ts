import type { DraftOps, AppDatabase } from '$lib/db/client';
import type { DraftPayloadV1, DraftSubmit, DraftSubmitResult, DraftWrite, DraftRecord } from '$lib/drafts/types';
import type { MutationOptions } from '$lib/native/mutation-intent';
import type { ProfileSession } from '$lib/profiles/types';

export const session: ProfileSession = { profileId: 'A', generation: 'g1' };
export const other: ProfileSession = { profileId: 'B', generation: 'g2' };

export function payloadFixture(overrides: Partial<DraftPayloadV1> = {}): DraftPayloadV1 {
	return {
		version: 1, surface: 'full', mode: 'new', transactionId: null, baseTransaction: null,
		kind: 'expense', amount: '25k', date: '2026-10-26', accountId: 'account-1',
		transferAccountId: '', refundOfId: '', tagId: '', payee: '', description: '',
		quickText: '', parsingLocale: 'en', currency: 'VND', ...overrides
	};
}

export const txFixture = (payload: DraftPayloadV1, amount: number): DraftSubmit['transaction'] => ({
	kind: 'expense', date: payload.date, amount, account_id: payload.accountId,
	transfer_account_id: null, refund_of_id: null, tag_id: null, payee: null, description: null
});

type UpsertCall = { input: DraftWrite; options?: MutationOptions };
type SubmitCall = { input: DraftSubmit; options?: MutationOptions };

export interface DraftDbFixture {
	db: AppDatabase;
	upserts: UpsertCall[];
	submits: SubmitCall[];
	releases: string[];
	discards: string[];
	log: string[];
	/** Park every upsert behind a gate instead of resolving immediately. */
	hold(): void;
	/** Fail every upsert with this error until `clearFailure` runs. */
	plannedFailure(error: unknown): void;
	clearFailure(): void;
	gate(): { resolve: () => void; reject: (error: unknown) => void };
}

/** DraftOps stand-in: monotonic revisions, conflict codes and a holdable save. */
export function draftDbFixture(): DraftDbFixture {
	const upserts: UpsertCall[] = [];
	const submits: SubmitCall[] = [];
	const releases: string[] = [];
	const discards: string[] = [];
	const log: string[] = [];
	const parked: Array<(record: DraftRecord) => void> = [];
	const parkedErrors: Array<(error: unknown) => void> = [];
	let parking = false;
	let planned: unknown = null;
	let revision = 0;
	let status: DraftRecord['status'] = 'active';
	let stored: DraftPayloadV1 | null = null;
	const record = (): DraftRecord => ({
		id: 'draft-1', revision, status, createdAt: 'now', updatedAt: 'now', submittedTransactionId: null,
		decoding: 'supported', payloadVersion: 1, payload: { ...(stored ?? payloadFixture()) }
	}) as DraftRecord;
	async function upsert(input: DraftWrite, options?: MutationOptions): Promise<DraftRecord> {
		upserts.push({ input, options });
		log.push(`upsert op=${options?.operationId ?? ''} rev=${input.expectedRevision} amount=${input.payload.amount}`);
		if (input.expectedRevision !== revision) throw Object.assign(new Error('stale'), { code: 'draft_revision_conflict' });
		stored = { ...input.payload };
		if (planned) throw planned;
		if (parking) return await new Promise<DraftRecord>((resolve, reject) => { parked.push(resolve); parkedErrors.push(reject); });
		revision = input.expectedRevision + 1;
		log.push(`stored rev=${revision}`);
		return record();
	}
	async function submit(input: DraftSubmit, options?: MutationOptions): Promise<DraftSubmitResult> {
		submits.push({ input, options });
		log.push('submit');
		status = 'submitted';
		return { draftId: input.id, transactionId: 'transaction-1', revision: input.expectedRevision + 1 };
	}
	/** Opened gates settle the oldest parked save with the revision it queued. */
	const gate = (): { resolve: () => void; reject: (error: unknown) => void } => {
		if (!parked.length) throw new Error('no in-flight upsert to release');
		return {
			resolve: () => {
				const settled = parked.splice(0);
				parking = false;
				for (const settle of settled) { revision += 1; settle(record()); }
			},
			reject: (error: unknown) => {
				const rejected = parkedErrors.splice(0);
				parking = false;
				for (const settle of rejected) settle(error);
			}
		};
	};
	return {
		db: {
			drafts: {
				list: async () => status === 'active' ? [record()] : [],
				get: async () => record(),
				baseline: async () => { throw new Error('unused'); },
				claim: async () => record(),
				release: async (id: string) => { releases.push(id); log.push(`release ${id}`); },
				upsert,
				discard: async (id: string) => { discards.push(id); log.push(`discard ${id}`); status = 'discarded'; revision += 1; },
				submit
			} satisfies DraftOps
		} as unknown as AppDatabase,
		upserts, submits, releases, discards, log,
		hold: () => { parking = true; },
		plannedFailure: (error: unknown) => { planned = error; },
		clearFailure: () => { planned = null; },
		gate
	};
}
