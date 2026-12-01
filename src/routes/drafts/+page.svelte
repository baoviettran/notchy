<script lang="ts">
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import Button from '$lib/components/primitives/Button.svelte';
	import Modal from '$lib/components/primitives/Modal.svelte';
	import EmptyState from '$lib/components/primitives/EmptyState.svelte';
	import ErrorState from '$lib/components/primitives/ErrorState.svelte';
	import Skeleton from '$lib/components/primitives/Skeleton.svelte';
	import DraftList from '$lib/components/drafts/DraftList.svelte';
	import TransactionForm from '$lib/components/forms/TransactionForm.svelte';
	import { getDb, isTauri } from '$lib/db';
	import { WebviewWindow } from '@tauri-apps/api/webviewWindow';
	import { emitTo } from '@tauri-apps/api/event';
	import { accounts } from '$lib/stores/accounts.svelte';
	import { settings } from '$lib/stores/settings.svelte';
	import { toast } from '$lib/stores/toast.svelte';
	import { draftResume } from '$lib/stores/draft-resume.svelte';
	import { mapError } from '$lib/utils/errors';
	import type { DraftRecord } from '$lib/drafts/types';
	import * as m from '$lib/paraglide/messages';
	import { label } from '$lib/utils/i18n.svelte';

	// Labels stay live without remounting: this page reads through the tracked
	// label() helper, paraglide's module state updates on locale change.
	const L = $derived.by(() => {
		void settings.locale;
		return {
			title: m.nav_drafts(),
			desc: m.drafts_page_desc(),
			empty: m.drafts_empty(),
			newEntry: m.drafts_new_entry(),
			count: (count: number) => m.drafts_count({ count })
		};
	});

	let records = $state<DraftRecord[]>([]);
	let loading = $state(true);
	let error = $state('');
	let showNewForm = $state(false);

	async function load(): Promise<void> {
		try {
			records = await getDb().drafts.list();
			error = '';
		} catch (e) {
			error = mapError(e);
		}
		loading = false;
	}

	onMount(() => {
		void accounts.load();
		void load();
	});

	async function resume(record: DraftRecord): Promise<void> {
		if (record.decoding !== 'supported') return;
		// Quick captures go back to the tape; full captures resume in the shell modal.
		if (record.payload.surface === 'quick') {
			if (isTauri()) {
				// The tape is its own webview. Navigating the main window to /quick-add
				// would mount a second tape there (and hide the main window on save).
				const quick = await WebviewWindow.getByLabel('quick-add');
				if (quick) {
					await emitTo('quick-add', 'draft:resume-quick', { id: record.id });
					await quick.show();
					await quick.setFocus();
					return;
				}
				draftResume.resume(record);
				return;
			}
			await goto('/quick-add');
			return;
		}
		draftResume.resume(record);
	}

	/** Explicit discard: claim first so another window's live editor can't be yanked. */
	async function discard(record: DraftRecord): Promise<void> {
		try {
			const db = getDb();
			if (record.status === 'active') {
				const claimed = await db.drafts.claim(record.id).catch(() => null);
				await db.drafts.discard(record.id, (claimed ?? record).revision);
			}
			await load();
		} catch (e) {
			toast.show(mapError(e));
		}
	}
</script>

<div class="space-y-6">
	<div class="flex flex-wrap items-center justify-between gap-y-2">
		<div>
			<h1 class="page-title">{L.title}</h1>
			{#if records.length > 0}
				<p class="text-sm text-dim">{L.count(records.length)}</p>
			{/if}
		</div>
		<Button size="sm" onclick={() => showNewForm = true}>{L.newEntry}</Button>
	</div>

	{#if loading}
		<div class="surface rounded-lg p-4">
			<Skeleton lines={3} />
		</div>
	{:else if error}
		<ErrorState description={error} onRetry={() => void load()} />
	{:else if records.length === 0}
		<EmptyState glyph="envelope" title={L.title} message={L.empty} />
	{:else}
		<div class="surface rounded-lg px-4 py-1">
			<DraftList {records} accounts={accounts.items.map((a) => ({ id: a.id, name: a.name }))} onresume={resume} ondiscard={(r) => void discard(r)} />
		</div>
	{/if}
</div>

<Modal bind:open={showNewForm} title={label(() => m.drafts_new_entry())}>
	<TransactionForm onclose={() => showNewForm = false} />
</Modal>
