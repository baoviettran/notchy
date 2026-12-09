<script lang="ts">
	import Switch from '$lib/components/primitives/Switch.svelte';
	import { scaleLinear } from 'd3-scale';
	import { line } from 'd3-shape';
	import * as m from '$lib/paraglide/messages';
	import { settings } from '$lib/stores/settings.svelte';
	import { formatCurrency } from '$lib/utils/currency';
	import { formatDate } from '$lib/utils/date';
	import { isoToDays } from '$lib/forecast/civil';
	import type { DailyCumulative, ForecastEvaluation, ForecastResult } from '$lib/forecast/types';

	let {
		evaluation,
		accountNames = {},
		setupHref = '/settings/forecast'
	}: { evaluation: ForecastEvaluation; accountNames?: Record<string, string>; setupHref?: string } = $props();

	const official: ForecastResult = $derived(evaluation.official);
	const context = $derived(official.context);
	const timeline = $derived(official.timeline);
	const paused = $derived(timeline === null || context.reason === 'no-source' || context.reason === 'receipt-due' || context.reason === 'conflict');
	const money = (amount: number) => formatCurrency(amount, settings.currency, settings.locale);
	const date = (iso: string) => formatDate(iso, settings.locale);

	// Display-only rounding of exact integers; the domain owns every other figure.
	const pace = $derived(
		timeline && timeline.projectedEndpoint !== null && timeline.reference > 0 && (official.available ?? -1) >= 0
			? Math.round((timeline.projectedEndpoint / timeline.reference) * 100)
			: null
	);
	const perDay = $derived(official.available !== null && official.available > 0 && context.days > 0 ? Math.floor(official.available / context.days) : null);
	const shortfall = $derived(official.available !== null && official.available < 0 ? -official.available : null);
	const accountList = $derived(official.balances.map((b) => accountNames[b.accountId] ?? b.accountId).join(', '));

	let showDrafts = $state(false);
	let showDeductions = $state(false);
	let showDailySpending = $state(false);
	const scenario = $derived(evaluation.draftScenario);

	let chartWidth = $state(360);
	const chartHeight = 180;
	const margin = { top: 12, right: 44, bottom: 24, left: 8 };
	const innerWidth = $derived(Math.max(chartWidth, 240) - margin.left - margin.right);
	const innerHeight = chartHeight - margin.top - margin.bottom;

	const geometry = $derived.by(() => {
		if (!timeline || paused) return null;
		const start = isoToDays(timeline.intervalStart);
		const end = isoToDays(context.horizon ?? context.asOf);
		const today = isoToDays(context.asOf);
		const values = [0, timeline.reference, ...timeline.dailyCumulative.map((d) => d.cumulative)];
		if (timeline.projectedEndpoint !== null) values.push(timeline.projectedEndpoint);
		const x = scaleLinear().domain([start, Math.max(end, start + 1)]).range([0, innerWidth]);
		const y = scaleLinear().domain([Math.min(...values), Math.max(...values, 1)]).nice().range([innerHeight, 0]);
		const actual =
			line<DailyCumulative>()
				.x((d) => x(isoToDays(d.date)))
				.y((d) => y(d.cumulative))(timeline.dailyCumulative) ?? '';
		const projected =
			timeline.projectedEndpoint === null
				? null
				: { x1: x(today), y1: y(timeline.intervalSpendToDate), x2: x(end), y2: y(timeline.projectedEndpoint) };
		return { x, y, actual, projected, referenceY: y(timeline.reference), start, end };
	});

	let hover = $state<DailyCumulative | null>(null);
	function onPointer(event: PointerEvent) {
		if (!geometry || !timeline) return;
		const svg = event.currentTarget as SVGSVGElement;
		const box = svg.getBoundingClientRect();
		const scale = box.width > 0 ? (Math.max(chartWidth, 240) / box.width) : 1;
		const day = geometry.x.invert((event.clientX - box.left) * scale - margin.left);
		let nearest = timeline.dailyCumulative[0];
		for (const point of timeline.dailyCumulative) {
			if (Math.abs(isoToDays(point.date) - day) < Math.abs(isoToDays(nearest.date) - day)) nearest = point;
		}
		hover = nearest ?? null;
	}

	const deductionLabel = { bill: m.forecast_deduction_bill, schedule: m.forecast_deduction_schedule, transaction: m.forecast_deduction_transaction };
	const pausedMessage = $derived(
		context.reason === 'receipt-due' ? m.forecast_paused_receipt_due() : context.reason === 'conflict' ? m.forecast_paused_conflict() : m.forecast_paused_no_source()
	);
