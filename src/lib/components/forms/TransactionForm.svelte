<script lang="ts">
	import Button from '$lib/components/primitives/Button.svelte';
	import Input from '$lib/components/primitives/Input.svelte';
	import AmountInput from './AmountInput.svelte';
	import Select from '$lib/components/primitives/Select.svelte';
	import DatePicker from '$lib/components/primitives/DatePicker.svelte';
	import Autocomplete from '$lib/components/primitives/Autocomplete.svelte';
	import { transactions } from '$lib/stores/transactions.svelte';
	import { accounts } from '$lib/stores/accounts.svelte';
	import { categories } from '$lib/stores/categories.svelte';
	import { settings } from '$lib/stores/settings.svelte';
	import { session } from '$lib/stores/session.svelte';
	import { toast } from '$lib/stores/toast.svelte';
	import { rules } from '$lib/stores/rules.svelte';
	import { formatCurrency } from '$lib/utils/currency';
	import { amountToLocaleInput } from '$lib/utils/number_parse';
	import { todayIso } from '$lib/utils/date';
	import { onMount, onDestroy } from 'svelte';
	import type { Transaction, TransactionKind } from '$lib/db/repos/transactions';
	import * as m from '$lib/paraglide/messages';
	import { label } from '$lib/utils/i18n.svelte';
	import { mapError } from '$lib/utils/errors';
	import { profileDraft, isDraftsFrozen, type createEditorDraft } from '$lib/profiles/drafts.svelte';
	import { ulid } from '$lib/utils/id';
	import { getBoundProfileSession } from '$lib/profiles/current';
	import { getDb } from '$lib/db';
	import { createDraftEditor, canonicalPayload, type DraftEditor } from '$lib/drafts/editor.svelte';
	import { parseDraftAmount } from '$lib/drafts/amount';
	import { importLegacyDraft } from '$lib/drafts/legacy';
	import type { DraftBaseline, DraftPayloadV1 } from '$lib/drafts/types';
	import type { DraftForecastLinks } from '$lib/native/contracts.generated';
	import type { ForecastState } from '$lib/forecast/types';

	let { mode = 'full', existing = null, draftId = undefined, onclose = () => {}, onsave = () => {} }: {
		mode?: 'full' | 'quick';
		existing?: Transaction | null;
		draftId?: string | null;
		onclose?: () => void;
		onsave?: () => void;
	} = $props();

	const isEdit = $derived(existing !== null);

	// All template labels, recomputed whenever the locale changes. This form
	// lives outside {#key settings.locale} in +layout.svelte so a live
	// language switch doesn't destroy the draft — paraglide's setLanguageTag
	// mutates module state Svelte can't track, so the labels need this one
	// tracked dependency to refresh in place.
	const L = $derived.by(() => {
		void settings.locale;
		return {
			amount: m.common_amount(),
			amountPlaceholder: m.forms_amount_placeholder(),
			kindGroup: m.forms_kind_group(),
			moreKinds: m.forms_more_kinds(),
			fromAccount: m.forms_from_account(),
			toAccount: m.forms_to_account(),
			account: m.forms_account(),
			tag: m.forms_tag(),
			tagSearch: m.forms_search_tags_placeholder(),
			tagAuto: m.forms_tag_auto(),
			payee: m.forms_payee(),
			whoPaid: m.forms_who_paid(),
			date: m.common_date(),
			description: m.common_description(),
			optional: m.common_optional(),
			forecastLink: m.forms_forecast_link(),
			forecastAllocated: m.forms_forecast_allocated(),
			forecastExceptional: m.forms_forecast_exceptional(),
			cancel: m.common_cancel(),
			saving: m.forms_saving(),
			saveChanges: m.forms_save_changes(),
			save: m.common_save(),
			draftSaving: m.forms_draft_saving(),
			draftSaved: m.forms_draft_saved(),
			draftError: m.forms_draft_error(),
			draftConflict: m.forms_draft_conflict(),
			draftTerminal: m.forms_draft_terminal(),
			discardDraft: m.drafts_handoff_discard(),
			reinterpretTitle: m.drafts_reinterpret_title(),
			reinterpretDesc: m.drafts_reinterpret_desc({
				captured: `${draftCaptured.parsingLocale.toUpperCase()} · ${draftCaptured.currency.toUpperCase()}`,
				current: `${settings.locale.toUpperCase()} · ${settings.currency.toUpperCase()}`
			}),
			keepOriginal: m.drafts_keep_original(),
			reinterpretNow: m.drafts_reinterpret_now(),
			originalChanged: m.drafts_original_changed(),
			originalDeleted: m.drafts_original_deleted(),
			rebase: m.drafts_rebase(),
			copyNew: m.drafts_copy_new(),
			copyAsNew: m.drafts_copy_as_new(),
			invalidAmount: m.validation_invalid_amount(),
			draftsView: m.forms_drafts_view()
		};
	});

	const kinds = $derived.by(() => {
		void settings.locale;
		return [
			{ value: 'expense', label: m.forms_expense() },
			{ value: 'income', label: m.forms_income() },
			{ value: 'transfer', label: m.forms_transfer() },
			{ value: 'refund', label: m.forms_refund() },
			{ value: 'adjustment', label: m.forms_adjustment() }
		];
	});

	const openingFormat = { parsingLocale: settings.locale, currency: settings.currency };
	const openingAmount = existing ? amountToLocaleInput(existing.amount, openingFormat.currency, openingFormat.parsingLocale) : '';
	let kind = $state<TransactionKind>(existing?.kind ?? 'expense');
	let amount = $state(openingAmount);
	let tagId = $state(existing?.tag_id ?? '');
	let accountId = $state(existing?.account_id ?? '');
	let payee = $state(existing?.payee ?? '');
	let date = $state(existing?.date ?? todayIso());
	let description = $state(existing?.description ?? '');
	let transferAccountId = $state(existing?.transfer_account_id ?? '');
	let refundOfId = $state(existing?.refund_of_id ?? '');
	// `bill:<id>` or `reserve:<id>`; only new captures may carry forecast links.
	let forecastLink = $state('');
	let allocatedAmount = $state('');
	let exceptionalLink = $state(false);
	let forecastState = $state<ForecastState | null>(null);
	function forecastLinks(): DraftForecastLinks | null {
		// Links are kept without forecast state, so a resumed draft never loses them while it loads or fails to.
		if (!linksAllowed) return null;
		const exceptional = exceptionalLink && kind === 'expense';
		if (forecastLink === '' && !exceptional) return null;
		const reserveId = forecastLink.startsWith('reserve:') ? forecastLink.slice(8) : null;
		return {
			obligationId: forecastLink.startsWith('bill:') ? forecastLink.slice(5) : null,
			reserveId,
			allocatedAmount: reserveId ? (allocatedAmount || amount) : '',
			treatment: exceptional ? 'exceptional' : 'ordinary'
		};
	}
	let saving = $state(false);
	let error = $state('');
	let amountError = $state('');
	let accountError = $state('');
	let transferError = $state('');
	let showAdvancedKinds = $state(existing ? !['expense', 'income'].includes(existing.kind) : false);

	// The durable editor behind this capture surface. Plain-object reads below
	// (editor.state, editor.payload) track the editor's internal $state fields,
	// so state chips and conflict checks stay live without re-mounting.
	let editor = $state<DraftEditor | null>(null);
	// The edit context travels with the payload: a resumed edit draft keeps
	// its stored baseline, a fresh capture starts new.
	let baseContext = $state<{ mode: 'new' | 'edit'; transactionId: string | null; baseTransaction: DraftBaseline | null }>({ mode: 'new', transactionId: null, baseTransaction: null });
	const linksAllowed = $derived(baseContext.mode === 'new' && mode === 'full' && (kind === 'expense' || kind === 'transfer'));
	const linkable = $derived(linksAllowed && forecastState !== null);
	const forecastLinkOptions = $derived.by(() => {
		void settings.locale;
		if (!forecastState) return [];
		return [
			{ value: '', label: m.forms_forecast_link_none() },
			...forecastState.obligations.filter((o) => o.status === 'open').map((o) => ({ value: `bill:${o.id}`, label: m.forms_forecast_link_bill({ name: o.name }) })),
			...forecastState.reserves.map((r) => ({ value: `reserve:${r.id}`, label: m.forms_forecast_link_reserve({ name: r.name }) }))
		];
	});
	// Locale/currency captured with the amount text; a mid-edit switch never
	// moves this silently.
	let draftCaptured = $state<{ parsingLocale: string; currency: string }>({ ...openingFormat });
	let reinterpret = $state(false);
	let editConflict = $state<'changed' | 'deleted' | null>(null);
	let freshBaseline = $state<DraftBaseline | null>(null);
	let draftCount = $state<number | null>(null);

	// Field-level validation errors clear themselves once the offending field
	// changes from the value that failed. Snapshots record what each field
	// held when the error was raised; `error` above stays reserved for
	// failures returned by the persistence layer.
	let amountAtError = '';
	let accountAtError = '';
	let transferAtError = '';

	function flagField(field: 'amount' | 'account' | 'transfer', message: string) {
		if (field === 'amount') { amountError = message; amountAtError = amount; }
		if (field === 'account') { accountError = message; accountAtError = accountId; }
		if (field === 'transfer') { transferError = message; transferAtError = transferAccountId; }
	}

	$effect(() => {
		if (amountError && amount !== amountAtError) amountError = '';
		if (accountError && accountId !== accountAtError) accountError = '';
		if (transferError && transferAccountId !== transferAtError) transferError = '';
	});

	let suggestedTag = $derived(rules.matchTag(payee));

	// A suggestion fills the tag once per payee: any tag already held for a payee
	// (suggested, picked, loaded) counts as that moment, so clearing it sticks.
	let appliedSuggestionFor = $state<string | null>(existing ? (existing.payee ?? '') : null);

	$effect(() => {
		if (tagId) {
			appliedSuggestionFor = payee;
		} else if (suggestedTag && payee !== appliedSuggestionFor) {
			tagId = suggestedTag;
		}
	});

	const registrationId = ulid();
	let editorDraft: ReturnType<typeof createEditorDraft> | null = null;
	const draftSnapshot = () => JSON.stringify({ kind, amount, tagId, accountId: amount || payee || description || isEdit ? accountId : '', payee, description, transferAccountId, date });
	function discardDraft() {
		void editor?.discard();
		onclose();
	}


	/** Current form fields as a durable draft payload; the amount stays raw text. */
	function buildPayload(): DraftPayloadV1 {
		const prev = editor?.payload ?? null;
		// The interpretation is captured whenever new amount text is typed; an
		// unchanged amount keeps its original capture forever.
		const cap = lastCapturedAmount === null || amount !== lastCapturedAmount ? { parsingLocale: settings.locale, currency: settings.currency } : draftCaptured;
		// The stored payload and the submitted transaction must agree exactly:
		// fields that do not apply to this kind are cleared on both sides.
		const transfer = kind === 'transfer';
		const links = forecastLinks();
		return {
			...(links ? { version: 2, forecastLinks: links } : { version: 1 }), surface: 'full', mode: baseContext.mode, transactionId: baseContext.transactionId, baseTransaction: baseContext.baseTransaction,
			kind, amount, date, accountId,
			transferAccountId: transfer ? transferAccountId : '',
			refundOfId: transfer ? '' : refundOfId,
			tagId: transfer ? '' : tagId,
			payee, description, quickText: '',
			parsingLocale: cap.parsingLocale, currency: cap.currency
		};
	}
	let lastCapturedAmount: string | null = null;

	// Fields are the single editing truth: every change rebuilds the payload
	// for the editor (autosave never normalizes input). The shape compare is
	// required because update() rewrites the editor's $state current payload:
	// writing on every rerun would feed an infinite reactive loop.
	$effect(() => {
		const current = editor;
		if (!current) return;
		const payload = buildPayload();
		if (canonicalPayload(payload) !== canonicalPayload(current.payload)) current.update(payload);
		if (payload.amount !== lastCapturedAmount) {
			// New amount text re-captures the interpretation; an edit of any other
			// field must keep the previously captured one (draftCaptured above).
			draftCaptured = { parsingLocale: payload.parsingLocale, currency: payload.currency };
		}
		lastCapturedAmount = payload.amount;
	});

	/** The stored interpretation the amount was captured under. */
	function capturedFormat(): { parsingLocale: string; currency: string } {
		const payload = editor?.payload;
		return { parsingLocale: payload?.parsingLocale ?? draftCaptured.parsingLocale, currency: payload?.currency ?? draftCaptured.currency };
	}

	const capturedAmountInvalid = $derived.by(() => {
		const payload = editor?.payload;
		if (!payload || payload.amount === '') return false;
		return parseDraftAmount(payload.amount, payload.parsingLocale, payload.currency) === null;
	});

	async function refreshDraftCount(): Promise<void> {
		try {
			draftCount = (await getDb().drafts.list()).length;
		} catch {
			draftCount = null;
		}
	}

	/** Divergence between the stored edit baseline and the live transaction. */
	async function checkEditConflict(current: DraftEditor): Promise<void> {
		if (current !== editor || baseContext.mode !== 'edit') return;
		const transactionId = baseContext.transactionId ?? current.payload.transactionId;
		if (!transactionId) return;
		try {
			const live = await getDb().drafts.baseline(transactionId);
			if (current !== editor) return;
			freshBaseline = live;
			const stored = baseContext.baseTransaction ?? current.payload.baseTransaction;
			editConflict = stored && live.revision !== stored.revision ? 'changed' : null;
		} catch {
			if (current !== editor) return;
			freshBaseline = null;
			editConflict = 'deleted';
		}
	}

	async function resolveConflict(choice: 'rebase' | 'copy-new' | 'copy-as-new'): Promise<void> {
		const current = editor;
		if (!current) return;
		const carry = current.payload;
		if (choice === 'rebase' && freshBaseline) {
			const rebased = { ...carry, baseTransaction: freshBaseline };
			baseContext = { ...baseContext, baseTransaction: freshBaseline };
			current.update(rebased);
			editConflict = null;
			return;
		}
		const copy: DraftPayloadV1 | null = choice === 'copy-as-new'
			? { ...carry, mode: 'new', transactionId: null, baseTransaction: null }
			: freshBaseline ? { ...carry, baseTransaction: freshBaseline } : null;
		if (!copy) return;
		await current.dispose(); // preserves the conflicted draft row; the copy binds a new editor
		const next = createDraftEditor(getDb(), getBoundProfileSession() ?? { profileId: 'unbound', generation: '' }, copy, undefined, { initialContent: true });
		if (choice === 'copy-as-new') {
			baseContext = { mode: 'new', transactionId: null, baseTransaction: null };
			lastCapturedAmount = copy.amount;
		}
		if (choice === 'copy-new') baseContext = { ...baseContext, baseTransaction: freshBaseline };
		draftCaptured = { parsingLocale: copy.parsingLocale, currency: copy.currency };
		editor = next;
		// A carried copy is real content: the new editor materializes its row
		// on this flush (nothing user-typed will trigger a save).
		await next.flush().catch(() => {});
		editConflict = null;
		await refreshDraftCount();
	}

	async function discardDraftExplicit(): Promise<void> {
		const current = editor;
		if (current) await current.discard();
		editConflict = null;
		onclose();
	}

	onMount(async () => {
		await accounts.load();
		await categories.load();

		let db;
		try {
			db = getDb();
		} catch (e) {
			error = mapError(e);
			return;
		}
		const draftSession = getBoundProfileSession() ?? { profileId: 'unbound', generation: '' };
		if (!existing) {
			// Forecast links are optional; a capture never waits on forecast state.
			db.forecast.read().then((state) => (forecastState = state), () => (forecastState = null));
		}

		let resumed: { id?: string; payload: DraftPayloadV1 } | null = null;
		if (!existing && !draftId) {
			// One-time migration of the profile-bound sessionStorage draft.
			try {
				const imported = await importLegacyDraft(db, draftSession.profileId, sessionStorage, { parsingLocale: settings.locale, currency: settings.currency });
				if (imported) resumed = imported;
			} catch {
				// Keep a fresh surface; the legacy key stays recoverable.
			}
		} else if (draftId) {
			try {
				const record = await db.drafts.get(draftId);
				if (record && record.decoding === 'supported') resumed = { id: record.id, payload: record.payload };
				else error = mapError(new Error('unsupported draft'));
			} catch (e) {
				error = mapError(e);
			}
		}

		if (existing) {
			try {
				baseContext = { mode: 'edit', transactionId: existing.id, baseTransaction: await db.drafts.baseline(existing.id) };
			} catch (e) {
				error = mapError(e);
			}
		}

		if (resumed) {
			const payload = resumed.payload;
			applyDraftPayload(payload);
		} else if (!existing) {
			// Field defaults for a fresh capture; a blank surface never persists.
			accountId = accountId || (session.lastUsedAccountId ?? accounts.items[0]?.id ?? '');
			date = date || session.lastEnteredDate || todayIso();
		}

		if (resumed) {
			const payload = resumed.payload;
			draftCaptured = { parsingLocale: payload.parsingLocale, currency: payload.currency };
			editor = createDraftEditor(db, draftSession, payload, resumed.id, { initialContent: true });
			lastCapturedAmount = payload.amount;
		} else if (existing) {
			const initial: DraftPayloadV1 = buildEditPayload(existing, baseContext.baseTransaction);
			editor = createDraftEditor(db, draftSession, initial, undefined, { initialContent: false });
			draftCaptured = { parsingLocale: initial.parsingLocale, currency: initial.currency };
			lastCapturedAmount = initial.amount;
		} else {
			const initial = buildPayload();
			// Typing can race this editor's construction (the user starts before
			// the async mount settles); content present now must still persist.
			const bootContent = initial.amount !== '' || initial.quickText !== '';
			editor = createDraftEditor(db, draftSession, initial, undefined, bootContent ? { initialContent: true } : undefined);
			draftCaptured = { parsingLocale: initial.parsingLocale, currency: initial.currency };
			lastCapturedAmount = initial.amount;
			if (bootContent) void editor.flush().catch(() => {});
		}

		if (baseContext.mode === 'edit' || (resumed?.payload.mode === 'edit')) void checkEditConflict(editor!);
		await refreshDraftCount();
	});

	function applyDraftPayload(payload: DraftPayloadV1): void {
		kind = payload.kind as TransactionKind;
		amount = payload.amount;
		tagId = payload.tagId;
		payee = payload.payee;
		appliedSuggestionFor = payload.payee;
		description = payload.description;
		transferAccountId = payload.transferAccountId;
		refundOfId = payload.refundOfId;
		date = payload.date || session.lastEnteredDate || todayIso();
		accountId = payload.accountId || (session.lastUsedAccountId ?? accounts.items[0]?.id ?? '');
		baseContext = { mode: payload.mode, transactionId: payload.transactionId, baseTransaction: payload.baseTransaction };
		showAdvancedKinds = !['expense', 'income'].includes(payload.kind);
		const links = payload.forecastLinks;
		forecastLink = links?.obligationId ? `bill:${links.obligationId}` : links?.reserveId ? `reserve:${links.reserveId}` : '';
		allocatedAmount = links?.reserveId ? links.allocatedAmount : '';
		exceptionalLink = links?.treatment === 'exceptional';
	}

	function buildEditPayload(tx: Transaction, baseline: DraftBaseline | null): DraftPayloadV1 {
		return {
			version: 1, surface: 'full', mode: 'edit', transactionId: tx.id, baseTransaction: baseline,
			kind: tx.kind, amount: openingAmount, date: tx.date, accountId: tx.account_id,
			transferAccountId: tx.transfer_account_id ?? '', refundOfId: tx.refund_of_id ?? '',
			tagId: tx.tag_id ?? '', payee: tx.payee ?? '', description: tx.description ?? '',
			quickText: '', ...openingFormat
		};
	}

	onDestroy(() => {
		const current = editor;
		if (current) void current.dispose(); // flushes the exact input; the draft row survives
	});

	const primaryKinds = $derived(kinds.filter((k) => k.value === 'expense' || k.value === 'income'));
	const advancedKinds = $derived(kinds.filter((k) => k.value !== 'expense' && k.value !== 'income'));

	let accountOptions = $derived(accounts.items.map((a) => ({ value: a.id, label: a.name })));
	let tagOptions = $derived(categories.tags.map((t) => ({ value: t.id, label: t.name })));
	let payeeOptions = $derived(
		[...new Set(transactions.items.filter((t) => t.payee).map((t) => t.payee!))]
			.slice(0, 20)
			.map((p) => ({ value: p, label: p }))
	);

	const editDraft = $derived(baseContext.mode === 'edit');

	async function performSubmit(interpretation: { parsingLocale: string; currency: string }): Promise<void> {
		const current = editor;
		if (!current || saving) return;
		saving = true;
		try {
			const parsedAmount = parseDraftAmount(amount, interpretation.parsingLocale, interpretation.currency);
			if (parsedAmount === null) { flagField('amount', L.invalidAmount); return; }
			if (!accountId) { flagField('account', m.forms_select_account()); return; }
			if (kind === 'transfer' && !transferAccountId) { flagField('transfer', m.forms_select_destination()); return; }
			if (kind === 'transfer' && transferAccountId === accountId) { flagField('transfer', m.validation_source_dest_differ()); return; }

			// The structured fields are authoritative; the raw text stays untouched.
			await current.submit({
				kind,
				date,
				amount: parsedAmount,
				account_id: accountId,
				refund_of_id: kind === 'transfer' ? null : (current.payload.refundOfId || null),
				transfer_account_id: kind === 'transfer' ? transferAccountId : null,
				tag_id: kind !== 'transfer' ? (tagId || null) : null,
				payee: payee || null,
				description: description || null
			});
			// Submit bypasses the store's create/update helpers, so refresh the
			// shared list here (payee suggestions, dashboard, ledger rows).
			await transactions.load();
			reinterpret = false;
			if (isEdit) {
				toast.show(m.forms_transaction_updated());
			} else {
				// Learn rule from this transaction (fire-and-forget)
				if (payee && tagId && kind !== 'transfer') {
					rules.learnRule(payee, tagId).catch(() => {
						// Learning failure is non-fatal; logged in learnRule
					});
				}
				session.lastUsedAccountId = accountId;
				session.lastEnteredDate = date;
				const kindLabel = kinds.find((o) => o.value === kind)?.label ?? kind;
				toast.show(m.forms_saved({ kind: kindLabel, amount: formatCurrency(parsedAmount, settings.currency, settings.locale) }));
				await resetFresh();
			}
			editorDraft?.saved();
			onsave();
			if (mode === 'full') onclose();
		} catch (e) {
			const code = (e as { code?: unknown } | undefined)?.code;
			if (code === 'draft_ownership_conflict' || code === 'draft_terminal') {
				error = mapError(e);
			} else if (code === 'draft_revision_conflict' && editDraft) {
				// The original changed or disappeared while editing: pick explicitly.
				await checkEditConflict(current);
			} else {
				error = mapError(e);
			}
		} finally {
			saving = false;
		}
	}

	async function resetFresh(): Promise<void> {
		const current = editor;
		// Only the ledger write retires the draft; the terminal record stays.
		editor = null;
		amount = '';
		tagId = '';
		payee = '';
		appliedSuggestionFor = null;
		description = '';
		transferAccountId = '';
		accountId = session.lastUsedAccountId ?? accounts.items[0]?.id ?? '';
		date = session.lastEnteredDate ?? todayIso();
		baseContext = { mode: 'new', transactionId: null, baseTransaction: null };
		if (current) await current.dispose();
		reinterpret = false;
		editConflict = null;
		const next = createDraftEditor(getDb(), getBoundProfileSession() ?? { profileId: 'unbound', generation: '' }, buildPayload());
		draftCaptured = { parsingLocale: settings.locale, currency: settings.currency };
		lastCapturedAmount = '';
		editor = next;
		await refreshDraftCount();
	}

	async function save(): Promise<void> {
		if (saving || isDraftsFrozen()) return;
		const current = editor;
		if (!current) return;
		error = '';
		amountError = '';
		accountError = '';
		transferError = '';
		const captured = capturedFormat();
		if (amount !== '' && (captured.parsingLocale !== settings.locale || captured.currency !== settings.currency)) {
			// Never reinterpret a stored number on its own: ask first.
			reinterpret = true;
			return;
		}
		await performSubmit(captured);
	}

	async function saveReinterpreted(): Promise<void> {
		draftCaptured = { parsingLocale: settings.locale, currency: settings.currency };
		lastCapturedAmount = amount;
		reinterpret = false;
		// Rebuild the payload NOW: submit flushes it before the reactive effect
		// runs, and the old interpretation would fail native validation.
		editor?.update(buildPayload());
		await performSubmit({ parsingLocale: settings.locale, currency: settings.currency });
	}

