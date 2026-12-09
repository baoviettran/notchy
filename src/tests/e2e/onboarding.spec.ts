import { test, expect } from '@playwright/test';
import { onboard, expectOnDashboard, addTransaction, startOnboarding } from './helpers/ui';

test('onboarding → dashboard → add transaction', async ({ page }) => {
	await onboard(page);
	await addTransaction(page, { kind: 'expense', amount: '50k' });
	await expect(page.getByText(/Saved · Expense ·/)).toBeVisible();
	await page.getByRole('link', { name: 'Transactions' }).click();
	// The dashboard's recent rows carry the same figure, so wait to leave it.
	await expect(page).toHaveURL(/\/transactions$/);
	await expect(page.getByRole('main').getByText('−₫50,000')).toBeVisible();
});

test('choosing a language switches the onboarding to it at once', async ({ page }) => {
	await startOnboarding(page);
	await page.getByRole('radio', { name: /^Tiếng Việt/ }).click();
	await expect(page.getByRole('heading', { name: 'Chọn ngôn ngữ' })).toBeVisible();
	await expect(page.locator('html')).toHaveAttribute('lang', 'vi');
	// The switch remounts the page; focus must stay on the choice just made.
	await expect(page.getByRole('radio', { name: /^Tiếng Việt/ })).toBeFocused();
	await expect(page.getByRole('radio', { name: /^Tiếng Việt/ })).toHaveAttribute('aria-checked', 'true');
});

test('skipping onboarding keeps the language chosen on step 1', async ({ page }) => {
	await startOnboarding(page);
	await page.getByRole('radio', { name: /^Tiếng Việt/ }).click();
	await page.getByRole('button', { name: 'Bỏ qua' }).click();
	await expect(page.getByRole('heading', { name: 'Tổng quan' })).toBeVisible();
	await expect(page.locator('html')).toHaveAttribute('lang', 'vi');
});

test('Finish setup is disabled until an account name is entered', async ({ page }) => {
	await startOnboarding(page);
	await page.getByRole('radio', { name: /^English/ }).click();
	await page.getByRole('button', { name: 'Continue →' }).click();
	await page.getByRole('radio', { name: /VND — Vietnamese đồng/ }).click();
	await page.getByRole('button', { name: 'Continue →' }).click();
	const finish = page.getByRole('button', { name: 'Finish setup' });
	await expect(finish).toBeDisabled();
	await page.getByLabel('Name').fill('X');
	await expect(finish).toBeEnabled();
});

test('currency step: code plates render as designed dies, not inline glyphs', async ({ page }) => {
	// Each currency lives in its own stamped die (onboarding/+page.svelte) —
	// a two-letter plate rather than an emoji flag, which Windows (Tauri's
	// primary desktop) does not render. The code + name still form the
	// button's accessible name.
	await startOnboarding(page);
	await page.getByRole('radio', { name: /^English/ }).click();
	await page.getByRole('button', { name: 'Continue →' }).click();
	// The code is its own exact-text element inside the row.
	await expect(page.getByText('VN', { exact: true })).toBeVisible();
	await expect(page.getByText('US', { exact: true })).toBeVisible();
	// Accessible names preserved.
	await expect(page.getByRole('radio', { name: /VND — Vietnamese đồng/ })).toBeVisible();
	await expect(page.getByRole('radio', { name: /USD — US Dollar/ })).toBeVisible();
});
