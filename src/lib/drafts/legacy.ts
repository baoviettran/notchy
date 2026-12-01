import type { AppDatabase } from '$lib/db/client';
import type { DraftPayloadV1 } from '$lib/drafts/types';
import { ulid } from '$lib/utils/id';

const DRAFT_KINDS = ['expense', 'income', 'transfer', 'refund', 'adjustment'];
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i;
const LEGACY_PREFIX = 'notchy_tx_draft:';

export function legacyDraftKey(profileId: string): string {
	return LEGACY_PREFIX + profileId;
}

export interface LegacyImport {
	draftId: string;
	payload: DraftPayloadV1;
}

interface CaptureFormat {
	parsingLocale: string;
	currency: string;
}

/**
 * One-time migration of the pre-durable sessionStorage draft for the bound
 * profile. The generated durable id is stamped back into the legacy key
 * before the durable write, so a crash between the write and the key removal
 * replays (or discovers) the same row instead of duplicating it. The key is
 * removed only after the durable import is acknowledged; malformed payloads
 * and other profiles' keys stay in storage untouched.
 */
export async function importLegacyDraft(
	db: AppDatabase,
	profileId: string,
	storage: Storage,
	capture: CaptureFormat = { parsingLocale: 'en', currency: 'VND' }
): Promise<LegacyImport | null> {
	const key = legacyDraftKey(profileId);
	const raw = storage.getItem(key);
	if (raw === null) return null;
	let fields: Record<string, unknown> | null = null;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) fields = parsed as Record<string, unknown>;
	} catch {
		// Malformed payload stays in storage for user recovery; nothing is written.
	}
	if (!fields) return null;
	const required = ['kind', 'amount', 'tagId', 'payee', 'description', 'date'] as const;
	const kind = fields.kind;
	if (!required.every((field) => typeof fields[field] === 'string') || typeof kind !== 'string' || !DRAFT_KINDS.includes(kind)) return null;
	const carries = ['amount', 'tagId', 'payee', 'description'].some((field) => (fields[field] as string) !== '');
	const draftId = ULID.test(typeof fields.draftId === 'string' ? fields.draftId : '') ? (fields.draftId as string) : ulid();
	if (!carries) {
		// An untouched legacy draft has nothing worth a durable row.
		storage.removeItem(key);
		return null;
	}
	const payload: DraftPayloadV1 = {
		version: 1, surface: 'full', mode: 'new', transactionId: null, baseTransaction: null,
		kind, amount: fields.amount as string, date: fields.date as string,
		accountId: typeof fields.accountId === 'string' ? fields.accountId : '',
		transferAccountId: typeof fields.transferAccountId === 'string' ? fields.transferAccountId : '',
		refundOfId: '', tagId: fields.tagId as string, payee: fields.payee as string,
		description: fields.description as string, quickText: '',
		parsingLocale: capture.parsingLocale, currency: capture.currency
	};
	// Stamp the stable id in the legacy key first: the write may outlive this call.
	storage.setItem(key, JSON.stringify({ ...fields, draftId }));
	const existing = await db.drafts.get(draftId);
	if (existing && existing.decoding === 'supported' && existing.status === 'active') {
		storage.removeItem(key);
		return { draftId, payload: existing.payload };
	}
	try {
		await db.drafts.upsert({ id: draftId, expectedRevision: existing?.revision ?? 0, payload });
		storage.removeItem(key);
		return { draftId, payload };
	} catch {
		const after = await db.drafts.get(draftId).catch(() => null);
		if (after && after.decoding === 'supported' && after.status === 'active') {
			storage.removeItem(key);
			return { draftId, payload: after.payload };
		}
		// Not acknowledged: the key keeps its stamp for the next attempt.
		return null;
	}
}