</script>

<!-- A real form: Enter submits from any field, so the n-shortcut flow
     completes hands-on-keyboard. save() keeps its own guards. -->
<form class="space-y-4" use:profileDraft={{ id: registrationId, snapshot: draftSnapshot, discard: discardDraft, onReady: (draft) => editorDraft = draft }} onsubmit={(e) => { e.preventDefault(); save(); }}>
	{#if error}
		<p class="text-sm text-debit">{error}</p>
	{/if}

	<!-- Reinterpretation gate: the captured formatting differs from the current one -->
	{#if reinterpret}
		<div class="surface rounded-lg border border-line p-4 space-y-3" role="alertdialog" aria-label={L.reinterpretTitle}>
			<p class="text-sm font-medium text-ledger">{L.reinterpretTitle}</p>
			<p class="text-sm text-dim">{L.reinterpretDesc}</p>
			<div class="flex flex-wrap gap-2">
				{#if draftCaptured.currency === settings.currency}
					<button type="button" onclick={() => void performSubmit(capturedFormat())}
						class="inline-flex items-center min-h-9 pointer-coarse:min-h-11 px-3 text-sm rounded-md border border-line text-dim hover:text-ledger transition-colors"
					>{L.keepOriginal}</button>
				{/if}
				<button type="button" onclick={() => void saveReinterpreted()}
					class="inline-flex items-center min-h-9 pointer-coarse:min-h-11 px-3 text-sm rounded-md border border-phosphor bg-phosphor/10 text-phosphor-bright font-medium transition-colors"
				>{L.reinterpretNow}</button>
			</div>
		</div>
	{/if}

	<!-- Edit-baseline conflict: the original moved while this draft was parked -->
	{#if editConflict === 'changed'}
		<div class="surface rounded-lg border border-line p-4 space-y-3" role="alertdialog" aria-label={L.originalChanged}>
			<p class="text-sm font-medium text-ledger">{L.originalChanged}</p>
			<div class="flex flex-wrap gap-2">
				<button type="button" onclick={() => void resolveConflict('rebase')}
					class="inline-flex items-center min-h-9 pointer-coarse:min-h-11 px-3 text-sm rounded-md border border-phosphor bg-phosphor/10 text-phosphor-bright font-medium transition-colors"
					disabled={!freshBaseline || saving}
				>{L.rebase}</button>
				<button type="button" onclick={() => void resolveConflict('copy-new')}
					class="inline-flex items-center min-h-9 pointer-coarse:min-h-11 px-3 text-sm rounded-md border border-line text-dim hover:text-ledger transition-colors"
					disabled={!freshBaseline || saving}
				>{L.copyNew}</button>
				<button type="button" onclick={() => void discardDraftExplicit()}
					class="inline-flex items-center min-h-9 pointer-coarse:min-h-11 px-3 text-sm rounded-md border border-line text-dim hover:text-ledger transition-colors"
				>{L.discardDraft}</button>
			</div>
		</div>
	{:else if editor?.state === 'conflict' && !editConflict}
		<div class="surface rounded-lg border border-line p-4 space-y-3" role="alertdialog" aria-label={editor.conflictCode === 'draft_terminal' ? L.draftTerminal : L.draftConflict}>
			<p class="text-sm font-medium text-ledger">{editor.conflictCode === 'draft_terminal' ? L.draftTerminal : L.draftConflict}</p>
			<div class="flex flex-wrap gap-2">
				<button type="button" onclick={() => void resolveConflict('copy-as-new')}
					class="inline-flex items-center min-h-9 pointer-coarse:min-h-11 px-3 text-sm rounded-md border border-phosphor bg-phosphor/10 text-phosphor-bright font-medium transition-colors"
					disabled={saving}
				>{L.copyNew}</button>
				<button type="button" onclick={() => void discardDraftExplicit()}
					class="inline-flex items-center min-h-9 pointer-coarse:min-h-11 px-3 text-sm rounded-md border border-line text-dim hover:text-ledger transition-colors"
				>{L.discardDraft}</button>
			</div>
		</div>
	{:else if editConflict === 'deleted'}
		<div class="surface rounded-lg border border-line p-4 space-y-3" role="alertdialog" aria-label={L.originalDeleted}>
			<p class="text-sm font-medium text-ledger">{L.originalDeleted}</p>
			<div class="flex flex-wrap gap-2">
				<button type="button" onclick={() => void resolveConflict('copy-as-new')}
					class="inline-flex items-center min-h-9 pointer-coarse:min-h-11 px-3 text-sm rounded-md border border-phosphor bg-phosphor/10 text-phosphor-bright font-medium transition-colors"
					disabled={saving}
				>{L.copyAsNew}</button>
				<button type="button" onclick={() => void discardDraftExplicit()}
					class="inline-flex items-center min-h-9 pointer-coarse:min-h-11 px-3 text-sm rounded-md border border-line text-dim hover:text-ledger transition-colors"
				>{L.discardDraft}</button>
			</div>
		</div>
	{/if}

		<!-- AMOUNT: primary input, autofocus -->
	<AmountInput
		label={L.amount}
		bind:value={amount}
		locale={amount ? draftCaptured.parsingLocale : settings.locale}
		entryLocale={settings.locale}
		placeholder={L.amountPlaceholder}
		error={amountError}
		autofocus
	/>
	{#if capturedAmountInvalid && !amountError}
		<p class="text-xs text-debit -mt-2" aria-live="polite">{L.invalidAmount}</p>
	{/if}

	<!-- KIND: secondary toggle with progressive disclosure -->
	<div class="space-y-2" role="group" aria-label={L.kindGroup}>
		<div class="flex flex-wrap gap-2">
			{#each primaryKinds as k}
				<button type="button" onclick={() => kind = k.value as TransactionKind}
					aria-pressed={kind === k.value}
					class="inline-flex items-center min-h-9 pointer-coarse:min-h-11 px-3 text-sm rounded-md border transition-colors {kind === k.value ? 'border-phosphor bg-phosphor/10 text-phosphor-bright font-medium' : 'border-line text-dim hover:text-ledger'}"
				>{k.label}</button>
			{/each}
			{#if advancedKinds.some((k) => !showAdvancedKinds || kind !== k.value)}
				<button type="button" onclick={() => showAdvancedKinds = !showAdvancedKinds}
					aria-expanded={showAdvancedKinds}
					class="inline-flex items-center min-h-9 pointer-coarse:min-h-11 px-3 text-xs text-dim hover:text-ledger transition-colors"
				>{L.moreKinds}</button>
			{/if}
		</div>
		{#if showAdvancedKinds}
			<div class="flex flex-wrap gap-2 pt-1 border-t border-line/50">
				{#each advancedKinds as k}
					<button type="button" onclick={() => kind = k.value as TransactionKind}
						aria-pressed={kind === k.value}
						class="inline-flex items-center min-h-9 pointer-coarse:min-h-11 px-3 text-sm rounded-md border transition-colors {kind === k.value ? 'border-phosphor bg-phosphor/10 text-phosphor-bright font-medium' : 'border-line text-dim hover:text-ledger'}"
					>{k.label}</button>
				{/each}
			</div>
		{/if}
	</div>

	<!-- ACCOUNT/TAG -->
	{#if kind === 'transfer'}
		<Select label={L.fromAccount} bind:value={accountId} options={accountOptions} disabled={editDraft} error={accountError} />
		<Select label={L.toAccount} bind:value={transferAccountId} options={accountOptions} error={transferError} />
	{:else}
		<Select label={L.account} bind:value={accountId} options={accountOptions} disabled={editDraft} error={accountError} />
		<Autocomplete label={L.tag} bind:value={tagId} options={tagOptions} placeholder={L.tagSearch} />
		{#if suggestedTag && tagId === suggestedTag}
			<span class="text-xs text-dim mt-1">{L.tagAuto}</span>
		{/if}
	{/if}

	{#if linkable && forecastLinkOptions.length > 1}
		<Select label={L.forecastLink} bind:value={forecastLink} options={forecastLinkOptions} />
		{#if forecastLink.startsWith('reserve:')}
			<AmountInput label={L.forecastAllocated} bind:value={allocatedAmount} locale={draftCaptured.parsingLocale} placeholder={amount} />
		{/if}
	{/if}
	{#if linkable && kind === 'expense'}
		<label class="flex items-start gap-2 text-sm text-dim pointer-coarse:min-h-11 pointer-coarse:items-center">
			<input type="checkbox" bind:checked={exceptionalLink} class="mt-0.5 size-4 shrink-0 accent-phosphor pointer-coarse:mt-0" />
			<span>{L.forecastExceptional}</span>
		</label>
	{/if}

	<!-- PAYEE + DATE/DESCRIPTION (full mode only) -->
	{#if mode === 'full'}
		<Autocomplete label={L.payee} bind:value={payee} options={payeeOptions} allowFreeText={true} placeholder={L.whoPaid} />
		<div class="grid min-[360px]:grid-cols-2 gap-3">
			<DatePicker label={L.date} bind:value={date} />
			<Input label={L.description} bind:value={description} placeholder={L.optional} maxlength={1024} />
		</div>
	{/if}

	<div class="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-line pt-3">
		{#if editor}
			<button type="button" onclick={() => void discardDraftExplicit()} class="min-h-9 pointer-coarse:min-h-11 rounded-md px-1.5 text-sm text-dim hover:text-debit transition-colors">{L.discardDraft}</button>
		{/if}
		<div class="ml-auto flex items-center gap-1 sm:gap-2">
			<Button variant="ghost" size="sm" onclick={onclose}>{L.cancel}</Button>
			<Button type="submit" size="sm" disabled={saving || !amount}>{saving ? L.saving : (isEdit ? L.saveChanges : L.save)}</Button>
		</div>
	</div>

	{#if editor}
		<div class="flex items-center justify-between pt-1">
			<p class="text-xs text-dim" aria-live="polite">
				{editor.state === 'saving' || editor.state === 'submitting' ? L.draftSaving
					: editor.state === 'error' ? L.draftError
					: editor.state === 'conflict' ? (editor.conflictCode === 'draft_terminal' ? L.draftTerminal : L.draftConflict)
					: L.draftSaved}
			</p>
			{#if draftCount !== null && draftCount > 0}
				<!-- svelte-ignore a11y_no_redundant_roles? n/a -->
				<a href="/drafts" onclick={onclose} class="text-xs text-dim hover:text-phosphor transition-colors">{L.draftsView} ({label(() => m.drafts_count({ count: draftCount! }))})</a>
			{/if}
		</div>
	{/if}
</form>
