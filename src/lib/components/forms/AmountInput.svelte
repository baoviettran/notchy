<script lang="ts">
	import Input from '$lib/components/primitives/Input.svelte';

	let {
		value = $bindable(''), locale, entryLocale = locale, label, placeholder = '', error = '', autofocus = false
	}: {
		value?: string; locale: string; entryLocale?: string; label: string;
		placeholder?: string; error?: string; autofocus?: boolean;
	} = $props();

	type Selection = { text: string; start: number; end: number };
	let beforeEdit: Selection | undefined;
	const display = $derived(formatInput(value, locale));
	const undo: Selection[] = [];
	const redo: Selection[] = [];
	let historyValue = '';
	let historyLocale = '';
	let reformatted = false;

	function formatInput(raw: string, language: string) {
		const grouping: number[] = [];
		if (raw.length > 512) return { text: raw, grouping };
		const match = /^(\d{4,})([.,]\d*)?$/.exec(raw);
		const vietnamese = language === 'vi';
		const decimal = vietnamese ? ',' : '.';
		if (!match) return { text: raw, grouping };
		const [, whole, fraction = ''] = match;
		// The draft parser accepts both separators for grouping in Vietnamese.
		// Leave ambiguous literals and expressions exactly as they were typed.
		if (fraction && (fraction[0] !== decimal || (vietnamese && fraction.length === 4))) {
			return { text: raw, grouping };
		}
		const text = whole.replace(/\B(?=(?:\d{3})+(?!\d))/g, (_part, index: number) => {
			grouping.push(index + grouping.length);
			return vietnamese ? '.' : ',';
		});
		return { text: text + fraction, grouping };
	}

	function rememberSelection(event: Event & { currentTarget: HTMLInputElement }) {
		const input = event.currentTarget;
		beforeEdit = { text: input.value, start: input.selectionStart ?? 0, end: input.selectionEnd ?? 0 };
	}

	function rawOffset(grouping: Iterable<number>, offset: number) {
		return offset - [...grouping].filter((index) => index < offset).length;
	}

	function writeInput(input: HTMLInputElement, formatted: ReturnType<typeof formatInput>, start: number, end: number, direction: 'forward' | 'backward' | 'none') {
		const offset = (raw: number) => formatted.grouping.reduce((pos, index) => index <= pos ? pos + 1 : pos, raw);
		input.value = formatted.text;
		input.setSelectionRange(offset(start), offset(end), direction);
	}

	function syncHistory() {
		if (historyValue === value && historyLocale === entryLocale) return;
		undo.length = redo.length = 0;
		reformatted = false;
		historyValue = value;
		historyLocale = entryLocale;
	}

	function snapshot(start: number, end: number): Selection {
		return { text: value, start: rawOffset(display.grouping, start), end: rawOffset(display.grouping, end) };
	}

	function onHistoryShortcut(event: KeyboardEvent & { currentTarget: HTMLInputElement }) {
		if (!(event.ctrlKey || event.metaKey) || event.altKey || event.isComposing) return;
		const key = event.key.toLowerCase();
		if (key !== 'z' && key !== 'y') return;
		syncHistory();
		// Chromium clears the native undo stack when we rewrite a grouped value.
		// Before the first rewrite, leave the browser's undo behavior in place.
		if (!reformatted) return;
		event.preventDefault();
		const [source, destination] = key === 'y' || event.shiftKey ? [redo, undo] : [undo, redo];
		const state = source.pop();
		if (!state) return;
		const input = event.currentTarget;
		destination.push(snapshot(input.selectionStart ?? 0, input.selectionEnd ?? 0));
		historyValue = value = state.text;
		writeInput(input, formatInput(value, entryLocale), state.start, state.end, 'none');
	}

	function changedRange(previous: string, next: string, caret: number, selection?: Selection) {
		if (selection?.text === previous) {
			const prefix = previous.slice(0, selection.start);
			const suffix = previous.slice(selection.end);
			if (next.length >= prefix.length + suffix.length && next.startsWith(prefix) && next.endsWith(suffix)) {
				return { start: selection.start, oldEnd: selection.end, newEnd: next.length - suffix.length };
			}
		}

		// Deletions and edits without beforeinput can be located from the caret
		// and the unchanged prefix and suffix.
		let start = 0;
		let oldEnd = previous.length;
		let newEnd = next.length;
		while (start < Math.min(caret, oldEnd) && previous[start] === next[start]) start++;
		while (oldEnd > start && newEnd > caret && previous[oldEnd - 1] === next[newEnd - 1]) {
			oldEnd--;
			newEnd--;
		}
		return { start, oldEnd, newEnd };
	}

	function edit(event: Event & { currentTarget: HTMLInputElement }) {
		const inputEvent = event instanceof InputEvent ? event : undefined;
		if (inputEvent?.isComposing) return;
		syncHistory();
		const input = event.currentTarget;
		const next = input.value;
		const start = input.selectionStart ?? next.length;
		const end = input.selectionEnd ?? start;
		const direction = input.selectionDirection ?? 'none';
		const selection = beforeEdit;
		beforeEdit = undefined;
		const change = changedRange(display.text, next, start, selection);
		const inserted = new Set(display.grouping.flatMap((index) => {
			if (index < change.start) return [index];
			if (index >= change.oldEnd) return [index + change.newEnd - change.oldEnd];
			return [];
		}));
		// Remove only separators generated by the field. Pasted punctuation,
		// decimal separators, and calculator shortcuts belong to the draft.
		let raw = next.split('').filter((_character, index) => !inserted.has(index)).join('');
		let rawStart = rawOffset(inserted, start);
		let rawEnd = rawOffset(inserted, end);
		const backward = inputEvent?.inputType === 'deleteContentBackward';
		const forward = inputEvent?.inputType === 'deleteContentForward';
		if (raw === value && (backward || forward) && selection?.start === selection?.end
			&& change.oldEnd === change.start + 1 && display.grouping.includes(change.start)) {
			// Backspace/Delete at a generated separator edits the adjacent digit.
			const digit = rawStart - (backward ? 1 : 0);
			raw = raw.slice(0, digit) + raw.slice(digit + 1);
			rawStart = rawEnd = digit;
		}

		const formatted = formatInput(raw, raw === value ? locale : entryLocale);
		if (raw !== value) {
			if (inputEvent?.inputType === 'historyUndo' || inputEvent?.inputType === 'historyRedo') {
				undo.length = redo.length = 0;
			} else {
				undo.push(snapshot(selection?.start ?? display.text.length, selection?.end ?? display.text.length));
				if (undo.length > 100) undo.shift();
				redo.length = 0;
			}
		}
		historyValue = value = raw;
		if (input.value !== formatted.text) {
			reformatted = true;
			writeInput(input, formatted, rawStart, rawEnd, direction);
		}
	}
</script>

<Input
	{label} {placeholder} {error} {autofocus}
	value={display.text}
	inputClass="figures text-lg placeholder:font-sans placeholder:text-base"
	onbeforeinput={rememberSelection}
	oninput={edit}
	oncompositionend={edit}
	onkeydown={onHistoryShortcut}
/>
