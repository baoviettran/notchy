<script lang="ts">
	import Button from '$lib/components/primitives/Button.svelte';
	import Input from '$lib/components/primitives/Input.svelte';
	import Select from '$lib/components/primitives/Select.svelte';
	import { forecast } from '$lib/stores/forecast.svelte';
	import { accounts } from '$lib/stores/accounts.svelte';
	import { categories, systemName } from '$lib/stores/categories.svelte';
	import { schedules } from '$lib/stores/schedules.svelte';
	import { settings } from '$lib/stores/settings.svelte';
	import { amountToInput, parseAmount } from '$lib/utils/number_parse';
	import { formatCurrency } from '$lib/utils/currency';
	import { formatDate, todayIso } from '$lib/utils/date';
	import { mapError } from '$lib/utils/errors';
	import { ulid } from '$lib/utils/id';
	import type { Transaction, ScheduleFrequency } from '$lib/db/client';
	import type { IncomeAction, IncomeOccurrence, ObligationTreatment } from '$lib/forecast/types';
	import * as m from '$lib/paraglide/messages';

	let { incomeCandidates }: { incomeCandidates: (occurrence: IncomeOccurrence) => Promise<Transaction[]> } = $props();

	const forecastState = $derived(forecast.state);
	const sources = $derived(forecastState?.sources ?? []);
	const occurrences = $derived(forecastState?.occurrences ?? []);
	// The anchor only seeds the recurrence; after a confirmation the next receipt is a later occurrence.
	const nextExpected = $derived.by(() => {
		const next = new Map<string, string>();
		for (const o of occurrences) {
			if (o.status !== 'expected') continue;
			const current = next.get(o.sourceId);
			if (!current || o.expectedDate < current) next.set(o.sourceId, o.expectedDate);
		}
		return next;
	});
	const obligations = $derived(forecastState?.obligations ?? []);
	const reserves = $derived(forecastState?.reserves ?? []);
	const billEarmarks = $derived(forecastState?.billEarmarks ?? []);
	const coverage = $derived(forecastState?.coverage ?? []);
	const exceptionalIds = $derived(forecastState?.exceptionalTransactionIds ?? []);

	const initial = forecast.state;
	let selectedAccountIds = $state<string[]>(initial ? [...initial.settings.selectedAccountIds] : []);
	let buffer = $state(initial ? amountToInput(initial.settings.buffer, settings.currency) : '');
	let synced = initial !== null;
	let accountsError = $state('');
	let accountsSaving = $state(false);

	$effect(() => {
		const s = forecast.state;
		if (!s || synced) return;
		selectedAccountIds = [...s.settings.selectedAccountIds];
		buffer = amountToInput(s.settings.buffer, settings.currency);
		synced = true;
	});

	const money = (amount: number) => formatCurrency(amount, settings.currency, settings.locale);
	const date = (iso: string) => formatDate(iso, settings.locale);

	function firstSelectedAccountId(): string {
		return (
			accounts.items.find((a) => selectedAccountIds.includes(a.id))?.id ??
			accounts.items[0]?.id ??
			''
		);
	}

	// Mirrors save-settings eligibility: live cash, checking or savings accounts only.
	const spendingAccounts = $derived(
		accounts.items.filter((a) => !a.archived && (a.type === 'cash' || a.type === 'checking' || a.type === 'savings'))
	);

	function toggleAccount(id: string, checked: boolean) {
		selectedAccountIds = checked
			? [...new Set([...selectedAccountIds, id])]
			: selectedAccountIds.filter((x) => x !== id);
	}

	// Same units as every other amount field; unlike them, an empty or zero buffer is valid.
	function parseBuffer(raw: string): number | null {
		if (/^[\s0.,]*$/.test(raw)) return 0;
		return amountOrNull(raw);
	}

	async function saveAccounts() {
		if (accountsSaving) return;
		accountsError = '';
		const parsedBuffer = parseBuffer(buffer);
		if (parsedBuffer === null) {
			accountsError = m.validation_invalid_amount();
			return;
		}
		const ordered = spendingAccounts.filter((a) => selectedAccountIds.includes(a.id)).map((a) => a.id);
		accountsSaving = true;
		try {
			await forecast.mutate({ kind: 'save-settings', payload: { selectedAccountIds: ordered, buffer: parsedBuffer } });
		} catch (e) {
			accountsError = mapError(e);
		} finally {
			accountsSaving = false;
		}
	}

	type SourceForm = {
		name: string;
		amount: string;
		accountId: string;
		frequency: ScheduleFrequency;
		anchorDate: string;
		endDate: string;
		fundsSpending: boolean;
	};

	let showSourceForm = $state(false);
	let editingSourceId = $state<string | null>(null);
	let sourceSaving = $state(false);
	let sourceError = $state('');
	let sourceForm = $state<SourceForm>({
		name: '',
		amount: '',
		accountId: '',
		frequency: 'monthly',
		anchorDate: '',
		endDate: '',
		fundsSpending: true
	});

	const frequencyOptions = $derived([
		{ value: 'weekly', label: m.schedules_freq_weekly() },
		{ value: 'biweekly', label: m.schedules_freq_biweekly() },
		{ value: 'monthly', label: m.schedules_freq_monthly() },
		{ value: 'yearly', label: m.schedules_freq_yearly() }
	]);

	function openAddSource() {
		editingSourceId = null;
		sourceError = '';
		sourceForm = {
			name: '',
			amount: '',
			accountId: firstSelectedAccountId(),
			frequency: 'monthly',
			anchorDate: '',
			endDate: '',
			fundsSpending: true
		};
		showSourceForm = true;
	}

	function openEditSource(source: (typeof sources)[number]) {
		editingSourceId = source.id;
		sourceError = '';
		sourceForm = {
			name: source.name,
			amount: amountToInput(source.amount, settings.currency),
			accountId: source.accountId,
			frequency: source.frequency,
			anchorDate: source.anchorDate,
			endDate: source.endDate ?? '',
			fundsSpending: source.fundsSpending
		};
		showSourceForm = true;
	}

	function amountOrNull(raw: string): number | null {
		if (!raw.trim()) return null;
		try {
			return parseAmount(raw, settings.locale, settings.currency);
		} catch {
			return null;
		}
	}

	async function saveSource(event: SubmitEvent) {
		event.preventDefault();
		if (sourceSaving) return;
		sourceError = '';
		if (!sourceForm.name.trim()) {
			sourceError = m.validation_name_required();
			return;
		}
		const amount = amountOrNull(sourceForm.amount);
		if (amount === null) {
			sourceError = sourceForm.amount.trim() ? m.validation_invalid_amount() : m.validation_amount_required();
			return;
		}
		if (!sourceForm.accountId) {
			sourceError = m.forms_select_account();
			return;
		}
		if (!sourceForm.anchorDate) {
			sourceError = m.forecast_setup_date_required();
			return;
		}
		sourceSaving = true;
		try {
			await forecast.mutate({
				kind: 'save-source',
				payload: {
					id: editingSourceId ?? ulid(),
					name: sourceForm.name.trim(),
					amount,
					accountId: sourceForm.accountId,
					frequency: sourceForm.frequency,
					anchorDate: sourceForm.anchorDate,
					endDate: sourceForm.endDate || null,
					enabled: true,
					fundsSpending: sourceForm.fundsSpending
				}
			});
			showSourceForm = false;
		} catch (e) {
			sourceError = mapError(e);
		} finally {
			sourceSaving = false;
		}
	}

	const unlinkedSchedules = $derived(
		schedules.items.filter((s) => s.kind === 'income' && !sources.some((src) => src.scheduleId === s.id))
	);

	async function enrollSchedule(scheduleId: string) {
		accountsError = '';
		try {
			await forecast.mutate({ kind: 'enroll-schedule', payload: { scheduleId, fundsSpending: true } });
		} catch (e) {
			accountsError = mapError(e);
		}
	}

	const today = todayIso();
	const dueOccurrences = $derived(
		occurrences.filter((o) => o.status === 'expected' && o.expectedDate <= today)
	);
	const sourceName = (sourceId: string) => sources.find((s) => s.id === sourceId)?.name ?? '';

	let openOccurrenceId = $state<string | null>(null);
	let candidatesByOccurrence = $state<Record<string, Transaction[]>>({});
	let rescheduleDates = $state<Record<string, string>>({});
	let incomeError = $state('');

	async function confirmIncome(occurrence: IncomeOccurrence) {
		incomeError = '';
		openOccurrenceId = occurrence.id;
		rescheduleDates = { ...rescheduleDates, [occurrence.id]: rescheduleDates[occurrence.id] ?? '' };
		try {
			const candidates = await incomeCandidates(occurrence);
			candidatesByOccurrence = { ...candidatesByOccurrence, [occurrence.id]: candidates };
		} catch (e) {
			incomeError = mapError(e);
		}
	}

	async function resolveIncome(occurrence: IncomeOccurrence, action: IncomeAction, transactionId: string | null = null, expectedDate: string | null = null) {
		incomeError = '';
		try {
			await forecast.mutate({
				kind: 'resolve-income',
				payload: {
					occurrenceId: occurrence.id,
					action,
					actualTransaction: null,
					transactionId,
					expectedDate
				}
			});
			openOccurrenceId = null;
		} catch (e) {
			incomeError = mapError(e);
		}
	}

	function reschedule(occurrence: IncomeOccurrence) {
		const expectedDate = rescheduleDates[occurrence.id] ?? '';
		if (!expectedDate) {
			incomeError = m.forecast_setup_date_required();
			return;
		}
		void resolveIncome(occurrence, 'reschedule', null, expectedDate);
	}

	const openObligations = $derived(obligations.filter((o) => o.status === 'open'));

	type BillForm = {
		name: string;
		amount: string;
		dueDate: string;
		accountId: string;
		bucketId: string;
		treatment: Extract<ObligationTreatment, 'ordinary' | 'exceptional'>;
	};

	let showBillForm = $state(false);
	let billSaving = $state(false);
	let billError = $state('');
	let billForm = $state<BillForm>({
		name: '',
		amount: '',
		dueDate: '',
		accountId: '',
		bucketId: '',
		treatment: 'ordinary'
	});

	const bucketOptions = $derived([
		{ value: '', label: m.forecast_setup_no_bucket() },
		...categories.buckets.map((b) => ({ value: b.id, label: systemName(b.id) ?? b.name }))
	]);
	const treatmentOptions = $derived([
		{ value: 'ordinary', label: m.forecast_setup_ordinary() },
		{ value: 'exceptional', label: m.forecast_setup_exceptional() }
	]);

	function openAddBill() {
		billError = '';
		billForm = {
			name: '',
			amount: '',
			dueDate: '',
			accountId: firstSelectedAccountId(),
			bucketId: '',
			treatment: 'ordinary'
		};
		showBillForm = true;
	}

	async function saveBill(event: SubmitEvent) {
		event.preventDefault();
		if (billSaving) return;
		billError = '';
		if (!billForm.name.trim()) {
			billError = m.validation_name_required();
			return;
		}
		const amount = amountOrNull(billForm.amount);
		if (amount === null) {
			billError = billForm.amount.trim() ? m.validation_invalid_amount() : m.validation_amount_required();
			return;
		}
		if (!billForm.dueDate) {
			billError = m.forecast_setup_date_required();
			return;
		}
		if (!billForm.accountId) {
			billError = m.forms_select_account();
			return;
		}
		if (billForm.treatment === 'ordinary' && !billForm.bucketId) {
			billError = m.forecast_setup_bucket_required();
			return;
		}
		billSaving = true;
		try {
			await forecast.mutate({
				kind: 'save-obligation',
				payload: {
					id: ulid(),
					name: billForm.name.trim(),
					kind: 'expense',
					accountId: billForm.accountId,
					transferAccountId: null,
					amount,
					dueDate: billForm.dueDate,
					bucketId: billForm.bucketId || null,
					treatment: billForm.treatment
				}
			});
			showBillForm = false;
		} catch (e) {
			billError = mapError(e);
		} finally {
			billSaving = false;
		}
	}

	async function cancelObligation(id: string) {
		accountsError = '';
		try {
			await forecast.mutate({ kind: 'cancel-obligation', payload: { id } });
		} catch (e) {
			accountsError = mapError(e);
		}
	}

	type ReserveForm = { name: string; amount: string; accountId: string; bucketId: string };

	let showReserveForm = $state(false);
	let reserveSaving = $state(false);
	let reserveError = $state('');
	let reserveForm = $state<ReserveForm>({ name: '', amount: '', accountId: '', bucketId: '' });

	function openAddReserve() {
		reserveError = '';
		reserveForm = { name: '', amount: '', accountId: firstSelectedAccountId(), bucketId: '' };
		showReserveForm = true;
	}

	async function saveReserve(event: SubmitEvent) {
		event.preventDefault();
		if (reserveSaving) return;
		reserveError = '';
		if (!reserveForm.name.trim()) {
			reserveError = m.validation_name_required();
			return;
		}
		const amount = amountOrNull(reserveForm.amount);
		if (amount === null) {
			reserveError = reserveForm.amount.trim() ? m.validation_invalid_amount() : m.validation_amount_required();
			return;
		}
		if (!reserveForm.accountId) {
			reserveError = m.forms_select_account();
			return;
		}
		reserveSaving = true;
		try {
			await forecast.mutate({
				kind: 'save-reserve',
				payload: {
					id: ulid(),
					name: reserveForm.name.trim(),
					accountId: reserveForm.accountId,
					bucketId: reserveForm.bucketId || null,
					amount
				}
			});
			showReserveForm = false;
		} catch (e) {
			reserveError = mapError(e);
		} finally {
			reserveSaving = false;
		}
	}

	let holdObligationId = $state<Record<string, string>>({});
	let holdAmount = $state<Record<string, string>>({});

	async function holdForBill(reserveId: string) {
		accountsError = '';
		const obligationId = holdObligationId[reserveId] ?? '';
		const amount = amountOrNull(holdAmount[reserveId] ?? '');
		if (!obligationId) {
			accountsError = m.forecast_setup_select_bill();
			return;
		}
		if (amount === null) {
			accountsError = m.validation_amount_required();
			return;
		}
		try {
			await forecast.mutate({ kind: 'set-bill-earmark', payload: { id: ulid(), reserveId, obligationId, amount } });
		} catch (e) {
			accountsError = mapError(e);
		}
	}

	async function releaseEarmark(id: string) {
		accountsError = '';
		try {
			await forecast.mutate({ kind: 'release-bill-earmark', payload: { id } });
		} catch (e) {
			accountsError = mapError(e);
		}
	}

	async function includeAgain(transactionId: string) {
		accountsError = '';
		try {
			await forecast.mutate({ kind: 'set-exceptional', payload: { transactionId, exceptional: false } });
		} catch (e) {
			accountsError = mapError(e);
		}
	}

	const activeEarmarks = $derived(billEarmarks.filter((e) => e.status === 'active'));
	const obligationName = (id: string) => obligations.find((o) => o.id === id)?.name ?? id;
