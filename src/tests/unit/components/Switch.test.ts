// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import Switch from '$lib/components/primitives/Switch.svelte';

describe('Switch', () => {
	it('announces its label and flips aria-checked on click', async () => {
		render(Switch, { label: 'Include drafts' });
		const control = screen.getByRole('switch', { name: 'Include drafts' });
		expect(control).toHaveAttribute('aria-checked', 'false');
		await fireEvent.click(control);
		expect(control).toHaveAttribute('aria-checked', 'true');
	});

	it('starts from the checked prop', () => {
		render(Switch, { label: 'Include drafts', checked: true });
		expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
	});
});
