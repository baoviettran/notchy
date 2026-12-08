import { test, expect } from './fixtures/onboarded';
import { addTransaction, onboard } from './helpers/ui';
import { formatCurrencyCompact } from '../../lib/utils/currency';

// Quick Add is a separate window and must wait for a selected, set-up profile.
test.describe('quick-add', () => {
	test('asks the user to open the main window when no profile exists', async ({ page }) => {
		await page.goto('/quick-add');
		await expect(page.locator('#qa-input')).toBeDisabled();
		await expect(page.getByText('Choose or finish setting up a profile in the main window.')).toBeVisible();
		await page.getByRole('button', { name: 'Open main window' }).click({ timeout: 3000 });
		await expect(page.getByRole('button', { name: 'Create profile' })).toBeVisible();
	});

	test('fits a long capture, clears a stale error, and confirms the saved amount in the tape', async ({ page }) => {
		await onboard(page, { accountName: 'Tài khoản chi tiêu và tiết kiệm của cả gia đình' });
		await page.evaluate(() => {
			const link = document.createElement('a');
			link.href = '/quick-add';
			document.body.append(link);
			link.click();
			link.remove();
		});
		const input = page.locator('#qa-input');
		await expect(input).toBeEnabled();
		await page.setViewportSize({ width: 360, height: 200 });
		await input.fill('invalid');
		await input.press('Enter');
		await expect(page.getByText('Invalid amount')).toBeVisible();
		await input.fill('12345678901 ALongUnbrokenPayeeNameThatShouldStillFitOnTheTape');
		await expect(page.getByText('Invalid amount')).toHaveCount(0);
		await expect(page.locator('.preview-amount')).toHaveText('₫12,345,678,901');
		const bounds = await page.evaluate(() => ({
			width: document.documentElement.scrollWidth,
			height: document.documentElement.scrollHeight
		}));
		expect(bounds).toEqual({ width: 360, height: 200 });

		const save = page.getByRole('button', { name: 'Save', exact: true });
		await expect(save).toBeInViewport({ ratio: 1 });
		await save.press('Enter');
		await expect(input).toHaveValue('');
		await expect(page.getByRole('status').filter({ hasText: 'Saved' })).toContainText('12,345,678,901');
	});
});

test.describe('quick-add account switch', () => {
	test('account-switch tape shows the active account balance', async ({ onboardedPage: page }) => {
		// Seed a known non-zero balance through the dashboard helper (income
		// 20k → balance 20,000). '20k' exercises parseAmount's k-expansion.
		await addTransaction(page, { kind: 'income', amount: '20k', payee: 'salary' });

		// Client-side navigation preserves the volatile sql.js DB (see
		// tray-quick-capture.spec.ts). The quick-add route reads the account
		// list on mount, so the balance must appear in the account-switch tape.
		await page.evaluate((href) => {
			const a = document.createElement('a');
			a.href = href;
			a.id = 'test-client-nav';
			document.body.appendChild(a);
			a.click();
			a.remove();
		}, '/quick-add');

		const input = page.locator('#qa-input');
		// The input is disabled until onMount finishes (DB init + account load).
		await expect(input).toBeEnabled();

		// Compute the expected compact string with the real formatter so the
		// assertion tracks ICU/locale output rather than a hardcoded glyph.
		const expected = formatCurrencyCompact(20000, 'VND', 'en');
		await expect(page.locator('.account-switch')).toContainText(expected);
	});
});
