import { invoke } from '$lib/native/invoke';
import type { SessionInvoker } from '$lib/profiles/session';
import type { MutationOptions } from '$lib/native/mutation-intent';
import type { DraftOps } from '../client';
import type { DraftRecord, DraftWrite, DraftSubmit, DraftSubmitResult, DraftBaseline } from '$lib/drafts/types';

export class NativeDraftOps implements DraftOps {
	constructor(private readonly invoker: SessionInvoker = invoke) {}
	list() { return this.invoker<DraftRecord[]>('draft_list'); }
	get(id: string) { return this.invoker<DraftRecord | null>('draft_get', { id }); }
	baseline(transactionId: string) { return this.invoker<DraftBaseline>('draft_baseline', { transactionId }); }
	claim(id: string) { return this.invoker<DraftRecord>('draft_claim', { id }); }
	release(id: string) { return this.invoker<void>('draft_release', { id }); }
	upsert(input: DraftWrite, options?: MutationOptions) { return this.invoker<DraftRecord>('draft_upsert', { input }, options); }
	discard(id: string, expectedRevision: number, options?: MutationOptions) { return this.invoker<void>('draft_discard', { id, expectedRevision }, options); }
	submit(input: DraftSubmit, options?: MutationOptions) { return this.invoker<DraftSubmitResult>('draft_submit', { input }, options); }
}
