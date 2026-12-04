import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ForecastEvaluation, ForecastResult, ForecastState } from '$lib/forecast/types';

const calc = JSON.parse(readFileSync(fileURLToPath(new URL('./../fixtures/forecast-calculation.json', import.meta.url)), 'utf8')) as {
	cases: Array<{ name: string; snapshot: { state: ForecastState }; result: ForecastResult }>;
};
const pick = (name: string) => calc.cases.find((c) => c.name === name)!;
const evaluation = (name: string): ForecastEvaluation => ({ official: pick(name).result, draftScenario: null, unquantifiedDraftIds: [], sourceRevision: 1 });

const db = vi.hoisted(() => ({ forecast: { read: vi.fn(), evaluate: vi.fn(), mutate: vi.fn() } }));
vi.mock('$lib/db', () => ({ getDb: () => db }));

import { forecast } from '$lib/stores/forecast.svelte';
import { advanceDataEpoch } from '$lib/profiles/epoch';

describe('forecast store', () => {
	beforeEach(() => {
		forecast.reset();
		db.forecast.read.mockReset(); db.forecast.evaluate.mockReset(); db.forecast.mutate.mockReset();
	});

	it('does retain availability while history is incomplete', async () => {
		db.forecast.read.mockResolvedValue(pick('seven covered weeks').snapshot.state);
		db.forecast.evaluate.mockResolvedValue(evaluation('seven covered weeks'));
		await forecast.refresh();
		const result = forecast.evaluation!.official;
		expect(result.available).toBe(2_000_000);
		expect(result.predictedRemainder).toBeNull();
		expect(db.forecast.evaluate).toHaveBeenCalledWith(true);
	});

	it('drops a response that arrives after a profile switch', async () => {
		let resolve!: (value: ForecastEvaluation) => void;
		db.forecast.read.mockResolvedValue(pick('median 700k D=10').snapshot.state);
		db.forecast.evaluate.mockReturnValue(new Promise((r) => (resolve = r)));
		const pending = forecast.refresh();
		advanceDataEpoch();
		forecast.reset();
		resolve(evaluation('median 700k D=10'));
		await pending;
		expect(forecast.evaluation).toBeNull();
		expect(forecast.loading).toBe(false);
	});

	it('mutates against the loaded revision and refreshes', async () => {
		const state = pick('median 700k D=10').snapshot.state;
		db.forecast.read.mockResolvedValue(state);
		db.forecast.evaluate.mockResolvedValue(evaluation('median 700k D=10'));
		db.forecast.mutate.mockResolvedValue({ entityId: null, transactionId: null, contentRevision: state.contentRevision + 1 });
		await forecast.refresh();
		await forecast.mutate({ kind: 'save-settings', payload: { selectedAccountIds: ['bank'], buffer: 0 } });
		expect(db.forecast.mutate).toHaveBeenCalledWith({ expectedRevision: state.contentRevision, kind: 'save-settings', payload: { selectedAccountIds: ['bank'], buffer: 0 } });
		expect(db.forecast.read).toHaveBeenCalledTimes(2);
	});

	it('surfaces a mutation failure without losing loaded data', async () => {
		db.forecast.read.mockResolvedValue(pick('median 700k D=10').snapshot.state);
		db.forecast.evaluate.mockResolvedValue(evaluation('median 700k D=10'));
		await forecast.refresh();
		db.forecast.mutate.mockRejectedValue(new Error('boom'));
		await expect(forecast.mutate({ kind: 'cancel-obligation', payload: { id: 'x' } })).rejects.toThrow();
		expect(forecast.evaluation).not.toBeNull();
	});

	it('never overlaps two loads and still applies the latest change', async () => {
		let active = 0, peak = 0;
		const slow = <T>(value: T) => async () => { active++; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 5)); active--; return value; };
		db.forecast.read.mockImplementation(slow(pick('median 700k D=10').snapshot.state));
		db.forecast.evaluate.mockImplementationOnce(slow(evaluation('median 700k D=10'))).mockImplementation(slow(evaluation('seven covered weeks')));
		await Promise.all([forecast.refresh(), forecast.refresh(), forecast.refresh()]);
		expect(peak).toBe(1);
		expect(forecast.evaluation!.official.predictedRemainder).toBeNull();
		expect(forecast.error).toBeNull();
	});
});
