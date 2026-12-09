<script lang="ts">
	import { onMount, tick } from 'svelte';
	import Progress from '$lib/components/primitives/Progress.svelte';
	import Button from '$lib/components/primitives/Button.svelte';
	import Skeleton from '$lib/components/primitives/Skeleton.svelte';
	import ErrorState from '$lib/components/primitives/ErrorState.svelte';
	import EmptyState from '$lib/components/primitives/EmptyState.svelte';
	import { budgets } from '$lib/stores/budgets.svelte';
	import { categories, systemName } from '$lib/stores/categories.svelte';
	import { settings } from '$lib/stores/settings.svelte';
	import { toast } from '$lib/stores/toast.svelte';
	import { getDb } from '$lib/db';
	import { formatCurrency, formatCurrencyCompact, isLongCurrency } from '$lib/utils/currency';
	import { parseAmount } from '$lib/utils/number_parse';
	import { mapError } from '$lib/utils/errors';
	import { formatMonth } from '$lib/utils/date';
	import { nextBudgetableId, monthStepFromKey } from '$lib/utils/budgets';
	import * as m from '$lib/paraglide/messages';
	import { profileDraft, isDraftsFrozen } from '$lib/profiles/drafts.svelte';

	let editing = $state<string | null>(null);
	let editValue = $state('');
	let editError = $state('');
	let hasPrevAllocations = $state(false);
	let editInputEl = $state<HTMLInputElement>();
	let saving = $state(false);

	onMount(async () => {
		await Promise.all([categories.load(), budgets.load()]);
	});

	// Refresh when allocations change (e.g. after a roll-over or a new month),
	// and re-check whether the previous month has allocations (for the
	// "Copy from previous" guard).
	$effect(() => { budgets.items; budgets.month; void checkPrevAllocations(); });

	let totalAllocated = $derived(budgets.items.reduce((s, b) => s + b.allocated, 0));
	let totalSpent = $derived(budgets.items.reduce((s, b) => s + b.spent, 0));
	let totalAvailable = $derived(budgets.items.reduce((s, b) => s + (b.available ?? b.allocated - b.spent), 0));
	let pool = $derived(budgets.toBudget);
	let remainingToAllocate = $derived(Math.max(0, pool?.to_budget ?? 0));

	function bucketName(typeId: string): string {
		// System buckets have localised display names; user-created buckets
		// use their DB name directly. Unknown IDs fall back to "Uncategorised".
		return systemName(typeId)
			?? categories.buckets.find((b) => b.id === typeId)?.name
			?? m.dashboard_uncategorized_bucket();
	}

	function stepMonth(delta: number) {
		const [y, m] = budgets.month.split('-').map(Number);
		const d = new Date(y, m - 1 + delta, 1);
		editing = null;
		void budgets.load(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
	}

	let editOriginal = $state('');
	let editPrevAllocated = $state(0);

	function startEdit(typeId: string, current: number) {
		if (saving) return;
		editing = typeId;
		editValue = current > 0 ? String(current) : '';
		editOriginal = editValue;
		editPrevAllocated = current;
		editError = '';
	}

	async function cancelEdit(typeId: string) {
		editing = null;
		await tick();
		document.getElementById(`budget-allocation-${typeId}`)?.focus();
	}

	async function toggleRollover(id: string, enabled: boolean, el: HTMLInputElement) {
		try {
			await categories.setRolloverEnabled(id, enabled);
		} catch (e) {
			// The write did not land and the store never reloaded, so the checkbox
			// would keep the flipped DOM state that neither the store nor the DB
			// holds. Surface the failure (the toast-on-error idiom the other
			// mutation handlers on this screen use), resync the buckets, then force
			// the control back to the stored flag — Svelte does not re-apply
			// `checked` when the bound value is unchanged, so the reload alone would
			// leave the DOM flipped.
			toast.show(mapError(e));
			await categories.load();
			el.checked = (categories.buckets.find((b) => b.id === id)?.rollover_enabled ?? 1) === 1;
			return;
		}
		await budgets.load();
	}

	function blurEdit(event: FocusEvent & { currentTarget: HTMLElement }) {
		// The field and its Save and Cancel buttons share one edit. Tab can
		// reach either button before leaving the group.
		if (!editing || saving || event.currentTarget.contains(event.relatedTarget as Node | null)) return;
		if (editValue.trim() === editOriginal.trim()) editing = null;
		else if (editError === '') void saveEdit(editing);
	}

	async function saveEdit(typeId: string): Promise<boolean> {
		if (saving || isDraftsFrozen()) return false;
		let parsed: number;
		try {
			parsed = editValue.trim() ? parseAmount(editValue, settings.locale, settings.currency) : 0;
		} catch {
			editError = m.validation_invalid_amount();
			return false;
		}
		const month = budgets.month;
		const prevAllocated = editPrevAllocated;
		saving = true;
		try {
			await budgets.setAllocation(typeId, parsed, month);
			toast.show(m.budgets_updated(), {
				action: m.common_undo(),
				duration: 5000,
				onaction: async () => {
					await budgets.setAllocation(typeId, prevAllocated, month);
					toast.show(m.budgets_updated());
				}
			});
			editing = null;
			editError = '';
			return true;
		} catch (error) {
			if (editing === typeId) editError = mapError(error);
			else toast.show(mapError(error));
			return false;
		} finally {
			saving = false;
		}
	}

	// Enter chains: commit this field, then land straight in the next
	// budgetable bucket's field so the monthly ritual is one pass.
	async function commitAndAdvance(typeId: string) {
		const month = budgets.month;
		const ok = await saveEdit(typeId);
		if (!ok || month !== budgets.month) return;
		const nextId = nextBudgetableId(budgetableBuckets, typeId);
		if (nextId) {
			startEdit(nextId, getBudget(nextId)?.allocated ?? 0);
		} else {
			await tick();
			document.getElementById(`budget-allocation-${typeId}`)?.focus();
		}
	}

	function onKeydown(e: KeyboardEvent) {
		// Typing an allocation must never step the month — arrows only work
		// when focus is outside any text field (mirrors the layout shell guard).
		const target = e.target as HTMLElement;
		if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) return;
		const step = monthStepFromKey(e.key);
		if (step !== 0) {
			e.preventDefault();
			stepMonth(step);
		}
	}

	const budgetableBuckets = $derived(categories.buckets.filter((b) => b.budgetable));

	// Guard "Copy from previous": only show when the previous month actually
	// has allocations to copy. Without this, the button appears on the very
	// first month where there's nothing behind it.
	function previousMonthKey(m: string): string {
		const [y, mo] = m.split('-').map(Number);
		return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, '0')}`;
	}

	// Monotonic token for the in-flight check. `checkPrevAllocations` re-runs on
	// every `budgets.month`/`items` change, so a slow `hasAllocations(prev)` from
	// an outgoing month could otherwise land last and set the "Copy from previous"
	// guard for the wrong month. Only the newest pass may write.
	let prevAllocToken = 0;

	async function checkPrevAllocations() {
		const token = ++prevAllocToken;
		const prev = previousMonthKey(budgets.month);
		const has = await getDb().budgets.hasAllocations(prev);
		if (token === prevAllocToken) hasPrevAllocations = has;
	}

	function getBudget(typeId: string) {
		return budgets.items.find((b) => b.type_id === typeId);
	}

	$effect(() => { editInputEl?.focus(); });
</script>

<svelte:window onkeydown={onKeydown} />

<div class="space-y-6">
	<div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
		<h1 class="page-title">{m.budgets_title()}</h1>
		<div class="flex items-center gap-2 text-sm">
			<button onclick={() => stepMonth(-1)} aria-label={m.budgets_previous_month()} class="min-w-11 min-h-11 inline-flex items-center justify-center text-dim hover:text-ledger rounded hover:bg-line/40">◀</button>
			<span class="plate">{formatMonth(budgets.month, settings.locale)}</span>
			<button onclick={() => stepMonth(1)} aria-label={m.budgets_next_month()} class="min-w-11 min-h-11 inline-flex items-center justify-center text-dim hover:text-ledger rounded hover:bg-line/40">▶</button>
		</div>
	</div>

	{#if budgets.loading}
		<div class="surface rounded-lg p-4">
			<Skeleton lines={5} />
		</div>
	{:else if budgets.error || categories.error}
		<ErrorState description={(budgets.error || categories.error) ?? ''} onRetry={() => { void categories.load(); void budgets.load(); }} />
	{:else}
	{#if !budgets.hasAllocations}
		<div class="bg-phosphor/10 border border-phosphor/30 rounded-lg p-4 flex flex-wrap items-center justify-between gap-3">
			<p class="text-sm text-phosphor">{m.budgets_no_budget_for_month()}</p>
			{#if hasPrevAllocations}
				<Button size="sm" variant="secondary" onclick={() => budgets.copyFromPrevious()}>{m.budgets_copy_from_previous()}</Button>
			{/if}
		</div>
	{/if}

	{#if pool && pool.overassigned > 0}
		<div class="bg-debit/10 border border-debit/30 rounded-lg p-3">
			<p class="text-sm text-debit">{m.budgets_over_allocated({ amount: formatCurrency(pool.overassigned, settings.currency, settings.locale) })}</p>
		</div>
	{/if}

	<div class="space-y-4">
		{#if budgetableBuckets.length === 0}
			<div class="surface rounded-lg">
				<EmptyState message={m.budgets_no_budget_for_month()} glyph="envelope" title={m.empty_title_budgets()} />
			</div>
		{:else}
		<!-- Summary surface — the VFD window: income, allocated, spent, available. -->
		<div class="surface rounded-lg p-4">
			<dl class="grid gap-2 lg:grid-cols-3 lg:gap-4 lg:text-center">
				<div class="flex flex-wrap items-baseline justify-between gap-x-3 lg:block">
					<dt class="plate">{m.budgets_summary_income()}</dt>
					<dd class="figures-glow text-lg text-ledger wrap-anywhere">{formatCurrency(pool?.income ?? 0, settings.currency, settings.locale)}</dd>
				</div>
				<div class="flex flex-wrap items-baseline justify-between gap-x-3 lg:block">
					<dt class="plate">{m.budgets_pool_assigned()}</dt>
					<dd class="figures text-lg text-ledger wrap-anywhere">{formatCurrency(totalAllocated, settings.currency, settings.locale)}</dd>
				</div>
				<div class="flex flex-wrap items-baseline justify-between gap-x-3 lg:block">
					<dt class="plate">{m.budgets_summary_spent()}</dt>
					<dd class="figures text-lg wrap-anywhere {totalSpent > totalAllocated ? 'text-debit' : 'text-ledger'}">{formatCurrency(totalSpent, settings.currency, settings.locale)}</dd>
				</div>
			</dl>
			{#if pool}
				<div class="mt-3 pt-3 border-t border-line flex flex-wrap justify-between gap-x-4 gap-y-1 text-xs text-dim wrap-anywhere">
					<span>{m.budgets_remaining()}: <span class="figures">{formatCurrency(remainingToAllocate, settings.currency, settings.locale)}</span></span>
					<span>{m.budgets_available()}: <span class="figures {totalAvailable < 0 ? 'text-debit' : ''}">{formatCurrency(totalAvailable, settings.currency, settings.locale)}</span></span>
				</div>
			{/if}
		</div>
		<div class="surface rounded-lg p-4" data-testid="to-budget">
			<div class="flex flex-wrap items-baseline justify-between gap-x-3">
				<p class="plate">{m.budgets_to_budget()}</p>
				<p class="figures text-lg wrap-anywhere {(pool?.to_budget ?? 0) < 0 ? 'text-debit' : 'figures-glow'}">{formatCurrency(pool?.to_budget ?? 0, settings.currency, settings.locale)}</p>
			</div>
			<div class="mt-3 pt-3 border-t border-line flex flex-wrap gap-x-4 gap-y-1 justify-between text-xs text-dim wrap-anywhere">
				<span>{m.budgets_pool_income()}: <span class="figures">{formatCurrency(pool?.income ?? 0, settings.currency, settings.locale)}</span></span>
				<span>{m.budgets_pool_carried_forward()}: <span class="figures">{formatCurrency(pool?.carried_forward ?? 0, settings.currency, settings.locale)}</span></span>
				<span>{m.budgets_pool_assigned()}: <span class="figures">{formatCurrency(pool?.assigned ?? 0, settings.currency, settings.locale)}</span></span>
				<span>{m.budgets_pool_overspent()}: <span class="figures">{formatCurrency(pool?.last_month_overspent ?? 0, settings.currency, settings.locale)}</span></span>
			</div>
		</div>
		{#each budgetableBuckets as bucket}
			{@const b = getBudget(bucket.id)}
			{@const allocated = b?.allocated ?? 0}
			{@const spent = b?.spent ?? 0}
			{@const rolledOver = b?.rolled_over ?? 0}
			{@const available = b?.available ?? allocated - spent}
			{@const pct = allocated > 0 ? Math.round((spent / allocated) * 100) : 0}
			{@const name = bucketName(bucket.id)}
			<div class="surface rounded-lg p-4 space-y-2">
				<div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
					<h3 id={`budget-bucket-${bucket.id}`} class="text-sm font-medium text-ledger wrap-anywhere">{name}</h3>
				{#if editing === bucket.id}
					<div role="group" aria-labelledby={`budget-bucket-${bucket.id}`} class="flex basis-full gap-1.5 items-center sm:basis-auto" onfocusout={blurEdit}>
						<input
							use:profileDraft={{ id: `budget-${bucket.id}`, snapshot: () => editValue, discard: () => editing = null }}
							bind:value={editValue}
							bind:this={editInputEl}
							readonly={saving}
							oninput={() => editError = ''}
							onkeydown={(e) => {
								if (e.key === 'Enter') { e.preventDefault(); void commitAndAdvance(bucket.id); }
								if (e.key === 'Escape' && !saving) void cancelEdit(bucket.id);
							}}
							placeholder="0"
							aria-label={name}
							aria-invalid={editError ? 'true' : undefined}
							aria-describedby={editError ? `budget-edit-error-${bucket.id}` : undefined}
							class="figures min-w-0 w-32 grow min-h-11 px-2 py-1 text-base sm:text-sm rounded-md border bg-ink text-ledger text-right {editError ? 'border-debit' : 'border-line'}"
						/>
						<button type="button" disabled={saving} onclick={() => saveEdit(bucket.id)} aria-label={m.common_save()} class="min-w-11 min-h-11 inline-flex items-center justify-center text-sm text-phosphor rounded hover:bg-line/40 disabled:opacity-40">✓</button>
						<button type="button" disabled={saving} onclick={() => cancelEdit(bucket.id)} aria-label={m.common_cancel()} class="min-w-11 min-h-11 inline-flex items-center justify-center text-sm text-dim rounded hover:bg-line/40 disabled:opacity-40">✕</button>
					</div>
					{:else}
						<button id={`budget-allocation-${bucket.id}`} type="button" onclick={() => startEdit(bucket.id, allocated)} class="figures min-h-6 pointer-coarse:min-h-11 text-xs text-ledger underline decoration-dotted underline-offset-4 hover:text-phosphor text-right wrap-anywhere"
							title="{formatCurrency(spent, settings.currency, settings.locale)} / {formatCurrency(allocated, settings.currency, settings.locale)}"
						>
							{#if allocated === 0 && spent === 0}
								<span class="text-dim">{m.budgets_not_budgeted()}</span>
							{:else}
								{isLongCurrency(spent, settings.currency, settings.locale) ? formatCurrencyCompact(spent, settings.currency, settings.locale) : formatCurrency(spent, settings.currency, settings.locale)}
								/ {isLongCurrency(allocated, settings.currency, settings.locale) ? formatCurrencyCompact(allocated, settings.currency, settings.locale) : formatCurrency(allocated, settings.currency, settings.locale)}
							{/if}
						</button>
					{/if}
				</div>
				{#if editing === bucket.id && editError}
					<p id={`budget-edit-error-${bucket.id}`} role="alert" class="text-xs text-debit">{editError}</p>
				{/if}
				<Progress value={pct} max={100} size="sm" label={name} />
				{#if rolledOver !== 0}
					<div class="text-xs text-dim">
						{m.budgets_rolled_in({ amount: formatCurrency(rolledOver, settings.currency, settings.locale) })}
					</div>
				{/if}
				<div class="flex flex-wrap justify-between gap-x-3 gap-y-1 text-xs text-dim wrap-anywhere">
					<span>{pct}% {m.budgets_used()}</span>
					<!-- A negative balance is a warning, not a footnote: debit ink
					     while the figure itself carries the number. -->
					<span class={available < 0 ? 'text-debit' : ''}>{formatCurrency(available, settings.currency, settings.locale)} {m.budgets_available()}</span>
				</div>
				<label class="flex items-center gap-2 text-xs text-dim" title={m.budgets_rollover_toggle_help()}>
					<input
						type="checkbox"
						checked={bucket.rollover_enabled === 1}
						onchange={(e) => void toggleRollover(bucket.id, e.currentTarget.checked, e.currentTarget)}
						aria-label="{m.budgets_rollover_toggle()} — {name}"
						class="min-w-5 min-h-5 accent-phosphor"
					/>
					<span>{m.budgets_rollover_toggle()}</span>
				</label>
			</div>
		{/each}
		{/if}
	</div>
	{/if}
</div>
