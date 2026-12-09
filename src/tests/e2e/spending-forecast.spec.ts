import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { onboard } from './helpers/ui';

/**
 * Spending forecast journey on the browser build (real browser repos over
 * in-memory sql.js, client-side navigation only — a full load resets the DB).
 * It proves the UI journey and adapter parity of the figures, NOT native
 * durability: installed-binary acceptance is the owner's hand-check.
 *
 * Fixture (fixed clock, today 2026-10-14): twelve complete covered weeks of
 * 500k weekly spending, a salary due on the 10th and a side job on the 25th,
 * one rent bill and one reserve. The nearest eligible receipt after the
 * confirmed salary is the side job, so the horizon is 2026-10-25.
 */

const TODAY = '2026-10-14';

type Hooks = { getDb: () => Promise<Record<string, any>> };

async function withDb<T, A>(page: Page, fn: (db: Record<string, any>, arg: A) => Promise<T>, arg: A): Promise<T> {
	return page.evaluate(
		async ({ source, arg }) => {
			const hooks = (window as unknown as { __notchyTestHooks?: Hooks }).__notchyTestHooks;
			if (!hooks) throw new Error('Test hooks not available');
			const db = await hooks.getDb();
			// eslint-disable-next-line no-new-func
			return new Function('db', 'arg', `return (${source})(db, arg);`)(db, arg);
		},
		{ source: fn.toString(), arg }
	) as Promise<T>;
}

async function gotoClientSide(page: Page, href: string): Promise<void> {
	await page.evaluate((h) => {
		const a = document.createElement('a');
		a.href = h;
		document.body.appendChild(a);
		a.click();
		a.remove();
	}, href);
	await page.waitForURL((url) => url.pathname === href);
}

/** Ledger history only; every forecast choice below goes through the UI. */
async function seedHistory(page: Page): Promise<{ accountId: string }> {
	return withDb(page, async (db) => {
		const [account] = await db.raw.query("SELECT id FROM accounts WHERE name = 'Test Checking'");
		await db.raw.execute("INSERT INTO category_tags (id, type_id, name, is_system, sort_order, created_at, updated_at) VALUES ('tag_e2e_food', 'bucket_essentials', 'Food', 0, 0, 'x', 'x')");
		const tag = { id: 'tag_e2e_food' };
		const tx = (kind: string, date: string, amount: number, payee: string, tagId: string | null) =>
			db.transactions.create({ kind, date, amount, account_id: account.id, transfer_account_id: null, refund_of_id: null, tag_id: tagId, payee, description: null });
		await tx('income', '2026-07-01', 20_000_000, 'Opening', null);
		// One 500k expense in each Monday week from 2026-07-20 through 2026-10-05.
		for (let week = 0; week < 12; week++) {
			const day = new Date(Date.UTC(2026, 6, 22 + week * 7)).toISOString().slice(0, 10);
			await tx('expense', day, 500_000, 'Market', tag.id);
		}
		await tx('expense', '2026-10-13', 200_000, 'Market', tag.id);
		await tx('income', '2026-10-10', 9_000_000, 'ACME payroll', null);
		const state = await db.forecast.read();
		await db.forecast.mutate({
			expectedRevision: state.contentRevision, kind: 'save-coverage',
			payload: { ranges: [{ from: '2026-07-20', through: '2026-10-11', complete: true }] }
		});
		return { accountId: account.id };
	}, null);
}

async function evaluation(page: Page) {
	return withDb(page, (db) => db.forecast.evaluate(true), null) as Promise<{
		official: {
			context: { horizon: string | null; days: number; reason: string };
			available: number | null;
			predictedRemainder: number | null;
			timeline: { intervalSpendToDate: number; reference: number; projectedEndpoint: number | null } | null;
		};
		draftScenario: { available: number | null } | null;
		unquantifiedDraftIds: string[];
	}>;
}

function card(page: Page) {
	return page.locator('section[aria-labelledby="forecast-title"]');
}

