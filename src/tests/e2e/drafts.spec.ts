import { test, expect } from './fixtures/onboarded';
import type { Page } from '@playwright/test';
import { onboard, addTransaction } from './helpers/ui';
import { formatCurrency } from '../../lib/utils/currency';

/**
 * Durable draft journeys. These run the browser build (real repos + in-memory
 * sql.js via client-side navigation only — a full page load resets the DB),
 * so they prove the UI journey contract, NOT installed-native durability.
 *
 * The named behavior `does retain incomplete captures through profile changes`
 * uses this task's fixture: two abandoned captures (full form + quick tape)
 * and one edit draft, decisive on the raw typed amount after resume.
 */

/**
 * The named task fixture: the exact amount text typed on the full form.
 * The decisive assertion compares the resumed editor against it.
 */
const typedAmount = '12.5k';

async function gotoClientSide(page: Page, href: string): Promise<void> {
	// No sidebar links to /quick-add (it is a separate window in the real
	// app), so inject a temporary anchor and click it: SvelteKit's delegated
	// click handler intercepts internal <a> clicks for client-side routing,
	// preserving the module graph (and the volatile sql.js DB) across routes.
	await page.evaluate((h) => {
		const a = document.createElement('a');
		a.href = h;
		a.id = 'test-client-nav';
		document.body.appendChild(a);
		a.click();
		a.remove();
	}, href);
	await page.waitForURL((url) => url.pathname === href);
}

/**
 * The browser build only remounts a route on a path CHANGE: a same-URL
 * re-entry keeps the previous page component (and its rendered draft list),
 * so route through the ledger to make every /drafts re-entry a fresh mount
 * that queries the stored rows again.
 */
async function clientNav(page: Page, href: string): Promise<void> {
	if (href === '/drafts' && page.url().endsWith('drafts')) await gotoClientSide(page, '/transactions');
	await gotoClientSide(page, href);
}

function draftRows(page: Page): ReturnType<Page['locator']> {
	return page.locator('[data-testid="draft-list"] li');
}

