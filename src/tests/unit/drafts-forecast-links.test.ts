import { beforeEach, describe, expect, it } from 'vitest';
import { createTestDb } from './helpers/test-db';
import { runMigrations } from '$lib/db/browser/migrations/runner';
import { migrations } from '$lib/db/browser/migrations';
import { BrowserDatabaseClient } from '$lib/db/browser/client';
import { loadForecastState, mutateForecast } from '$lib/db/browser/repos/forecast';
import { ulid } from '$lib/utils/id';
import type { DraftForecastLinks } from '$lib/native/contracts.generated';
import type { DraftPayloadV1, DraftSubmit } from '$lib/drafts/types';
import type { ForecastMutation } from '$lib/forecast/types';

// Mirrors src-tauri/tests/domain_drafts.rs version-2 forecast link coverage.
const BILL = '01JB000000000000000000B111';
const RESERVE = '01JB000000000000000000RES1';
const TODAY = '2026-10-28';

let db: ReturnType<typeof createTestDb>;
let client: BrowserDatabaseClient;

beforeEach(async () => {
	db = createTestDb();
	await runMigrations(db, migrations);
	client = new BrowserDatabaseClient(db);
	await db.execute(
		"INSERT INTO accounts (id,name,type,currency,created_at,updated_at) VALUES ('submit-a','A','cash','VND','x','x'),('submit-b','B','cash','VND','x','x')"
	);
});

function links(obligationId: string | null, reserveId: string | null, allocatedAmount: string): DraftForecastLinks {
	return { obligationId, reserveId, allocatedAmount, treatment: 'ordinary' };
}

function payload(): DraftPayloadV1 {
	return {
		version: 1, surface: 'full', mode: 'new', transactionId: null, baseTransaction: null,
		kind: 'expense', amount: '25k', date: TODAY, accountId: 'submit-a', transferAccountId: '',
		refundOfId: '', tagId: '', payee: '', description: '', quickText: '', parsingLocale: 'en', currency: 'VND'
	};
}

function submitInput(id: string): DraftSubmit {
	return {
		id, expectedRevision: 1, baseTransaction: null,
		transaction: {
			kind: 'expense', date: TODAY, amount: 25_000, account_id: 'submit-a',
			transfer_account_id: null, refund_of_id: null, tag_id: null, payee: null, description: null
		}
	};
}

async function forecastReady(): Promise<void> {
	const revision = async () => (await loadForecastState(db, TODAY)).contentRevision;
	const steps: Array<[ForecastMutation['kind'], unknown]> = [
		['save-settings', { selectedAccountIds: ['submit-a'], buffer: 0 }],
		['save-obligation', {
			id: BILL, name: 'Rent', kind: 'expense', accountId: 'submit-a', transferAccountId: null,
			amount: 100_000, dueDate: '2026-10-30', bucketId: 'bucket_essentials', treatment: 'ordinary'
		}],
		['save-reserve', { id: RESERVE, name: 'Repairs', accountId: 'submit-a', bucketId: null, amount: 50_000 }]
	];
	for (const [kind, step] of steps) {
		await mutateForecast(db, { expectedRevision: await revision(), kind, payload: step } as ForecastMutation, TODAY);
	}
}

async function transactionCount(): Promise<number> {
	return (await db.query<{ count: number }>('SELECT COUNT(*) AS count FROM transactions'))[0].count;
}

describe('browser draft forecast links', () => {
	it('round-trips version two links while a version one save stays unlinked', async () => {
		const plainId = ulid();
		await client.drafts.upsert({ id: plainId, expectedRevision: 0, payload: payload() });
		const [plain] = await db.query<{ payload: string }>('SELECT payload FROM transaction_drafts WHERE id=?', [plainId]);
		expect(plain.payload).not.toContain('forecastLinks');

		const linkedId = ulid();
		await expect(client.drafts.upsert({ id: linkedId, expectedRevision: 0, payload: { ...payload(), version: 2 } }))
			.rejects.toMatchObject({ code: 'invalid_input' });
		await client.drafts.upsert({
			id: linkedId, expectedRevision: 0,
			payload: { ...payload(), version: 2, forecastLinks: links(null, RESERVE, '10k') }
		});
		expect(await client.drafts.get(linkedId)).toMatchObject({ decoding: 'supported', payloadVersion: 2 });

		const [stored] = await db.query<{ payload: string }>('SELECT payload FROM transaction_drafts WHERE id=?', [linkedId]);
		const versionOne = JSON.parse(stored.payload) as DraftPayloadV1;
		versionOne.version = 1;
		await db.execute('UPDATE transaction_drafts SET payload=? WHERE id=?', [JSON.stringify(versionOne), linkedId]);
		expect(await client.drafts.get(linkedId)).toMatchObject({ decoding: 'invalid' });
	});

	it('applies saved links atomically with the submitted transaction', async () => {
		await forecastReady();

		const paidId = ulid();
		await client.drafts.upsert({ id: paidId, expectedRevision: 0, payload: { ...payload(), version: 2, forecastLinks: links(BILL, null, '') } });
		const paid = await client.drafts.submit(submitInput(paidId));
		expect(await db.query('SELECT amount FROM obligation_settlements WHERE transaction_id=?', [paid.transactionId]))
			.toEqual([{ amount: 25_000 }]);

		const fundedId = ulid();
		await client.drafts.upsert({ id: fundedId, expectedRevision: 0, payload: { ...payload(), version: 2, forecastLinks: links(null, RESERVE, '10k') } });
		const funded = await client.drafts.submit(submitInput(fundedId));
		expect(await db.query('SELECT amount FROM reserve_allocations WHERE transaction_id=?', [funded.transactionId]))
			.toEqual([{ amount: 10_000 }]);

		const before = await transactionCount();
		const overflowId = ulid();
		await client.drafts.upsert({ id: overflowId, expectedRevision: 0, payload: { ...payload(), version: 2, forecastLinks: links(null, RESERVE, '26k') } });
		await expect(client.drafts.submit(submitInput(overflowId))).rejects.toMatchObject({ code: 'invalid_input' });
		expect(await transactionCount()).toBe(before);
		expect(await client.drafts.get(overflowId)).toMatchObject({ status: 'active' });
	});

	it('settles only what the bill still needs when the payment is larger', async () => {
		await forecastReady();
		const id = ulid();
		await client.drafts.upsert({ id, expectedRevision: 0, payload: { ...payload(), amount: '120k', version: 2, forecastLinks: links(BILL, null, '') } });
		const input = submitInput(id);
		input.transaction.amount = 120_000;
		const paid = await client.drafts.submit(input);
		expect(await db.query('SELECT amount FROM obligation_settlements WHERE transaction_id=?', [paid.transactionId]))
			.toEqual([{ amount: 100_000 }]);
	});

	it('records an expense submitted as exceptional', async () => {
		await forecastReady();
		const id = ulid();
		await client.drafts.upsert({
			id, expectedRevision: 0,
			payload: { ...payload(), version: 2, forecastLinks: { ...links(null, null, ''), treatment: 'exceptional' } }
		});
		const paid = await client.drafts.submit(submitInput(id));
		expect(await db.query('SELECT transaction_id FROM forecast_exceptional_transactions'))
			.toEqual([{ transaction_id: paid.transactionId }]);
	});
});
