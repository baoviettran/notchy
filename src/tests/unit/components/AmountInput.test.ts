// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import AmountInput from '$lib/components/forms/AmountInput.svelte';

function field(locale = 'en', value = '') {
	render(AmountInput, { label: 'Amount', locale, value });
	return screen.getByLabelText('Amount') as HTMLInputElement;
}

/** Plays a browser edit: beforeinput sees the old text, input sees the new one. */
async function edit(input: HTMLInputElement, next: string, caret: number, inputType = 'insertText', isComposing = false) {
	await fireEvent(input, new InputEvent('beforeinput', { inputType, bubbles: true }));
	input.value = next;
	input.setSelectionRange(caret, caret);
	await fireEvent(input, new InputEvent('input', { inputType, isComposing, bubbles: true }));
}

function place(input: HTMLInputElement, caret: number) {
	input.focus();
	input.setSelectionRange(caret, caret);
}

describe('AmountInput', () => {
	it('groups thousands as the user types and keeps the caret at the end', async () => {
		const input = field();
		place(input, 0);
		await edit(input, '12345', 5);
		expect(input.value).toBe('12,345');
		expect(input.selectionStart).toBe(6);
	});

	it('keeps the caret beside the digit typed before a group', async () => {
		const input = field('en', '1234');
		expect(input.value).toBe('1,234');
		place(input, 0);
		await edit(input, '91,234', 1);
		expect(input.value).toBe('91,234');
		expect(input.selectionStart).toBe(1);
	});

	it('Backspace just after a generated separator deletes the digit before it', async () => {
		const input = field('en', '1234');
		place(input, 2);
		await edit(input, '1234', 1, 'deleteContentBackward');
		expect(input.value).toBe('234');
		expect(input.selectionStart).toBe(0);
	});

	it('Delete just before a generated separator deletes the digit after it', async () => {
		const input = field('en', '1234');
		place(input, 1);
		await edit(input, '1234', 1, 'deleteContentForward');
		expect(input.value).toBe('134');
		expect(input.selectionStart).toBe(1);
	});

	it('undoes and redoes a regrouped edit with Ctrl+Z and Ctrl+Shift+Z', async () => {
		const input = field('en', '123');
		place(input, 3);
		await edit(input, '1234', 4);
		expect(input.value).toBe('1,234');
		await fireEvent.keyDown(input, { key: 'z', ctrlKey: true });
		expect(input.value).toBe('123');
		await fireEvent.keyDown(input, { key: 'z', ctrlKey: true, shiftKey: true });
		expect(input.value).toBe('1,234');
		await fireEvent.keyDown(input, { key: 'z', ctrlKey: true });
		await fireEvent.keyDown(input, { key: 'y', ctrlKey: true });
		expect(input.value).toBe('1,234');
	});

	it('waits for IME composition to finish before regrouping', async () => {
		const input = field();
		place(input, 0);
		await edit(input, '12345', 5, 'insertCompositionText', true);
		expect(input.value).toBe('12345');
		await fireEvent.compositionEnd(input);
		expect(input.value).toBe('12,345');
	});

	it('groups with dots and keeps the decimal comma in Vietnamese', async () => {
		const input = field('vi');
		place(input, 0);
		await edit(input, '1234,5', 6);
		expect(input.value).toBe('1.234,5');
	});

	it('leaves ambiguous literals, shortcuts and expressions exactly as typed', async () => {
		for (const [locale, text] of [['vi', '1234.567'], ['vi', '1234,567'], ['en', '1.5tr'], ['en', '1000+50'], ['en', '50k']] as const) {
			const input = field(locale);
			place(input, 0);
			await edit(input, text, text.length);
			expect(input.value).toBe(text);
			input.remove();
		}
	});
});
