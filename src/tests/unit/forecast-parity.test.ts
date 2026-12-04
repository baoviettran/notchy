import { beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runMigrations } from '$lib/db/browser/migrations/runner';
import { migrations } from '$lib/db/browser/migrations';
import { loadForecastState, mutateForecast } from '$lib/db/browser/repos/forecast';
import { evaluateForecast } from '$lib/db/browser/repos/forecast-evaluate';
import type { ForecastMutation, ForecastMutationResult, ForecastState } from '$lib/forecast/types';
import { NativeAppError } from '$lib/errors';
import { ulid } from '$lib/utils/id';
import { createTestDb } from './helpers/test-db';

type Db = ReturnType<typeof createTestDb>;
type Step = { sql?: string; replayOf?: number; today?: string; kind?: string; payload?: unknown; expect: string; expectedRevision?: number; operationId?: string };
type Case = { name: string; steps: Step[]; asOf: string; state: unknown; evaluation: unknown };
const fixture = JSON.parse(
	readFileSync(fileURLToPath(new URL('../fixtures/forecast-domain-cases.json', import.meta.url)), 'utf8')
) as { seed: string[]; cases: Case[] };

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

async function resolvePlaceholders(db: Db, today: string, value: unknown): Promise<unknown> {
	if (typeof value === 'string' && value.startsWith('$occ:')) {
		const [source, original] = value.slice(5).split(/:(.*)/s);
		const occurrence = (await loadForecastState(db, today)).occurrences.find((o) => o.sourceId === source && o.originalDate === original);
		if (!occurrence) throw new Error(`no occurrence ${value}`);
		return occurrence.id;
	}
	if (Array.isArray(value)) return Promise.all(value.map((item) => resolvePlaceholders(db, today, item)));
	if (value && typeof value === 'object') {
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value)) out[key] = await resolvePlaceholders(db, today, item);
		return out;
	}
	return value;
}

function scrubGenerated(input: unknown, caseText: string): unknown {
	const scrub = (value: unknown): unknown => {
		if (typeof value === 'string') return ULID.test(value) && !caseText.includes(value) ? '$generated' : value;
		if (Array.isArray(value)) return value.map(scrub);
		if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v)]));
		return value;
	};
	return scrub(JSON.parse(JSON.stringify(input)));
}

/** Same normalization as src-tauri/tests/forecast_fixture.rs. */
function normalize(state: ForecastState, caseText: string): unknown {
	const value = scrubGenerated(state, caseText) as { occurrences: Array<Record<string, unknown>> };
	for (const occurrence of value.occurrences) occurrence.id = `$occ:${occurrence.sourceId}:${occurrence.originalDate}`;
	return value;
}

describe('browser forecast adapter replays the native fixture', () => {
	it.each(fixture.cases.map((c) => [c.name, c] as const))('%s', async (_name, testCase) => {
		const db = createTestDb();
		await runMigrations(db, migrations);
		for (const statement of fixture.seed) await db.execute(statement);
		const { state: _state, evaluation: _evaluation, ...stepsOnly } = testCase;
		const caseText = JSON.stringify(stepsOnly);
		const sent: Array<{ operationId: string; request: ForecastMutation; today: string; result: ForecastMutationResult | null } | null> = [];
		for (const [index, step] of testCase.steps.entries()) {
			if (step.sql) { await db.execute(step.sql); sent.push(null); continue; }
			let entry: { operationId: string; request: ForecastMutation; today: string };
			if (step.replayOf !== undefined) {
				entry = sent[step.replayOf]!;
			} else {
				const today = step.today!;
				const expectedRevision = step.expectedRevision ?? (await loadForecastState(db, today)).contentRevision;
				const payload = await resolvePlaceholders(db, today, step.payload);
				entry = { operationId: step.operationId ?? ulid(), request: { expectedRevision, kind: step.kind, payload } as ForecastMutation, today };
			}
			let code = 'ok'; let result: ForecastMutationResult | null = null;
			try { result = await mutateForecast(db, entry.request, entry.today, { operationId: entry.operationId }); }
			catch (error) { if (!(error instanceof NativeAppError)) throw error; code = error.code; }
			expect(code, `step ${index}`).toBe(step.expect);
			if (step.replayOf !== undefined && result) expect(result).toEqual(sent[step.replayOf]!.result);
			sent.push({ ...entry, result });
		}
		expect(normalize(await loadForecastState(db, testCase.asOf), caseText)).toEqual(testCase.state);
		expect(scrubGenerated(await evaluateForecast(db, testCase.asOf, false), caseText)).toEqual(testCase.evaluation);
	});
});

describe('browser forecast mutation receipts', () => {
	let db: Db;
	beforeEach(async () => {
		db = createTestDb();
		await runMigrations(db, migrations);
		for (const statement of fixture.seed) await db.execute(statement);
	});

	it('does replay forecast confirmation without crediting twice', async () => {
		const today = '2026-10-12';
		const source = '01JB0000000000000000005RC1';
		const revision = async () => (await loadForecastState(db, today)).contentRevision;
		await mutateForecast(db, { expectedRevision: await revision(), kind: 'save-settings', payload: { selectedAccountIds: ['bank'], buffer: 0 } }, today);
		await mutateForecast(db, { expectedRevision: await revision(), kind: 'save-source', payload: { id: source, name: 'Salary', amount: 2_000_000, accountId: 'bank', frequency: 'monthly', anchorDate: '2026-10-10', endDate: null, enabled: true, fundsSpending: true } }, today);
		const occurrenceId = (await loadForecastState(db, today)).occurrences[0].id;
		const confirm: ForecastMutation = {
			expectedRevision: await revision(), kind: 'resolve-income',
			payload: { occurrenceId, action: 'received-create', transactionId: null, expectedDate: null, actualTransaction: { kind: 'income', date: '2026-10-10', amount: 2_000_000, account_id: 'bank', transfer_account_id: null, refund_of_id: null, tag_id: null, payee: null, description: null } }
		};
		const operationId = ulid();
		const first = await mutateForecast(db, confirm, today, { operationId });
		expect(await mutateForecast(db, confirm, today, { operationId })).toEqual(first);
		const incomeRows = await db.query("SELECT id FROM transactions WHERE kind = 'income'");
		expect(incomeRows).toHaveLength(1);
		await expect(mutateForecast(db, { ...confirm, expectedRevision: confirm.expectedRevision + 1 }, today, { operationId }))
			.rejects.toMatchObject({ code: 'operation_id_conflict' });
	});

	it('rejects an unknown mutation kind explicitly', async () => {
		await expect(mutateForecast(db, { expectedRevision: 0, kind: 'teleport', payload: {} } as unknown as ForecastMutation, '2026-10-12'))
			.rejects.toMatchObject({ code: 'invalid_input' });
	});
});
