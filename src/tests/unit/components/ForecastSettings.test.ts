// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/svelte';
import type { ForecastState } from '$lib/forecast/types';

const mocks = vi.hoisted(() => ({ mutate: vi.fn(), refresh: vi.fn(), state: null as unknown }));
vi.mock('$lib/stores/forecast.svelte', () => ({
	forecast: {
		get state() { return mocks.state; },
		evaluation: null, loading: false, error: null,
		refresh: mocks.refresh, mutate: mocks.mutate, reset: vi.fn()
	}
}));
vi.mock('$lib/stores/accounts.svelte', () => ({
	accounts: { items: [{ id: 'bank', name: 'Bank' }, { id: 'cash', name: 'Cash' }, { id: 'card', name: 'Card' }], load: vi.fn() }
}));
vi.mock('$lib/stores/categories.svelte', () => ({
	categories: { buckets: [{ id: 'bucket_essentials', name: 'Essentials' }], tags: [], load: vi.fn() },
	systemName: () => null
}));
vi.mock('$lib/stores/schedules.svelte', () => ({
	schedules: { items: [{ id: 'SCHED1', kind: 'income', amount: 3_000_000, payee: 'Freelance', account_id: 'bank' }], load: vi.fn() }
}));
vi.mock('$lib/stores/settings.svelte', () => ({ settings: { locale: 'en', currency: 'VND' } }));
vi.mock('$lib/stores/toast.svelte', () => ({ toast: { show: vi.fn() } }));

import ForecastSettings from '$lib/components/forms/ForecastSettings.svelte';

const baseState = (): ForecastState => ({
	settings: { selectedAccountIds: ['bank'], buffer: 0, revision: 1 },
	sources: [{ id: '01JB000000000000000000SRC1', name: 'Salary', amount: 9_000_000, accountId: 'bank', frequency: 'monthly',
		anchorDate: '2026-10-19', endDate: null, enabled: true, fundsSpending: true, scheduleId: null }],
	occurrences: [{ id: 'OCC1', sourceId: '01JB000000000000000000SRC1', originalDate: '2026-10-19', expectedDate: '2026-10-19', status: 'expected', receivedTransactionId: null }],
	obligations: [], reserves: [], billEarmarks: [], coverage: [], exceptionalTransactionIds: [], contentRevision: 7
});
const incomeCandidates = vi.fn();

