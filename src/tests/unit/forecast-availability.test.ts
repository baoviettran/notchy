import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { calculateAvailable } from '$lib/forecast/availability';
import { evaluateSnapshot } from '$lib/forecast/median';
import { daysToIso, isoToDays } from '$lib/forecast/civil';
import type { ForecastResult, ForecastSnapshot } from '$lib/forecast/types';

const fixture = JSON.parse(
	readFileSync(fileURLToPath(new URL('../fixtures/forecast-calculation.json', import.meta.url)), 'utf8')
) as { cases: Array<{ name: string; snapshot: ForecastSnapshot; result: ForecastResult }> };

describe('evaluateSnapshot', () => {
	it('has native-blessed cases to replay', () => {
		expect(fixture.cases.length).toBeGreaterThan(10);
	});

	it.each(fixture.cases.map((c) => [c.name, c] as const))('matches native for %s', (_name, testCase) => {
		expect(evaluateSnapshot(testCase.snapshot)).toEqual(testCase.result);
	});

	it('calculates available cash without counting protection twice', () => {
		const testCase = fixture.cases.find((c) => c.name === 'B=8m C=3m R=2m E=1m')!;
		expect(calculateAvailable(testCase.snapshot).available).toBe(2_000_000);
	});

	it('predicts ten days from the weekly median', () => {
		const testCase = fixture.cases.find((c) => c.name === 'median 700k D=10')!;
		expect(evaluateSnapshot(testCase.snapshot).predictedRemainder).toBe(1_000_000);
	});

	it('rejects aggregate overflow beyond safe integers', () => {
		const snapshot = structuredClone(fixture.cases.find((c) => c.name === 'negative balance shortfall')!.snapshot);
		snapshot.balances[0].amount = Number.MAX_SAFE_INTEGER;
		snapshot.state.settings.buffer = -1;
		expect(() => calculateAvailable(snapshot)).toThrow(expect.objectContaining({ code: 'amount_out_of_range' }));
	});
});

describe('civil day numbers', () => {
	it('round-trips leap days and century boundaries', () => {
		for (const iso of ['1970-01-01', '2000-02-29', '2024-02-29', '2100-03-01', '2026-10-25']) expect(daysToIso(isoToDays(iso))).toBe(iso);
		expect(isoToDays('2026-10-25') - isoToDays('2026-10-12')).toBe(13);
	});
});
