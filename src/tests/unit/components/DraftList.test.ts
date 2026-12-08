import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/svelte';
import DraftList from '$lib/components/drafts/DraftList.svelte';
import type { DraftRecord } from '$lib/drafts/types';
import { ulid } from '$lib/utils/id';

const payload = {
	version: 1, surface: 'full' as const, mode: 'new' as const, transactionId: null, baseTransaction: null,
	kind: 'expense', amount: '1+', date: '2026-10-26', accountId: 'account-1',
	transferAccountId: '', refundOfId: '', tagId: '', payee: '', description: '',
	quickText: '', parsingLocale: 'en', currency: 'VND'
};

function record(overrides: Partial<Record<string, unknown>> = {}): DraftRecord {
	const id = (overrides.id as string) ?? ulid();
	return {
		id, revision: 1, status: 'active', createdAt: 'now', updatedAt: 'now',
		submittedTransactionId: null,
		decoding: 'supported', payloadVersion: 1, payload,
		...overrides
	} as unknown as DraftRecord;
}

function recovery(id: string, raw: string, payloadVersion: number | null, decoding: 'unsupported' | 'invalid'): DraftRecord {
	return {
		id, revision: 1, status: 'active', createdAt: 'now', updatedAt: 'now', submittedTransactionId: null,
		decoding, payloadVersion, rawPayload: raw
	} as unknown as DraftRecord;
}

describe('DraftList', () => {
	it('does show drafts with the raw text as typed and offer resume and explicit discard', async () => {
		const resume = vi.fn();
		const discard = vi.fn();
		render(DraftList, {
			records: [record({ payload: { ...payload, payee: 'Market' } })],
			accounts: [{ id: 'account-1', name: 'Cash' }],
			onresume: resume, ondiscard: discard
		});
		expect(screen.getByText('1+')).toBeInTheDocument(); // raw text, never normalized
		expect(screen.getByText('10/26/2026')).toBeInTheDocument(); // a complete date is localized
		expect(screen.getByText('Market')).toBeInTheDocument();
		expect(screen.getByText('Cash')).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
		expect(resume).toHaveBeenCalledTimes(1);
		await fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
		expect(discard).toHaveBeenCalledTimes(1);
	});

	it('does keep an incomplete draft date exactly as typed', () => {
		render(DraftList, {
			records: [record({ payload: { ...payload, date: '2026-10' } })],
			accounts: [{ id: 'account-1', name: 'Cash' }],
			onresume: vi.fn(), ondiscard: vi.fn()
		});
		expect(screen.getByText('2026-10')).toBeInTheDocument();
	});

	it('does flag the validity of the stored amount without rewriting it', () => {
		render(DraftList, {
			records: [
				record({ id: 'bad', payload: { ...payload, amount: '1+' } }),
				record({ id: 'good', payload: { ...payload, amount: '25k' } })
			]
		});
		const bad = screen.getAllByText('1+')[0].closest('li')!;
		expect(within(bad).getByText('Invalid amount')).toBeInTheDocument();
		const good = screen.getAllByText('25k')[0].closest('li')!;
		expect(within(good).getByText('Amount ready')).toBeInTheDocument();
	});

	it('does mark edit drafts as proposed changes instead of ledger entries', () => {
		render(DraftList, {
			records: [record({ payload: { ...payload, mode: 'edit', transactionId: 'tx-1' } })]
		});
		expect(screen.getByText('Edit draft')).toBeInTheDocument();
	});

	it('does isolate unreadable payloads and never block the rest of the list', async () => {
		const discard = vi.fn();
		render(DraftList, {
			records: [
				recovery('bad-version', ' {"version":99} ', 99, 'unsupported'),
				record({ payload: { ...payload, amount: '25k' } }),
				recovery('broken', '{broken', null, 'invalid')
			],
			ondiscard: discard
		});
		// Both recovery rows render next to the readable draft.
		expect(screen.getByText('Unsupported draft format (version 99)')).toBeInTheDocument();
		expect(screen.getByText('Draft data is damaged')).toBeInTheDocument();
		expect(screen.getByText('25k')).toBeInTheDocument();
		// No live editor mounts for unreadable payloads: capture controls never appear.
		expect(document.querySelectorAll('input')).toHaveLength(0);
		const exactRaw = (raw: string) => (_: string, el: Element | null) =>
			el?.nodeName === 'CODE' && el.childNodes.length === 1 && el.textContent === raw;
		expect(screen.getByText(exactRaw(' {"version":99} '))).toBeInTheDocument();
		expect(screen.getByText(exactRaw('{broken'))).toBeInTheDocument();
		// The exact raw export is offered, and discard stays explicit.
		expect(screen.getAllByRole('button', { name: 'Copy raw data' })).toHaveLength(2);
		await fireEvent.click(screen.getAllByRole('button', { name: 'Discard draft' })[0]);
		expect(discard).toHaveBeenCalledTimes(1);
	});

	it('does resume quick captures through the same list affordance', async () => {
		const resume = vi.fn();
		render(DraftList, {
			records: [record({ id: 'q1', payload: { ...payload, surface: 'quick', quickText: '50k lunch' } })],
			onresume: resume
		});
		expect(screen.getByText('50k lunch')).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
		expect(resume).toHaveBeenCalledTimes(1);
	});
});