test.describe('spending forecast', () => {
	test.beforeEach(async ({ page }) => {
		await page.clock.install({ time: new Date(`${TODAY}T09:00:00`) });
		await onboard(page);
	});

	test('does forecast the nearest eligible receipt across sources', async ({ page }) => {
		const { accountId } = await seedHistory(page);

		await gotoClientSide(page, '/settings/forecast');
		await page.getByRole('checkbox', { name: 'Test Checking' }).check();
		await page.getByRole('button', { name: 'Save accounts' }).click();

		for (const [name, amount, next] of [['Salary', '9000000', '2026-10-10'], ['Side job', '3000000', '2026-10-25']]) {
			await page.getByRole('button', { name: 'Add income source' }).click();
			const form = page.getByRole('form', { name: 'Income source' });
			await form.getByLabel('Name').fill(name);
			await form.getByLabel('Amount').fill(amount);
			await form.getByLabel('Next expected date').fill(next);
			await form.getByRole('button', { name: 'Save' }).click();
			await expect(form).toBeHidden();
		}

		// The salary is due and unconfirmed: the forecast pauses instead of guessing.
		expect((await evaluation(page)).official.context.reason).toBe('receipt-due');
		await gotoClientSide(page, '/');
		await expect(card(page).getByTestId('forecast-paused')).toBeVisible();

		// Confirm by linking the real imported income, exactly once.
		await gotoClientSide(page, '/settings/forecast');
		await page.getByRole('button', { name: 'Confirm income Salary' }).click();
		await page.getByRole('button', { name: /Link ACME payroll/ }).click();
		await expect(page.getByRole('button', { name: 'Confirm income Salary' })).toBeHidden();
		const links = await withDb(page, (db) => db.raw.query("SELECT COUNT(*) AS n FROM income_occurrences WHERE received_transaction_id IS NOT NULL"), null) as { n: number }[];
		expect(links[0].n).toBe(1);

		await page.getByRole('button', { name: 'Add bill' }).click();
		const bill = page.getByRole('form', { name: 'Bill' });
		await bill.getByLabel('Name').fill('Rent');
		await bill.getByLabel('Amount').fill('1000000');
		await bill.getByLabel('Due date').fill('2026-10-20');
		// Exceptional: a one-off that must not offset the essentials prediction.
		await bill.getByLabel('Spending type').selectOption('exceptional');
		await bill.getByRole('button', { name: 'Save' }).click();
		await expect(bill).toBeHidden();

		await page.getByRole('button', { name: 'Add reserve' }).click();
		const reserve = page.getByRole('form', { name: 'Reserve' });
		await reserve.getByLabel('Name').fill('Repairs');
		await reserve.getByLabel('Amount').fill('500000');
		await reserve.getByRole('button', { name: 'Save' }).click();
		await expect(reserve).toBeHidden();

		const result = await evaluation(page);
		const horizon = result.official.context.horizon;
		expect(horizon).toBe('2026-10-25');
		// B = 20m + 9m − 12×500k − 200k = 22.8m; C = rent 1m; R = 500k; E = 0.
		expect(result.official.available).toBe(21_300_000);
		expect(result.official.context.reason).toBe('ready');
		const timeline = result.official.timeline!;
		expect(timeline.reference).toBe(timeline.intervalSpendToDate + result.official.available!);
		expect(timeline.projectedEndpoint).toBe(timeline.intervalSpendToDate + result.official.available! - result.official.predictedRemainder!);

		// Holding part of the reserve for the rent counts that money once (in C),
		// not twice; releasing it returns it to general reserve protection.
		await page.locator('select[id^="forecast-hold-bill-"]').selectOption({ label: 'Rent' });
		await page.locator('input[id^="forecast-hold-amount-"]').fill('300000');
		await page.getByRole('button', { name: 'Hold for bill' }).click();
		await expect(page.getByRole('button', { name: 'Release' })).toBeVisible();
		expect((await evaluation(page)).official.available).toBe(21_600_000);
		await page.getByRole('button', { name: 'Release' }).click();
		await expect(page.getByRole('button', { name: 'Release' })).toBeHidden();
		expect((await evaluation(page)).official.available).toBe(21_300_000);

		await gotoClientSide(page, '/');
		const forecast = card(page);
		await expect(forecast.getByTestId('forecast-available')).toContainText('21,300,000');
		await expect(forecast.getByTestId('forecast-countdown')).toContainText('11 days');
		await expect(forecast.locator('[data-mark="actual"]')).toHaveCount(1);
		await expect(forecast.locator('[data-mark="projected"]')).toHaveCount(1);
		await expect(forecast.locator('[data-mark="reference"]')).toHaveCount(1);
		await forecast.screenshot({ path: test.info().outputPath('forecast-card.png') });

		// Drafts: one ordinary future expense and one exceptional current
		// expense; the preview lowers A without touching the official figures.
		await withDb(page, async (db, account) => {
			const base = { surface: 'full', mode: 'new', transactionId: null, baseTransaction: null, kind: 'expense', accountId: account,
				transferAccountId: '', refundOfId: '', tagId: '', payee: '', description: '', quickText: '', parsingLocale: 'en', currency: 'VND' };
			await db.drafts.upsert({ id: '01JB0000000000000000000E01', expectedRevision: 0, payload: { ...base, version: 1, amount: '300000', date: '2026-10-18' } });
			await db.drafts.upsert({ id: '01JB0000000000000000000E02', expectedRevision: 0, payload: { ...base, version: 2, amount: '100000', date: '2026-10-14',
				forecastLinks: { obligationId: null, reserveId: null, allocatedAmount: '', treatment: 'exceptional' } } });
		}, accountId);
		const withDrafts = await evaluation(page);
		expect(withDrafts.official.available).toBe(21_300_000);
		expect(withDrafts.draftScenario!.available).toBe(20_900_000);
		await gotoClientSide(page, '/transactions');
		await gotoClientSide(page, '/');
		await forecast.getByRole('switch', { name: 'Preview drafts' }).click();
		await expect(forecast.getByTestId('forecast-draft-available')).toContainText('20,900,000');
		await expect(forecast.getByTestId('forecast-available')).toContainText('21,300,000');

		// Language switch keeps the figures and relabels the card.
		await gotoClientSide(page, '/settings');
		await page.getByRole('radio', { name: /Tiếng Việt/ }).click();
		await gotoClientSide(page, '/');
		await expect(page.getByRole('heading', { name: 'Chi tiêu đến kỳ thu nhập tới' })).toBeVisible();
		await expect(card(page).getByTestId('forecast-available')).toContainText('21.300.000');
	});
});