test.describe('durable drafts', () => {
	test('does retain incomplete captures through profile changes', async ({ page }) => {
		await onboard(page);
		await addTransaction(page, { kind: 'income', amount: '20k', payee: 'Salary' });

		// Capture 1 — full form: type an amount and a payee, never save.
		await page.getByRole('button', { name: 'Add transaction' }).first().click();
		const modal = page.getByRole('dialog');
		await expect(modal.getByRole('heading', { name: 'Add transaction' })).toBeVisible();
		await modal.getByLabel('Amount').fill(typedAmount);
		await modal.getByLabel('Payee').fill('Cafe');
		await modal.getByRole('button', { name: 'Cancel' }).click();

		// Capture 2 — the quick tape: type a raw capture, never save.
		await clientNav(page, '/quick-add');
		const input = page.locator('#qa-input');
		await expect(input).toBeEnabled();
		await input.fill('7k lunch');
		await clientNav(page, '/');

		// Capture 3 — an edit draft: change a recorded payee, never save.
		await clientNav(page, '/transactions');
		await page.getByRole('link', { name: /Salary/ }).click();
		await expect(page).toHaveURL(/\/transactions\/[^/]+$/);
		await page.getByRole('button', { name: 'Edit' }).click();
		const editModal = page.getByRole('dialog');
		await editModal.getByLabel('Payee').fill('Salary bumped');
		await editModal.getByRole('button', { name: 'Cancel' }).click();

		// Only the confirmed entry has touched the ledger so far.
		await clientNav(page, '/transactions');
		await expect(page.getByText('Cafe')).toHaveCount(0);
		await expect(page.getByText('lunch')).toHaveCount(0);
		await expect(page.getByRole('link', { name: /Salary/ })).toBeVisible();

		// Switch profile: another person's space shows none of this input.
		await clientNav(page, '/settings/profiles');
		await page.getByRole('button', { name: 'Create profile' }).click();
		const create = page.getByRole('dialog', { name: 'Create profile' });
		await create.getByLabel('Profile name').fill('Work');
		await create.getByRole('button', { name: 'Create profile' }).click();
		await expect(page).toHaveURL(/\/onboarding$/);
		await page.getByRole('radio', { name: /^English/ }).click();
		await page.getByRole('button', { name: 'Continue →' }).click();
		await page.getByRole('radio', { name: /VND — Vietnamese đồng/ }).click();
		await page.getByRole('button', { name: 'Continue →' }).click();
		await page.getByLabel('Name').fill('Work Cash');
		await page.getByRole('button', { name: 'Finish setup' }).click();
		await expect(page).toHaveURL(/\/$/);

		await clientNav(page, '/drafts');
		await expect(page.locator('[data-testid="draft-list"]')).toHaveCount(0);
		await clientNav(page, '/transactions');
		await expect(page.getByText('Cafe')).toHaveCount(0);
		await expect(page.getByText('lunch')).toHaveCount(0);
		await expect(page.getByText('Salary')).toHaveCount(0);

		// Back to the first profile: every draft is still here.
		await clientNav(page, '/settings/profiles');
		await page.getByRole('button', { name: /^Open Personal/ }).click();
		await expect(page).toHaveURL(/\/$/);

		await clientNav(page, '/drafts');
		await expect(draftRows(page)).toHaveCount(3);

		// Resume the full-form capture: the raw typed amount survives.
		await draftRows(page).filter({ hasText: 'Cafe' }).getByRole('button', { name: 'Resume' }).click();
		const form = page.getByRole('dialog');
		const amountInput = form.getByLabel('Amount');
		await expect(amountInput).toBeVisible();
		const resumed = { amount: await amountInput.inputValue() };
		expect(resumed.amount).toBe(typedAmount);

		// Submit it: the confirmed entry lands in the ledger exactly once.
		await form.getByRole('button', { name: 'Save', exact: true }).click();
		await expect(form).toHaveCount(0);
		await expect(page).toHaveURL(/\/drafts/);

		// Resume the quick capture on the tape and submit it from there.
		await clientNav(page, '/drafts');
		await expect(draftRows(page)).toHaveCount(2);
		await draftRows(page).filter({ hasText: '7k lunch' }).getByRole('button', { name: 'Resume' }).click();
		await expect(input).toBeEnabled();
		await expect(input).toHaveValue('7k lunch');
		await input.press('Enter');
		await expect(input).toHaveValue('');

		// The edit draft is explicitly discarded.
		await clientNav(page, '/drafts');
		await expect(draftRows(page)).toHaveCount(1);
		await draftRows(page).getByRole('button', { name: 'Discard draft' }).click();
		await expect(page.getByText('Nothing waiting — every entry has been confirmed.')).toBeVisible();

		// Only confirmed entries appear in the ledger.
		await clientNav(page, '/transactions');
		await expect(page.getByRole('link', { name: /Cafe/ })).toBeVisible();
		await expect(page.getByRole('link', { name: /lunch/ })).toBeVisible();
		await expect(page.getByRole('link', { name: /Salary/ })).toBeVisible();
		await expect(page.getByRole('link', { name: /Salary bumped/ })).toHaveCount(0);

		// And storage holds no drafts at the end of the journey.
		await clientNav(page, '/drafts');
		await expect(page.getByText('Nothing waiting — every entry has been confirmed.')).toBeVisible();
	});

	test('does keep the captured amount interpretation when the locale changes', async ({ page }) => {
		await onboard(page);
		await addTransaction(page, { kind: 'income', amount: '20k', payee: 'Salary' });

		// Capture under the current interpretation, then never save.
		await page.getByRole('button', { name: 'Add transaction' }).first().click();
		const modal = page.getByRole('dialog');
		await modal.getByLabel('Amount').fill('12.5k');
		await modal.getByLabel('Payee').fill('Cafe');
		await modal.getByRole('button', { name: 'Cancel' }).click();

		// The interpretation changes AFTER the capture.
		await page.getByRole('link', { name: 'Settings' }).click();
		await page.getByRole('radio', { name: 'Tiếng Việt' }).click();

		// The draft resumes and asks before reinterpreting the stored number.
		await clientNav(page, '/drafts');
		await expect(draftRows(page)).toHaveCount(1);
		await draftRows(page).getByRole('button', { name: 'Tiếp tục' }).click();
		const form = page.getByRole('dialog');
		const amountInput = form.getByLabel('Số tiền');
		await expect(amountInput).toBeVisible();
		const resumed = { amount: await amountInput.inputValue() };
		expect(resumed.amount).toBe('12.5k');

		await form.getByRole('button', { name: 'Lưu', exact: true }).click();
		const gate = page.getByRole('alertdialog', { name: 'Kiểm tra định dạng số tiền' });
		await expect(gate).toBeVisible();
		await gate.getByRole('button', { name: 'Giữ cách hiểu ban đầu' }).click();
		await expect(form).toHaveCount(0);

		// The stored interpretation decided the ledger amount (12,500 VND).
		const expected = formatCurrency(12_500, 'VND', 'vi');
		await clientNav(page, '/transactions');
		const row = page.locator('[data-tx-id]').filter({ hasText: 'Cafe' });
		await expect(row).toBeVisible();
		await expect(row).toContainText(expected);
	});

	test('does not resurrect a submitted draft or repost its entry', async ({ onboardedPage: page }) => {
		await clientNav(page, '/quick-add');
		const input = page.locator('#qa-input');
		await expect(input).toBeEnabled();
		await input.fill('3k bus');
		await input.press('Enter');
		await expect(input).toHaveValue('');

		// No active draft remains after the confirmed save.
		await clientNav(page, '/drafts');
		await expect(page.getByText('Nothing waiting — every entry has been confirmed.')).toBeVisible();

		// Coming back to the tape starts a fresh blank surface, still nothing.
		await clientNav(page, '/quick-add');
		await expect(input).toBeEnabled();
		await expect(input).toHaveValue('');
		await input.fill('');
		await clientNav(page, '/drafts');
		await expect(page.getByText('Nothing waiting — every entry has been confirmed.')).toBeVisible();

		// The entry exists exactly once in the ledger.
		await clientNav(page, '/transactions');
		await expect(page.getByRole('link', { name: /bus/ })).toHaveCount(1);
		await expect(page.getByText('Cafe')).toHaveCount(0);
	});
});