describe('ForecastSettings', () => {
	beforeEach(() => {
		mocks.state = baseState();
		mocks.mutate.mockReset().mockResolvedValue(undefined);
		incomeCandidates.mockReset().mockResolvedValue([
			{ id: 'IMPORTED1', kind: 'income', date: '2026-10-19', amount: 9_000_000, account_id: 'bank', payee: 'ACME payroll' }
		]);
	});

	it('saves selected accounts and buffer', async () => {
		render(ForecastSettings, { incomeCandidates });
		await fireEvent.click(screen.getByRole('checkbox', { name: 'Cash' }));
		await fireEvent.input(screen.getByLabelText('Buffer'), { target: { value: '200000' } });
		await fireEvent.click(screen.getByRole('button', { name: 'Save accounts' }));
		expect(mocks.mutate).toHaveBeenCalledWith({ kind: 'save-settings', payload: { selectedAccountIds: ['bank', 'cash'], buffer: 200_000 } });
	});

	it('adds a second income source alongside the first', async () => {
		render(ForecastSettings, { incomeCandidates });
		expect(screen.getByText('Salary')).toBeTruthy();
		await fireEvent.click(screen.getByRole('button', { name: 'Add income source' }));
		const form = screen.getByRole('form', { name: 'Income source' });
		await fireEvent.input(within(form).getByLabelText('Name'), { target: { value: 'Side job' } });
		await fireEvent.input(within(form).getByLabelText('Amount'), { target: { value: '2000000' } });
		await fireEvent.input(within(form).getByLabelText('Next expected date'), { target: { value: '2026-10-25' } });
		await fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
		expect(mocks.mutate).toHaveBeenCalledWith({
			kind: 'save-source',
			payload: expect.objectContaining({ name: 'Side job', amount: 2_000_000, accountId: 'bank', anchorDate: '2026-10-25', frequency: 'monthly', enabled: true, fundsSpending: true })
		});
		const payload = mocks.mutate.mock.calls[0][0].payload;
		expect(payload.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
	});

	it('shows the next pending receipt, not the anchor, once a receipt is confirmed', async () => {
		const state = baseState();
		state.occurrences = [
			{ ...state.occurrences[0], status: 'received', receivedTransactionId: 'IMPORTED1' },
			{ id: 'OCC2', sourceId: '01JB000000000000000000SRC1', originalDate: '2026-11-19', expectedDate: '2026-11-21', status: 'expected', receivedTransactionId: null }
		];
		mocks.state = state;
		render(ForecastSettings, { incomeCandidates });
		const row = screen.getByText('Salary').closest('li')!;
		expect(row.textContent).toContain('11/21/2026');
		expect(row.textContent).not.toContain('10/19/2026');
	});

	it('optionally enrolls an income schedule as a source', async () => {
		render(ForecastSettings, { incomeCandidates });
		await fireEvent.click(screen.getByRole('button', { name: 'Use schedule Freelance' }));
		expect(mocks.mutate).toHaveBeenCalledWith({ kind: 'enroll-schedule', payload: { scheduleId: 'SCHED1', fundsSpending: true } });
	});

	it('confirms a due income by linking a real imported transaction', async () => {
		render(ForecastSettings, { incomeCandidates });
		await fireEvent.click(screen.getByRole('button', { name: 'Confirm income Salary' }));
		await waitFor(() => expect(incomeCandidates).toHaveBeenCalled());
		await fireEvent.click(await screen.findByRole('button', { name: /Link ACME payroll/ }));
		expect(mocks.mutate).toHaveBeenCalledWith({
			kind: 'resolve-income',
			payload: { occurrenceId: 'OCC1', action: 'received-link', actualTransaction: null, transactionId: 'IMPORTED1', expectedDate: null }
		});
	});

	it('requires a bucket for an ordinary bill', async () => {
		render(ForecastSettings, { incomeCandidates });
		await fireEvent.click(screen.getByRole('button', { name: 'Add bill' }));
		const form = screen.getByRole('form', { name: 'Bill' });
		await fireEvent.input(within(form).getByLabelText('Name'), { target: { value: 'Rent' } });
		await fireEvent.input(within(form).getByLabelText('Amount'), { target: { value: '1000000' } });
		await fireEvent.input(within(form).getByLabelText('Due date'), { target: { value: '2026-10-20' } });
		await fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
		expect(mocks.mutate).not.toHaveBeenCalled();
		expect(within(form).getByRole('alert').textContent).toMatch(/bucket/i);
	});

	it('saves a named reserve', async () => {
		render(ForecastSettings, { incomeCandidates });
		await fireEvent.click(screen.getByRole('button', { name: 'Add reserve' }));
		const form = screen.getByRole('form', { name: 'Reserve' });
		await fireEvent.input(within(form).getByLabelText('Name'), { target: { value: 'Repairs' } });
		await fireEvent.input(within(form).getByLabelText('Amount'), { target: { value: '500000' } });
		await fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
		expect(mocks.mutate).toHaveBeenCalledWith({
			kind: 'save-reserve', payload: expect.objectContaining({ name: 'Repairs', accountId: 'bank', bucketId: null, amount: 500_000 })
		});
	});

	it('keeps typed input when a save fails', async () => {
		mocks.mutate.mockRejectedValue(new Error('forecast_revision_conflict'));
		render(ForecastSettings, { incomeCandidates });
		await fireEvent.click(screen.getByRole('button', { name: 'Add reserve' }));
		const form = screen.getByRole('form', { name: 'Reserve' });
		await fireEvent.input(within(form).getByLabelText('Name'), { target: { value: 'Repairs' } });
		await fireEvent.input(within(form).getByLabelText('Amount'), { target: { value: '500000' } });
		await fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
		await waitFor(() => expect(within(form).getByRole('alert')).toBeTruthy());
		expect((within(form).getByLabelText('Name') as HTMLInputElement).value).toBe('Repairs');
	});
});
