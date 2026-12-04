<script lang="ts">
	import { onMount } from 'svelte';
	import ForecastSettings from '$lib/components/forms/ForecastSettings.svelte';
	import { forecast } from '$lib/stores/forecast.svelte';
	import { accounts } from '$lib/stores/accounts.svelte';
	import { categories } from '$lib/stores/categories.svelte';
	import { schedules } from '$lib/stores/schedules.svelte';
	import { getDb } from '$lib/db';
	import type { Transaction } from '$lib/db/client';
	import type { IncomeOccurrence } from '$lib/forecast/types';
	import * as m from '$lib/paraglide/messages';

	const DAY_MS = 86_400_000;

	async function incomeCandidates(occurrence: IncomeOccurrence): Promise<Transaction[]> {
		const source = forecast.state?.sources.find((s) => s.id === occurrence.sourceId);
		if (!source) return [];
		const expected = Date.parse(occurrence.expectedDate);
		const transactions = await getDb().transactions.list({ kind: 'income' });
		return transactions.filter(
			(t) => t.account_id === source.accountId && Math.abs(Date.parse(t.date) - expected) <= 7 * DAY_MS
		);
	}

	onMount(() => {
		void Promise.all([forecast.refresh(), accounts.load(), categories.load(), schedules.load()]);
	});
</script>

<div class="space-y-6">
	<a href="/settings" class="text-xs text-dim hover:text-phosphor">← {m.nav_settings()}</a>
	<div class="space-y-2">
		<h1 class="page-title">{m.forecast_setup_title()}</h1>
		<p class="text-sm text-dim max-w-xl">{m.forecast_setup_description()}</p>
	</div>
	<ForecastSettings {incomeCandidates} />
</div>
