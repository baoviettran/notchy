// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ForecastEvaluation, ForecastResult } from '$lib/forecast/types';

// bind:clientWidth needs a ResizeObserver, which jsdom lacks.
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

vi.mock('$lib/stores/settings.svelte', () => ({ settings: { locale: 'en', currency: 'VND' } }));

import ForecastCard from '$lib/components/sections/ForecastCard.svelte';

const calc = JSON.parse(readFileSync(resolve(process.cwd(), 'src/tests/fixtures/forecast-calculation.json'), 'utf8')) as {
	cases: Array<{ name: string; result: ForecastResult }>;
};
const result = (name: string) => structuredClone(calc.cases.find((c) => c.name === name)!.result);
const evaluation = (official: ForecastResult, extra: Partial<ForecastEvaluation> = {}): ForecastEvaluation => ({
	official, draftScenario: null, unquantifiedDraftIds: [], sourceRevision: 1, ...extra
});

describe('ForecastCard', () => {
	it('draws the cumulative curve, projected segment and 100% reference', () => {
		const { container } = render(ForecastCard, { evaluation: evaluation(result('median 700k D=10')) });
		expect(container.querySelector('[data-mark="actual"]')).not.toBeNull();
		expect(container.querySelector('[data-mark="projected"]')).not.toBeNull();
		expect(container.querySelector('[data-mark="reference"]')).not.toBeNull();
		// 9 400 000 / 10 400 000 = 90.38…%
		expect(screen.getByTestId('forecast-pace').textContent).toContain('90%');
		expect(screen.getByTestId('forecast-countdown').textContent).toContain('10');
	});

	it('labels available and predicted remainder separately with sample weeks', () => {
		render(ForecastCard, { evaluation: evaluation(result('median 700k D=10')) });
		expect(screen.getByTestId('forecast-available').textContent).toMatch(/2[.,]000[.,]000/);
		expect(screen.getByTestId('forecast-remainder').textContent).toMatch(/1[.,]000[.,]000/);
		expect(screen.getByTestId('forecast-samples').textContent).toContain('12');
	});

	it('does retain availability while history is incomplete', () => {
		const official = result('seven covered weeks');
		const { container } = render(ForecastCard, { evaluation: evaluation(official) });
		expect(official.predictedRemainder).toBeNull();
		expect(container.querySelector('[data-mark="actual"]')).not.toBeNull();
		expect(container.querySelector('[data-mark="reference"]')).not.toBeNull();
		expect(container.querySelector('[data-mark="projected"]')).toBeNull();
		expect(screen.getByTestId('forecast-available').textContent).toMatch(/2[.,]000[.,]000/);
		expect(screen.queryByTestId('forecast-remainder')).toBeNull();
		expect(screen.getByTestId('forecast-history-incomplete')).toBeTruthy();
	});

	it('shows a shortfall instead of pace when available is negative', () => {
		render(ForecastCard, { evaluation: evaluation(result('negative balance shortfall')) });
		expect(screen.queryByTestId('forecast-pace')).toBeNull();
		expect(screen.getByTestId('forecast-shortfall').textContent).toMatch(/700[.,]000/);
	});

	it('renders one actual point plus the segment for a single-day interval', () => {
		const official = result('median 700k D=10');
		const timeline = official.timeline!;
		timeline.intervalStart = official.context.asOf;
		timeline.dailyCumulative = [{ date: official.context.asOf, cumulative: 0 }];
		timeline.intervalSpendToDate = 0;
		timeline.reference = official.available!;
		timeline.projectedEndpoint = official.predictedAdditional;
		const { container } = render(ForecastCard, { evaluation: evaluation(official) });
		expect(container.querySelector('[data-mark="actual-point"]')).not.toBeNull();
		expect(container.querySelector('[data-mark="projected"]')).not.toBeNull();
	});

	it.each(['receipt due', 'no source'])('pauses without a chart for %s', (name) => {
		const { container } = render(ForecastCard, { evaluation: evaluation(result(name)) });
		expect(container.querySelector('svg')).toBeNull();
		expect(screen.getByTestId('forecast-paused')).toBeTruthy();
	});

	it('keeps the occasional-cost notice and unquantified drafts visible', () => {
		render(ForecastCard, { evaluation: evaluation(result('sparse zero median'), { unquantifiedDraftIds: ['D1', 'D2'] }) });
		expect(screen.getByTestId('forecast-notice-zero-median-with-spending')).toBeTruthy();
		expect(screen.getByTestId('forecast-unquantified').textContent).toContain('2');
	});

	it('lists every deduction for inspection', async () => {
		render(ForecastCard, { evaluation: evaluation(result('D=7 ordinary bill offset')) });
		await fireEvent.click(screen.getByRole('button', { name: /deductions/i }));
		expect(screen.getAllByTestId('forecast-deduction').length).toBeGreaterThan(0);
	});

	it('previews drafts without changing official figures or the chart', async () => {
		const official = result('median 700k D=10');
		const scenario = { ...structuredClone(official), available: 1_500_000, predictedRemainder: 500_000, timeline: null };
		const { container } = render(ForecastCard, { evaluation: evaluation(official, { draftScenario: scenario }) });
		const before = container.querySelector('[data-mark="actual"]')!.getAttribute('d');
		await fireEvent.click(screen.getByRole('switch', { name: /draft/i }));
		expect(screen.getByTestId('forecast-available').textContent).toMatch(/2[.,]000[.,]000/);
		expect(screen.getByTestId('forecast-draft-available').textContent).toMatch(/1[.,]500[.,]000/);
		expect(container.querySelector('[data-mark="actual"]')!.getAttribute('d')).toBe(before);
	});

	it('shows the daily chart values when the disclosure is opened', async () => {
		render(ForecastCard, { evaluation: evaluation(result('median 700k D=10')) });
		const control = screen.getByRole('button', { name: 'Daily spending' });
		expect(control).toHaveAttribute('aria-expanded', 'false');
		await fireEvent.click(control);
		expect(control).toHaveAttribute('aria-expanded', 'true');
		expect(screen.getAllByRole('table')).toHaveLength(1);
		expect(screen.getByRole('table')).not.toHaveClass('sr-only');
		expect(screen.getByRole('columnheader', { name: 'Spent so far' })).toBeVisible();
	});

	it('keeps the chart values readable by screen readers while the disclosure is closed', async () => {
		render(ForecastCard, { evaluation: evaluation(result('median 700k D=10')) });
		const control = screen.getByRole('button', { name: 'Daily spending' });
		await fireEvent.click(control);
		await fireEvent.click(control);
		expect(screen.getAllByRole('table')).toHaveLength(1);
		expect(screen.getByRole('table')).toHaveClass('sr-only');
		expect(screen.getByRole('columnheader', { name: 'Spent so far' })).toBeInTheDocument();
	});
});
