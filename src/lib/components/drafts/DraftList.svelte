<script lang="ts">
	import type { DraftRecord } from '$lib/drafts/types';
	import type { DraftPayloadV1 } from '$lib/drafts/types';
	import { parseDraftAmount } from '$lib/drafts/amount';
	import { settings } from '$lib/stores/settings.svelte';
	import { formatDate } from '$lib/utils/date';
	import * as m from '$lib/paraglide/messages';

	let { records = [], accounts = [], onresume = undefined, ondiscard = undefined }: {
		records?: DraftRecord[];
		accounts?: { id: string; name: string }[];
		onresume?: (record: DraftRecord) => void;
		ondiscard?: (record: DraftRecord) => void;
	} = $props();

	const L = $derived.by(() => {
		void settings.locale;
		return {
			resume: m.drafts_resume(),
			discard: m.drafts_handoff_discard(),
			amountReady: m.drafts_amount_ready(),
			invalid: m.validation_invalid_amount(),
			editDraft: m.drafts_edit_draft(),
			copied: m.drafts_copied()
		};
	});

	function accountName(payload: DraftPayloadV1): string {
		const account = accounts.find((entry) => entry.id === payload.accountId);
		if (payload.transferAccountId) {
			const to = accounts.find((entry) => entry.id === payload.transferAccountId);
			return account && to ? `${account.name} → ${to.name}` : account?.name ?? '';
		}
		return account?.name ?? '';
	}

	function amountValid(payload: DraftPayloadV1): boolean {
		if (payload.amount === '') return false;
		return parseDraftAmount(payload.amount, payload.parsingLocale, payload.currency) !== null;
	}

	function headline(payload: DraftPayloadV1): string {
		if (payload.quickText !== '') return payload.quickText;
		return payload.amount;
	}

	let copiedId = $state<string | null>(null);

	async function copyRaw(record: DraftRecord): Promise<void> {
		// Only recovery rows carry the raw export; a supported payload is the live editor's job.
		if (record.decoding === 'supported') return;
		const raw = record.rawPayload;
		try {
			await navigator.clipboard.writeText(raw);
			copiedId = record.id;
		} catch {
			// Clipboard may be denied: the row itself still shows the exact raw text.
		}
	}
	// A draft's date is unvalidated input; only a complete civil date is localized.
	const draftDate = (date: string) => /^\d{4}-\d{2}-\d{2}$/.test(date) ? formatDate(date, settings.locale) : date;
</script>

<ul class="divide-y divide-line" data-testid="draft-list">
	{#each records as record (record.id)}
		<li class="py-3" data-draft-id={record.id}>
			{#if record.decoding === 'supported'}
				{@const payload = record.payload}
				<div class="flex items-baseline justify-between gap-3">
					<div class="min-w-0">
						<span class="text-base font-medium text-ledger">{headline(payload)}</span>
						{#if payload.quickText !== '' && payload.amount !== ''}
							<span class="text-base font-medium text-ledger">{payload.amount}</span>
						{/if}
						{#if payload.mode === 'edit'}
							<span class="ml-2 text-xs rounded-full border border-line px-2 py-0.5 text-dim">{L.editDraft}</span>
						{/if}
						{#if payload.amount !== ''}
							<span class="ml-2 text-xs {amountValid(payload) ? 'text-phosphor-bright' : 'text-debit'}">
								{amountValid(payload) ? L.amountReady : L.invalid}
							</span>
						{/if}
					</div>
					<div class="flex shrink-0 items-center gap-2">
						{#if onresume}
							<button type="button" class="inline-flex items-center min-h-9 pointer-coarse:min-h-11 px-3 text-sm rounded-md border border-phosphor bg-phosphor/10 text-phosphor-bright font-medium transition-colors" onclick={() => onresume(record)}>{L.resume}</button>
						{/if}
						{#if ondiscard}
							<button type="button" class="inline-flex items-center min-h-9 pointer-coarse:min-h-11 px-3 text-sm text-dim hover:text-debit transition-colors" onclick={() => ondiscard(record)}>{L.discard}</button>
						{/if}
					</div>
				</div>
				<div class="mt-1 flex flex-wrap gap-x-3 text-xs text-dim">
					{#if payload.date}<span>{draftDate(payload.date)}</span>{/if}
					{#if payload.payee}<span>{payload.payee}</span>{/if}
					{#if accountName(payload)}<span>{accountName(payload)}</span>{/if}
				</div>
			{:else}
				<!-- Recovery row: an unreadable payload is exported and discarded explicitly,
				     never silently dropped and never given a live capture surface. -->
				<div class="flex items-baseline justify-between gap-3">
					<div class="min-w-0">
						{#if record.decoding === 'unsupported'}
							<span class="text-sm font-medium text-ledger">{m.drafts_unsupported_version({ version: record.payloadVersion ?? '' })}</span>
						{:else}
							<span class="text-sm font-medium text-ledger">{m.drafts_unreadable()}</span>
						{/if}
						<p class="mt-1 break-all text-xs text-dim"><code>{record.rawPayload}</code></p>
					</div>
					<div class="flex shrink-0 items-center gap-2">
						{#if copiedId === record.id}
							<span class="text-xs text-phosphor-bright">{L.copied}</span>
						{:else}
							<button type="button" class="inline-flex items-center min-h-9 pointer-coarse:min-h-11 px-3 text-sm text-dim hover:text-ledger transition-colors" onclick={() => void copyRaw(record)}>{m.drafts_copy_raw()}</button>
						{/if}
						{#if ondiscard}
							<button type="button" class="inline-flex items-center min-h-9 pointer-coarse:min-h-11 px-3 text-sm text-dim hover:text-debit transition-colors" onclick={() => ondiscard(record)}>{L.discard}</button>
						{/if}
					</div>
				</div>
			{/if}
		</li>
	{/each}
</ul>