</script>

<section class="surface rounded-lg p-5 md:p-6" aria-labelledby="forecast-title">
	<div class="flex flex-wrap items-baseline justify-between mb-3 gap-x-3 gap-y-1">
		<h2 id="forecast-title" class="plate">{m.forecast_title()}</h2>
		<a href={setupHref} class="plate text-ledger hover:text-phosphor transition-colors hit whitespace-nowrap">{m.forecast_settings_link()}</a>
	</div>

	{#if paused}
		<p class="text-sm text-dim" data-testid="forecast-paused">{pausedMessage}</p>
	{:else if timeline && geometry}
		<div class="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2 mb-2 wrap-anywhere">
			<div class="min-w-0">
				<p class="text-xs text-dim">{m.forecast_available()}</p>
				<p class="figures text-2xl {shortfall !== null ? 'text-debit' : ''}" data-testid="forecast-available">
					{money(official.available ?? 0)}
				</p>
			</div>
			{#if official.predictedRemainder !== null}
				<div class="min-w-0">
					<p class="text-xs text-dim">{m.forecast_remainder()}</p>
					<p class="figures text-lg" data-testid="forecast-remainder">{money(official.predictedRemainder)}</p>
				</div>
			{/if}
		</div>
		<p class="text-sm" data-testid="forecast-countdown">{m.forecast_countdown({ days: context.days, date: date(context.horizon ?? context.asOf) })}</p>
		<p class="mt-1 max-w-prose text-xs text-dim">{m.forecast_available_hint({ date: date(context.horizon ?? context.asOf) })}</p>

		<div class="mt-3 relative" bind:clientWidth={chartWidth}>
			<svg
				viewBox="0 0 {Math.max(chartWidth, 240)} {chartHeight}"
				class="forecast-chart"
				role="img"
				aria-label={m.forecast_chart_label({ date: date(timeline.intervalStart) })}
				onpointermove={onPointer}
				onpointerleave={() => (hover = null)}
			>
				<g transform="translate({margin.left}, {margin.top})">
					<line x1="0" x2={innerWidth} y1={geometry.y(0)} y2={geometry.y(0)} class="baseline" />
					<line x1="0" x2={innerWidth} y1={geometry.referenceY} y2={geometry.referenceY} class="reference" data-mark="reference" />
					<text x={innerWidth + 4} y={geometry.referenceY} class="direct-label">100%</text>
					{#if timeline.dailyCumulative.length > 1}
						<path d={geometry.actual} class="actual" data-mark="actual" />
					{:else if timeline.dailyCumulative.length === 1}
						<circle
							cx={geometry.x(isoToDays(timeline.dailyCumulative[0].date))}
							cy={geometry.y(timeline.dailyCumulative[0].cumulative)}
							r="4"
							class="actual-point"
							data-mark="actual-point"
						/>
					{/if}
					{#if geometry.projected}
						<line {...geometry.projected} class="projected" data-mark="projected" />
						<circle cx={geometry.projected.x1} cy={geometry.projected.y1} r="4" class="actual-point" />
						<circle cx={geometry.projected.x2} cy={geometry.projected.y2} r="4" class="projected-end" />
					{/if}
					{#if hover}
						<line x1={geometry.x(isoToDays(hover.date))} x2={geometry.x(isoToDays(hover.date))} y1="0" y2={innerHeight} class="crosshair" />
						<circle cx={geometry.x(isoToDays(hover.date))} cy={geometry.y(hover.cumulative)} r="4" class="actual-point" />
					{/if}
					<text x="0" y={innerHeight + 16} class="tick-label start">{date(timeline.intervalStart)}</text>
					<text x={innerWidth} y={innerHeight + 16} class="tick-label end">{date(context.horizon ?? context.asOf)}</text>
				</g>
			</svg>
			{#if hover}
				<div class="tooltip surface text-xs" role="status">
					{date(hover.date)} · {money(hover.cumulative)}
				</div>
			{/if}
		</div>

		<div class="mt-1 flex flex-wrap items-baseline justify-between gap-x-4">
			<ul class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-dim">
				<li><span class="key key-actual" aria-hidden="true"></span>{m.forecast_legend_actual()}</li>
				{#if geometry.projected}<li><span class="key key-projected" aria-hidden="true"></span>{m.forecast_legend_projected()}</li>{/if}
				<li><span class="key key-reference" aria-hidden="true"></span>{m.forecast_legend_reference()}</li>
			</ul>
			<button
				type="button"
				class="min-h-8 pointer-coarse:min-h-11 text-sm text-ledger hover:text-phosphor"
				aria-expanded={showDailySpending}
				aria-controls={showDailySpending ? 'forecast-daily-spending' : undefined}
				onclick={() => (showDailySpending = !showDailySpending)}
			>
				<span aria-hidden="true" class="inline-block text-[0.7em] {showDailySpending ? 'rotate-90' : ''}">▶</span>
				{m.forecast_table_toggle()}
			</button>
		</div>
		{#snippet dailyTable(tableClass: string)}
			<table class={tableClass}>
				<caption class="sr-only">{m.forecast_chart_label({ date: date(timeline.intervalStart) })}</caption>
				<thead class="sticky top-0 bg-tape">
					<tr class="border-b border-line text-dim">
						<th scope="col" class="px-2 py-2 text-left font-medium">{m.forecast_table_date()}</th>
						<th scope="col" class="px-2 py-2 text-right font-medium">{m.forecast_table_cumulative()}</th>
					</tr>
				</thead>
				<tbody class="divide-y divide-line/40">
					{#each timeline.dailyCumulative as point (point.date)}
						<tr class="figures">
							<th scope="row" class="px-2 py-1.5 text-left font-normal">{date(point.date)}</th>
							<td class="px-2 py-1.5 text-right wrap-anywhere">{money(point.cumulative)}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		{/snippet}
		{#if showDailySpending}
			<!-- svelte-ignore a11y_no_noninteractive_tabindex (The scrollable table needs a keyboard focus stop.) -->
			<div id="forecast-daily-spending" class="mt-2 max-h-64 overflow-auto rounded-md border border-line focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-phosphor" role="region" aria-label={m.forecast_table_toggle()} tabindex="0">
				{@render dailyTable('w-full text-sm')}
			</div>
		{:else}
			<!-- Closed: the chart's values stay available to screen readers. -->
			{@render dailyTable('sr-only')}
		{/if}

		<div class="mt-3 space-y-1 text-sm">
			{#if pace !== null}
				<p data-testid="forecast-pace">{m.forecast_pace({ percent: `${pace}%` })}</p>
			{/if}
			{#if perDay !== null}
				<p class="text-dim">{m.forecast_per_day({ amount: money(perDay) })}</p>
			{/if}
			{#if shortfall !== null}
				<p class="text-debit" data-testid="forecast-shortfall">{m.forecast_shortfall({ amount: money(shortfall) })}</p>
			{/if}
			{#if context.reason === 'history-incomplete'}
				<p class="text-dim" data-testid="forecast-history-incomplete">{m.forecast_history_incomplete()}</p>
			{:else}
				<p class="text-xs text-dim" data-testid="forecast-samples">{m.forecast_samples({ weeks: official.sampleWeeks })}</p>
			{/if}
			{#if timeline.provisional}
				<p class="text-xs text-dim">{m.forecast_provisional()}</p>
			{/if}
			{#each official.notices as notice (notice)}
				<p class="text-xs text-dim" data-testid="forecast-notice-{notice}">
					{notice === 'zero-median-with-spending' ? m.forecast_notice_zero_median() : notice}
				</p>
			{/each}
		</div>

		<div class="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-dim wrap-anywhere">
			<span>{m.forecast_reserves({ amount: money(official.protectedReserves) })}</span>
			<span>{m.forecast_buffer({ amount: money(official.buffer) })}</span>
			<span>{m.forecast_accounts({ names: accountList })}</span>
			<span>{m.forecast_as_of({ date: date(context.asOf) })}</span>
		</div>

		<button
			type="button"
			class="mt-2 min-h-8 pointer-coarse:min-h-11 text-sm text-ledger enabled:hover:text-phosphor disabled:opacity-40 disabled:cursor-default"
			aria-expanded={official.obligations.length > 0 ? showDeductions : undefined}
			aria-controls={showDeductions && official.obligations.length > 0 ? 'forecast-deductions' : undefined}
			disabled={official.obligations.length === 0}
			onclick={() => (showDeductions = !showDeductions)}
		>
			{m.forecast_deductions()} ({official.obligations.length})
		</button>
		{#if showDeductions && official.obligations.length > 0}
			<ul id="forecast-deductions" class="mt-2 space-y-1 text-sm">
				{#each official.obligations as deduction (deduction.id)}
					<li class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 wrap-anywhere" data-testid="forecast-deduction">
						<span>{deductionLabel[deduction.kind]()} · {date(deduction.date)}</span>
						<span class="figures">{money(deduction.amount)}</span>
					</li>
				{/each}
			</ul>
		{/if}
	{/if}

	{#if !paused && scenario}
		<div class="mt-4 border-t border-line pt-3">
			<Switch bind:checked={showDrafts} label={m.forecast_drafts_toggle()} />
			{#if showDrafts}
				<p class="text-sm mt-1" data-testid="forecast-draft-available">{m.forecast_draft_available({ amount: money(scenario.available ?? 0) })}</p>
				{#if scenario.predictedRemainder !== null}
					<p class="text-sm">{m.forecast_draft_remainder({ amount: money(scenario.predictedRemainder) })}</p>
				{/if}
			{/if}
		</div>
	{/if}
	{#if evaluation.unquantifiedDraftIds.length > 0}
		<p class="mt-2 text-xs text-dim" data-testid="forecast-unquantified">
			{m.forecast_unquantified({ count: evaluation.unquantifiedDraftIds.length })}
		</p>
	{/if}
</section>

<style>
	.forecast-chart {
		display: block;
		width: 100%;
		height: auto;
		touch-action: pan-y;
	}
	.baseline {
		stroke: var(--line);
		stroke-width: 1;
	}
	.reference {
		stroke: var(--dim);
		stroke-width: 1;
		stroke-dasharray: 2 4;
	}
	.actual {
		fill: none;
		stroke: var(--phosphor);
		stroke-width: 2;
		stroke-linejoin: round;
		stroke-linecap: round;
	}
	.actual-point {
		fill: var(--phosphor);
		stroke: var(--surface, transparent);
		stroke-width: 2;
	}
	.projected {
		stroke: var(--phosphor);
		stroke-width: 2;
		stroke-dasharray: 6 4;
		opacity: 0.7;
	}
	.projected-end {
		fill: none;
		stroke: var(--phosphor);
		stroke-width: 2;
	}
	.crosshair {
		stroke: var(--line);
		stroke-width: 1;
	}
	.direct-label,
	.tick-label {
		fill: var(--dim);
		font-family: 'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
		font-size: 11px;
		dominant-baseline: middle;
	}
	.tick-label.end {
		text-anchor: end;
	}
	.tooltip {
		position: absolute;
		top: 0;
		right: 0;
		padding: 2px 6px;
		border-radius: 4px;
		pointer-events: none;
	}
	.key {
		display: inline-block;
		width: 14px;
		margin-right: 6px;
		vertical-align: middle;
		border-top: 2px solid var(--phosphor);
	}
	.key-projected {
		border-top-style: dashed;
		opacity: 0.7;
	}
	.key-reference {
		border-top: 1px dotted var(--dim);
	}
</style>
