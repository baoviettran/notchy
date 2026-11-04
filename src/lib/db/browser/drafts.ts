import type { DatabaseService } from './service';
import type { DraftOps } from '../client';
import type { MutationOptions } from '$lib/native/mutation-intent';
import type { DraftWrite, DraftSubmit } from '$lib/drafts/types';
import { AppError, NativeAppError } from '$lib/errors';
import { ulid } from '$lib/utils/id';
import * as repo from './repos/drafts';

export class BrowserDraftOps implements DraftOps {
	private readonly owner = ulid();
	constructor(private readonly db: DatabaseService) {}
	private async call<T>(action: () => Promise<T>): Promise<T> {
		try { return await action(); } catch (error) {
			if (error instanceof AppError) throw error;
			// Match the native boundary: no SQLite text or financial input escapes.
			throw new NativeAppError('database_invalid');
		}
	}
	list() { return this.call(() => repo.listDrafts(this.db)); }
	get(id: string) { return this.call(() => repo.getDraft(this.db, id)); }
	baseline(transactionId: string) { return this.call(() => repo.baseline(this.db, transactionId)); }
	claim(id: string) { return this.call(() => repo.claim(this.db, this.owner, id)); }
	release(id: string) { return this.call(() => repo.release(this.db, this.owner, id)); }
	upsert(input: DraftWrite, options?: MutationOptions) { return this.call(() => repo.upsert(this.db, this.owner, input, options)); }
	discard(id: string, expectedRevision: number, options?: MutationOptions) { return this.call(() => repo.discard(this.db, this.owner, id, expectedRevision, options)); }
	submit(input: DraftSubmit, options?: MutationOptions) { return this.call(() => repo.submit(this.db, this.owner, input, options)); }
}
