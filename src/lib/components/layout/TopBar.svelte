<script lang="ts">
	import { goto } from '$app/navigation';
	import { transactionsSearchUrl } from '$lib/utils/search';
	import { settings } from '$lib/stores/settings.svelte';
	import * as m from '$lib/paraglide/messages';
	import ProfileSwitcher from '$lib/components/profiles/ProfileSwitcher.svelte';

	let { onOpenShortcuts }: { onOpenShortcuts: () => void } = $props();

	let search = $state('');

	// Locale reactivity comes from the layout shell being {#key}ed on
	// settings.locale — no local bridge needed.

	function onSearchKeydown(event: KeyboardEvent) {
		if (event.key === 'Enter') {
			goto(transactionsSearchUrl(search));
		}
	}
</script>

<header class="h-14 flex items-center gap-2 px-4 border-b border-line bg-tape shrink-0 min-[480px]:gap-3">
	<div class="shrink-0 min-[480px]:w-36 md:hidden"><ProfileSwitcher compact /></div>
	<label class="relative block min-w-0 flex-1 max-w-md mx-auto">
		<span class="sr-only">{m.layout_search()}</span>
		<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" class="w-4 h-4 absolute left-2.5 top-1/2 -translate-y-1/2 text-dim pointer-events-none"><circle cx="11" cy="11" r="7" /><path d="M21 21l-4.3-4.3" stroke-linecap="round" /></svg>
		<input
			type="search"
			placeholder={m.layout_search_placeholder()}
			bind:value={search}
			onkeydown={onSearchKeydown}
			class="w-full min-h-9 pointer-coarse:min-h-11 pl-8 pr-3 py-1.5 text-sm rounded-md border border-line bg-ink text-ledger placeholder:text-dim"
		/>
	</label>
	<button
		onclick={onOpenShortcuts}
		aria-label={m.layout_help_shortcuts()}
		class="plate max-[479px]:pointer-coarse:hidden grid size-9 pointer-coarse:size-11 shrink-0 place-items-center rounded-md border border-line bg-ink hover:border-dim hover:text-ledger"
	>?</button>
	<button
		onclick={() => settings.setLocale(settings.locale === 'en' ? 'vi' : 'en')}
		aria-label={settings.locale === 'en' ? m.layout_lang_toggle_en() : m.layout_lang_toggle_vi()}
		class="plate grid size-9 pointer-coarse:size-11 shrink-0 place-items-center rounded-md border border-line bg-ink hover:border-dim hover:text-ledger"
	>
		{settings.locale === 'en' ? m.layout_lang_label_vi() : m.layout_lang_label_en()}
	</button>
</header>
