<script lang="ts">
	import Modal from '$lib/components/primitives/Modal.svelte';
	import * as m from '$lib/paraglide/messages';
	import { label } from '$lib/utils/i18n.svelte';

	let { open = $bindable(false) }: { open?: boolean } = $props();

	const shortcuts = [
		{ key: 'n', label: () => m.shortcuts_new_tx() },
		{ key: '/', label: () => m.shortcuts_search() },
		{ key: '?', label: () => m.shortcuts_help() },
		{ key: 'Esc', label: () => m.shortcuts_close() },
		{ key: '←/→', label: () => m.shortcuts_month_step() }
	];
</script>

<Modal bind:open title={label(() => m.shortcuts_title())}>
	<div class="space-y-3">
		{#each shortcuts as s}
			<div class="flex items-center justify-between">
				<span class="text-sm text-ledger">{label(s.label)}</span>
				<kbd class="px-2 py-1 text-xs font-mono text-phosphor bg-ink/40 border border-line rounded">{s.key}</kbd>
			</div>
		{/each}
	</div>
</Modal>
