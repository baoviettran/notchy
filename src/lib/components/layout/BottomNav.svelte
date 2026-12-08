<script lang="ts">
	import { page } from '$app/stores';
	import { slideUp } from '$lib/transitions/motion';
	import { primaryNav, secondaryNav, icons, isActive } from '$lib/nav-items';
	import * as m from '$lib/paraglide/messages';
	import { createFocusTrap } from '$lib/utils/focusTrap';

	// BottomNav shows primary tabs + a "More" button that opens a sheet
	// with secondary items.
	const moreItems = secondaryNav;

	let moreOpen = $state(false);
	let sheetEl = $state<HTMLElement | null>(null);
	const focusTrap = createFocusTrap();

	function toggleMore() {
		moreOpen = !moreOpen;
	}

	function closeMore() {
		moreOpen = false;
	}

	function handleKeydown(event: KeyboardEvent) {
		event.stopPropagation();
		if (event.key === 'Escape') {
			closeMore();
		} else {
			focusTrap.trap(event, sheetEl ?? undefined);
		}
	}

	// Focus lifecycle: capture the trigger, move focus to the first sheet link
	// when it opens, trap Tab within the sheet, restore focus on close.
	$effect(() => {
		if (moreOpen) return focusTrap.enter(() => sheetEl ?? undefined);
	});
</script>

<nav aria-label={m.a11y_primary_nav()} class="md:hidden fixed bottom-0 left-0 right-0 h-16 bg-tape/95 backdrop-blur border-t border-line grid grid-cols-5 text-[11px] min-[360px]:text-xs z-30 pb-[env(safe-area-inset-bottom)]">
	{#each primaryNav as tab}
		{@const active = isActive(tab.href, $page.url.pathname)}
		<a
			href={tab.href}
			data-tour={tab.tourId}
			aria-current={active ? 'page' : undefined}
			class="flex min-w-0 flex-col items-center justify-center gap-1 px-0.5 text-center leading-tight transition-colors
				{active ? 'bg-phosphor/10 font-medium text-phosphor-bright' : 'text-dim hover:bg-line/15 hover:text-ledger'}"
		>
			<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" class="w-5 h-5 {active ? 'text-phosphor' : ''}">
				<path d={icons[tab.key]} />
			</svg>
			<span>{tab.label()}</span>
		</a>
	{/each}

	<button
		onclick={toggleMore}
		aria-expanded={moreOpen}
		aria-haspopup="dialog"
		class="flex flex-col items-center justify-center gap-1 px-0.5 leading-tight transition-colors {moreOpen || moreItems.some((item) => isActive(item.href, $page.url.pathname)) ? 'bg-phosphor/10 font-medium text-phosphor-bright' : 'text-dim hover:bg-line/15 hover:text-ledger'}"
	>
		<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" class="w-5 h-5 {moreOpen ? 'text-phosphor' : ''}">
			<path d="M4 8h16M4 12h16M4 16h16" />
		</svg>
		<span>{m.layout_more()}</span>
	</button>
</nav>

{#if moreOpen}
	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div class="md:hidden fixed inset-0 bg-[rgb(var(--scrim-rgb)/var(--scrim-nav))] z-40" onclick={closeMore}></div>

	<div
		bind:this={sheetEl}
		tabindex="-1"
		onkeydown={handleKeydown}
		role="dialog"
		aria-modal="true"
		aria-label={m.layout_more()}
		class="md:hidden fixed bottom-16 left-0 right-0 max-h-[calc(100dvh-5rem)] overflow-y-auto bg-tape border-t border-line rounded-t-lg p-4 z-50"
		transition:slideUp
	>
		<div class="grid grid-cols-3 gap-2 sm:grid-cols-6">
			{#each moreItems as item}
				{@const active = isActive(item.href, $page.url.pathname)}
				<a
					href={item.href}
					onclick={closeMore}
					aria-current={active ? 'page' : undefined}
					class="flex min-w-0 flex-col items-center justify-center gap-1.5 rounded-md px-1 py-3 text-center text-sm leading-tight transition-colors {active ? 'bg-phosphor/10 font-medium text-phosphor-bright' : 'text-dim hover:bg-line/15 hover:text-ledger'}"
				>
					<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" class="w-6 h-6 {active ? 'text-phosphor' : ''}">
						<path d={icons[item.key]} />
					</svg>
					<span>{item.label()}</span>
				</a>
			{/each}
		</div>
	</div>
{/if}
