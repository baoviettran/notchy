import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { evaluateWithDrafts } from '$lib/forecast/scenario';
import type { ForecastEvaluation, ForecastSnapshot } from '$lib/forecast/types';

const fixture = JSON.parse(
	readFileSync(fileURLToPath(new URL('../fixtures/forecast-drafts.json', import.meta.url)), 'utf8')
) as { cases: Array<{ name: string; snapshot: ForecastSnapshot; evaluation: ForecastEvaluation }> };

describe('evaluateWithDrafts', () => {
	it('has native-blessed cases to replay', () => {
		expect(fixture.cases.length).toBe(6);
	});

	it.each(fixture.cases.map((c) => [c.name, c] as const))('matches native for %s', (_name, testCase) => {
		expect(evaluateWithDrafts(testCase.snapshot, true)).toEqual(testCase.evaluation);
	});

	it('simulates linked drafts without mutating the snapshot', () => {
		const testCase = fixture.cases.find((c) => c.name === 'current, bill-linked, reserve-linked and ignored drafts')!;
		const before = structuredClone(testCase.snapshot);
		const evaluation = evaluateWithDrafts(testCase.snapshot, true);
		expect(testCase.snapshot).toEqual(before);
		expect(evaluation.draftScenario!.available! - evaluation.official.available!).toBe(-200_000);
	});

	it('returns only official figures when drafts are not requested', () => {
		const evaluation = evaluateWithDrafts(fixture.cases[0].snapshot, false);
		expect(evaluation.draftScenario).toBeNull();
		expect(evaluation.unquantifiedDraftIds).toEqual([]);
	});
});