</script>

<div class="space-y-6">
	{#if accountsError}<p class="text-sm text-debit" role="alert">{accountsError}</p>{/if}

	<section class="surface rounded-lg p-4 space-y-3" aria-labelledby="forecast-accounts-title">
		<h2 id="forecast-accounts-title" class="plate">{m.forecast_setup_accounts()}</h2>
		<div class="space-y-2">
			{#each spendingAccounts as account (account.id)}
				<label class="flex items-center gap-2 text-sm text-ledger pointer-coarse:min-h-11 wrap-anywhere">
					<input
						type="checkbox"
						checked={selectedAccountIds.includes(account.id)}
						onchange={(e) => toggleAccount(account.id, e.currentTarget.checked)}
						class="size-4 shrink-0 accent-phosphor"
					/>
					{account.name}
				</label>
			{/each}
		</div>
		<Input label={m.forecast_setup_buffer()} bind:value={buffer} />
		<Button disabled={accountsSaving} onclick={saveAccounts}>{m.forecast_setup_save_accounts()}</Button>
	</section>

	<section class="surface rounded-lg p-4 space-y-3" aria-labelledby="forecast-income-title">
		<div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
			<h2 id="forecast-income-title" class="plate">{m.forecast_setup_income()}</h2>
			<Button size="sm" variant="secondary" onclick={openAddSource}>{m.forecast_setup_add_income()}</Button>
		</div>

		<ul class="space-y-2">
			{#each sources as source (source.id)}
				<li class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-line pt-2 text-sm wrap-anywhere">
					<div class="min-w-0">
						<p class="text-ledger font-medium">{source.name}</p>
						<p class="text-dim">
							<span class="figures">{money(source.amount)}</span> · {m.forecast_setup_next_payment({ date: date(nextExpected.get(source.id) ?? source.anchorDate) })}
						</p>
					</div>
					<button
						type="button"
						class="min-h-8 pointer-coarse:min-h-11 text-ledger hover:text-phosphor text-sm"
						aria-label={m.forecast_setup_edit_source({ name: source.name })}
						onclick={() => openEditSource(source)}
					>{m.common_edit()}</button>
				</li>
			{/each}
		</ul>

		{#each unlinkedSchedules as schedule (schedule.id)}
			<Button size="sm" variant="secondary" onclick={() => enrollSchedule(schedule.id)}>
				{m.forecast_setup_use_schedule({ payee: schedule.payee ?? schedule.name })}
			</Button>
		{/each}

		{#if showSourceForm}
			<form class="space-y-3 border-t border-line pt-3" aria-label={m.forecast_setup_income_form()} onsubmit={saveSource}>
				{#if sourceError}<p class="text-sm text-debit" role="alert">{sourceError}</p>{/if}
				<Input label={m.common_name()} bind:value={sourceForm.name} maxlength={64} />
				<Input label={m.common_amount()} bind:value={sourceForm.amount} placeholder={m.forms_amount_placeholder()} />
				<Select label={m.schedules_account()} bind:value={sourceForm.accountId} options={accounts.items.map((a) => ({ value: a.id, label: a.name }))} />
				<Select label={m.schedules_frequency()} bind:value={sourceForm.frequency} options={frequencyOptions} />
				<div class="space-y-1.5">
					<label for="forecast-source-anchor" class="plate block">{m.forecast_setup_next_date()}</label>
					<input
						id="forecast-source-anchor"
						type="date"
						bind:value={sourceForm.anchorDate}
						class="w-full px-3 py-2 text-base rounded-md border border-line bg-ink text-ledger focus-visible:outline-none focus-visible:border-phosphor"
					/>
				</div>
				<div class="space-y-1.5">
					<label for="forecast-source-end" class="plate block">{m.forecast_setup_end_date()}</label>
					<input
						id="forecast-source-end"
						type="date"
						bind:value={sourceForm.endDate}
						class="w-full px-3 py-2 text-base rounded-md border border-line bg-ink text-ledger focus-visible:outline-none focus-visible:border-phosphor"
					/>
				</div>
				<label class="flex items-center gap-2 text-sm text-ledger">
					<input type="checkbox" bind:checked={sourceForm.fundsSpending} />
					{m.forecast_setup_funds_spending()}
				</label>
				<div class="flex justify-end gap-2">
					<Button variant="ghost" onclick={() => (showSourceForm = false)}>{m.common_cancel()}</Button>
					<Button type="submit" disabled={sourceSaving}>{m.common_save()}</Button>
				</div>
			</form>
		{/if}
	</section>

	{#if dueOccurrences.length > 0}
		<section class="surface rounded-lg p-4 space-y-3" aria-labelledby="forecast-due-title">
			<h2 id="forecast-due-title" class="plate">{m.forecast_setup_due_income()}</h2>
			{#if incomeError}<p class="text-sm text-debit" role="alert">{incomeError}</p>{/if}
			{#each dueOccurrences as occurrence (occurrence.id)}
				<div class="space-y-2 border-t border-line pt-2 first:border-0 first:pt-0">
					<Button size="sm" onclick={() => confirmIncome(occurrence)}>
						{m.forecast_setup_confirm_income({ name: sourceName(occurrence.sourceId) })}
					</Button>
					{#if openOccurrenceId === occurrence.id}
						<ul class="space-y-1">
							{#each candidatesByOccurrence[occurrence.id] ?? [] as candidate (candidate.id)}
								<li>
									<Button
										size="sm"
										variant="secondary"
										onclick={() => resolveIncome(occurrence, 'received-link', candidate.id, null)}
									>
										{m.forecast_setup_link({ label: candidate.payee ?? money(candidate.amount) })}
									</Button>
								</li>
							{/each}
						</ul>
						<div class="flex flex-wrap items-end gap-2">
							<Button size="sm" variant="ghost" onclick={() => resolveIncome(occurrence, 'skip', null, null)}>
								{m.forecast_setup_skip()}
							</Button>
							<div class="space-y-1.5">
								<label for="forecast-reschedule-{occurrence.id}" class="plate block">{m.forecast_setup_new_date()}</label>
								<input
									id="forecast-reschedule-{occurrence.id}"
									type="date"
									value={rescheduleDates[occurrence.id] ?? ''}
									oninput={(e) => (rescheduleDates = { ...rescheduleDates, [occurrence.id]: e.currentTarget.value })}
									class="px-3 py-2 text-base rounded-md border border-line bg-ink text-ledger focus-visible:outline-none focus-visible:border-phosphor"
								/>
							</div>
							<Button size="sm" variant="secondary" onclick={() => reschedule(occurrence)}>{m.forecast_setup_reschedule()}</Button>
						</div>
					{/if}
				</div>
			{/each}
		</section>
	{/if}

	<section class="surface rounded-lg p-4 space-y-3" aria-labelledby="forecast-bills-title">
		<div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
			<h2 id="forecast-bills-title" class="plate">{m.forecast_setup_bills()}</h2>
			<Button size="sm" variant="secondary" onclick={openAddBill}>{m.forecast_setup_add_bill()}</Button>
		</div>

		<ul class="space-y-2">
			{#each openObligations as obligation (obligation.id)}
				<li class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-line pt-2 text-sm wrap-anywhere">
					<div class="min-w-0">
						<p class="text-ledger font-medium">{obligation.name}</p>
						<p class="text-dim">{m.forecast_setup_remaining({ amount: money(obligation.remainingAmount) })}</p>
					</div>
					<Button size="sm" variant="ghost" onclick={() => cancelObligation(obligation.id)}>
						{m.forecast_setup_cancel_obligation()}
					</Button>
				</li>
			{/each}
		</ul>

		{#if showBillForm}
			<form class="space-y-3 border-t border-line pt-3" aria-label={m.forecast_setup_bill_form()} onsubmit={saveBill}>
				{#if billError}<p class="text-sm text-debit" role="alert">{billError}</p>{/if}
				<Input label={m.common_name()} bind:value={billForm.name} maxlength={64} />
				<Input label={m.common_amount()} bind:value={billForm.amount} placeholder={m.forms_amount_placeholder()} />
				<div class="space-y-1.5">
					<label for="forecast-bill-due" class="plate block">{m.forecast_setup_due_date()}</label>
					<input
						id="forecast-bill-due"
						type="date"
						bind:value={billForm.dueDate}
						class="w-full px-3 py-2 text-base rounded-md border border-line bg-ink text-ledger focus-visible:outline-none focus-visible:border-phosphor"
					/>
				</div>
				<Select label={m.schedules_account()} bind:value={billForm.accountId} options={accounts.items.map((a) => ({ value: a.id, label: a.name }))} />
				<Select label={m.forecast_setup_bucket()} bind:value={billForm.bucketId} options={bucketOptions} />
				<Select label={m.forecast_setup_treatment()} bind:value={billForm.treatment} options={treatmentOptions} />
				<div class="flex justify-end gap-2">
					<Button variant="ghost" onclick={() => (showBillForm = false)}>{m.common_cancel()}</Button>
					<Button type="submit" disabled={billSaving}>{m.common_save()}</Button>
				</div>
			</form>
		{/if}
	</section>

	<section class="surface rounded-lg p-4 space-y-3" aria-labelledby="forecast-reserves-title">
		<div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
			<h2 id="forecast-reserves-title" class="plate">{m.forecast_setup_reserves()}</h2>
			<Button size="sm" variant="secondary" onclick={openAddReserve}>{m.forecast_setup_add_reserve()}</Button>
		</div>

		<ul class="space-y-3">
			{#each reserves as reserve (reserve.id)}
				<li class="space-y-2 border-t border-line pt-2 text-sm wrap-anywhere">
					<div class="flex flex-wrap items-center justify-between gap-3">
						<div class="min-w-0">
							<p class="text-ledger font-medium">{reserve.name}</p>
							<p class="text-dim">{m.forecast_setup_remaining({ amount: money(reserve.remainingAmount) })}</p>
						</div>
					</div>
					<div class="flex flex-wrap items-end gap-2">
						<div class="min-w-0 basis-full space-y-1.5 sm:basis-60">
							<label for="forecast-hold-bill-{reserve.id}" class="plate block">{m.forecast_setup_bill_form()}</label>
							<select
								id="forecast-hold-bill-{reserve.id}"
								value={holdObligationId[reserve.id] ?? ''}
								onchange={(e) => (holdObligationId = { ...holdObligationId, [reserve.id]: e.currentTarget.value })}
								class="w-full px-3 py-2 text-base rounded-md border border-line bg-ink text-ledger focus-visible:outline-none focus-visible:border-phosphor"
							>
								<option value="">{m.common_none()}</option>
								{#each openObligations as obligation (obligation.id)}
									<option value={obligation.id}>{obligation.name}</option>
								{/each}
							</select>
						</div>
						<div class="space-y-1.5">
							<label for="forecast-hold-amount-{reserve.id}" class="plate block">{m.forecast_setup_hold_amount()}</label>
							<input
								id="forecast-hold-amount-{reserve.id}"
								type="text"
								inputmode="numeric"
								value={holdAmount[reserve.id] ?? ''}
								oninput={(e) => (holdAmount = { ...holdAmount, [reserve.id]: e.currentTarget.value })}
								class="w-32 px-3 py-2 text-base rounded-md border border-line bg-ink text-ledger focus-visible:outline-none focus-visible:border-phosphor"
							/>
						</div>
						<Button size="sm" variant="secondary" onclick={() => holdForBill(reserve.id)}>
							{m.forecast_setup_hold_for_bill()}
						</Button>
					</div>
				</li>
			{/each}
		</ul>

		{#if showReserveForm}
			<form class="space-y-3 border-t border-line pt-3" aria-label={m.forecast_setup_reserve_form()} onsubmit={saveReserve}>
				{#if reserveError}<p class="text-sm text-debit" role="alert">{reserveError}</p>{/if}
				<Input label={m.common_name()} bind:value={reserveForm.name} maxlength={64} />
				<Input label={m.common_amount()} bind:value={reserveForm.amount} placeholder={m.forms_amount_placeholder()} />
				<Select label={m.schedules_account()} bind:value={reserveForm.accountId} options={accounts.items.map((a) => ({ value: a.id, label: a.name }))} />
				<Select label={m.forecast_setup_bucket()} bind:value={reserveForm.bucketId} options={bucketOptions} />
				<div class="flex justify-end gap-2">
					<Button variant="ghost" onclick={() => (showReserveForm = false)}>{m.common_cancel()}</Button>
					<Button type="submit" disabled={reserveSaving}>{m.common_save()}</Button>
				</div>
			</form>
		{/if}

		{#if activeEarmarks.length > 0}
			<ul class="space-y-1 border-t border-line pt-3 text-sm">
				{#each activeEarmarks as earmark (earmark.id)}
					<li class="flex flex-wrap items-center justify-between gap-3">
						<span class="text-dim">{obligationName(earmark.obligationId)} · {money(earmark.amount)}</span>
						<Button size="sm" variant="ghost" onclick={() => releaseEarmark(earmark.id)}>{m.forecast_setup_release()}</Button>
					</li>
				{/each}
			</ul>
		{/if}
	</section>

	<section class="surface rounded-lg p-4 space-y-3" aria-labelledby="forecast-history-title">
		<h2 id="forecast-history-title" class="plate">{m.forecast_setup_history()}</h2>
		{#if coverage.length === 0}
			<p class="text-sm text-dim">{m.forecast_setup_no_coverage()}</p>
		{:else}
			<ul class="space-y-1 text-sm text-dim">
				{#each coverage as range (range.from + range.through)}
					<li>
						{m.forecast_setup_coverage_range({ from: date(range.from), through: date(range.through) })}
						{#if !range.complete}· {m.forecast_setup_coverage_incomplete()}{/if}
					</li>
				{/each}
			</ul>
		{/if}
		<p class="text-sm">{m.forecast_setup_exceptional_count({ count: exceptionalIds.length })}</p>
		<ul class="space-y-1">
			{#each exceptionalIds as transactionId (transactionId)}
				<li>
					<Button size="sm" variant="ghost" onclick={() => includeAgain(transactionId)}>{m.forecast_setup_include_again()}</Button>
				</li>
			{/each}
		</ul>
	</section>
</div>
