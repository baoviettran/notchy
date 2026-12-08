import { test, expect } from './fixtures/onboarded';
import { addTransaction } from './helpers/ui';

test.use({ viewport: { width: 320, height: 568 }, hasTouch: true });

test('keeps Vietnamese profile actions and search usable on a narrow screen', async ({ onboardedPage: page }) => {
	await page.getByRole('button', { name: 'Switch to Vietnamese' }).tap();
	const profile = page.getByRole('button', { name: /^Hồ sơ hiện tại/ });
	await profile.focus();
	await page.keyboard.press('Enter');
	const profiles = page.getByRole('list', { name: 'Hồ sơ' });
	await expect(profiles).toBeInViewport({ ratio: 1 });
	await page.keyboard.press('Tab');
	await expect(profiles.getByRole('button', { name: /Personal/ })).toBeFocused();
	await page.keyboard.press('Escape');
	await expect(profile).toBeFocused();

	await page.keyboard.press('/');
	const search = page.getByRole('searchbox', { name: 'Tìm kiếm' });
	await expect(search).toBeFocused();
	expect((await search.boundingBox())?.width).toBeGreaterThan(160);
	// One header row on a phone: the profile shrinks instead of taking a line.
	const narrowProfile = (await profile.boundingBox())!;
	const narrowSearch = (await search.boundingBox())!;
	expect(narrowSearch.y).toBeLessThan(narrowProfile.y + narrowProfile.height);
	expect((await page.locator('header').first().boundingBox())!.height).toBeLessThanOrEqual(57);
	await search.fill('cà phê');
	await search.press('Enter');
	await expect(page).toHaveURL(/\/transactions\?/);

	await page.setViewportSize({ width: 600, height: 568 });
	const profileBox = (await profile.boundingBox())!;
	const searchBox = (await search.boundingBox())!;
	expect(searchBox.x).toBeGreaterThanOrEqual(profileBox.x + profileBox.width);
	expect(searchBox.y).toBeLessThan(profileBox.y + profileBox.height);
});

test('identifies the current secondary destination and restores focus from More', async ({ onboardedPage: page }) => {
	const more = page.getByRole('button', { name: 'More', exact: true });
	await more.tap();
	await page.getByRole('dialog', { name: 'More' }).getByRole('link', { name: 'Accounts' }).tap();
	await expect(page.getByRole('heading', { name: 'Accounts' })).toBeVisible();
	await more.focus();
	await page.keyboard.press('Enter');
	const sheet = page.getByRole('dialog', { name: 'More' });
	const accounts = sheet.getByRole('link', { name: 'Accounts' });
	await expect(accounts).toHaveAttribute('aria-current', 'page');
	await expect(accounts).toBeFocused();
	await page.keyboard.press('Shift+Tab');
	await expect(sheet.getByRole('link', { name: 'Settings' })).toBeFocused();
	await page.keyboard.press('Escape');
	await expect(sheet).toBeHidden();
	await expect(more).toBeFocused();
});

test('can inspect a long recent amount and then open its transaction', async ({ onboardedPage: page }) => {
	const payee = 'Lương và phụ cấp tháng mười hai';
	await addTransaction(page, { kind: 'income', amount: '12345678900', payee });
	await page.getByRole('button', { name: 'Switch to Vietnamese' }).tap();
	const net = page.getByRole('button', { name: /^Tài sản thuần:/ });
	await net.tap();
	await expect(net).toHaveAttribute('aria-pressed', 'true');
	await expect(net).toContainText('12.345.678.900');

	const record = page.getByRole('link', { name: new RegExp(payee) });
	const row = page.getByRole('listitem').filter({ has: record });
	const exact = row.getByRole('button', { name: 'Hiện số chính xác' });
	await expect(record.getByRole('button')).toHaveCount(0);
	await exact.tap();
	await expect(page).toHaveURL(/\/$/);
	await expect(row.getByRole('button', { name: 'Hiện số gọn' })).toContainText('12.345.678.900');
	await record.tap();
	await expect(page).toHaveURL(/\/transactions\/[^/]+$/);
});
