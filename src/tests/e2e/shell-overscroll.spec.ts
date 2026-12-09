import { test, expect } from './fixtures/onboarded';
import type { Page } from '@playwright/test';
import { addTransaction } from './helpers/ui';

// An `absolute` descendant of <main> without a positioned ancestor is laid out
// against the viewport, escapes main's overflow clip and makes the document
// taller than 100vh; scrolling past main's end then drags the whole shell up.
const ROUTES = [
	'/', '/transactions', '/budgets', '/accounts', '/drafts', '/goals', '/schedules', '/debts',
	'/reports', '/reports/category', '/reports/compare', '/reports/composition',
	'/reports/net-worth', '/reports/trend', '/reports/yoy',
	'/settings', '/settings/backup', '/settings/categories', '/settings/forecast',
	'/settings/profiles', '/settings/rules'
];

// page.goto would reload and wipe the in-memory sql.js DB; a clicked same-origin
// link goes through the SvelteKit router instead.
async function navigate(page: Page, path: string): Promise<void> {
	const heading = page.locator('#main-content h1').first();
	const previous = path === '/' ? null : await heading.textContent();
	await page.evaluate((href) => {
		const a = document.createElement('a');
		a.href = href;
		document.body.appendChild(a);
		a.click();
		a.remove();
	}, path);
	await expect(page).toHaveURL(new RegExp(`${path === '/' ? '' : path}/?$`));
	if (previous !== null) await expect(heading).not.toHaveText(previous);
}

for (const viewport of [{ width: 1200, height: 800 }, { width: 390, height: 800 }]) {
	test.describe(`shell at ${viewport.width}x${viewport.height}`, () => {
		test.use({ viewport });

		test('keeps the document viewport-tall on every route so scrolling <main> cannot drag the shell up', async ({ onboardedPage: page }) => {
			await addTransaction(page, { kind: 'expense', amount: '12000', payee: 'Cafe' });

			const overflowByRoute: Record<string, number> = {};
			for (const path of ROUTES) {
				await navigate(page, path);
				await page.waitForLoadState('networkidle');
				overflowByRoute[path] = await page.evaluate(() => {
					const root = document.scrollingElement!;
					return root.scrollHeight - root.clientHeight;
				});
			}
			expect(overflowByRoute).toEqual(Object.fromEntries(ROUTES.map((path) => [path, 0])));
		});
	});
}
