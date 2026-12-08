import { test, expect } from './fixtures/onboarded';
import { pickDate } from './helpers/datepicker';

// Extended goal coverage for the AUTO-tagged checklist items in §6.
// Conventions match goals.spec.ts: SPA navigation only, comments cite source
// lines + i18n keys, VND formats with no fraction digits (currency.ts).
//
// Verified against:
//  - src/routes/goals/+page.svelte: goal card shows name, velocity-status icon
//    + label (line 63), progress bar (line 65), "current / target" + "% · due"
//    (lines 67-68); "Mark complete / Mark abandoned" buttons appear ONLY in the
//    overdue panel (lines 70-76); completed goals render under a "Completed"
//    section (lines 83-95); edit lives in the row's ContextMenu (the goal
//    name is plain text — content-click never mutates).
//  - src/lib/components/forms/GoalForm.svelte: name + target amount + target
//    date (required) + linked account; type defaults to 'savings'.
//  - src/lib/db/repos/goals.ts: current_amount is DERIVED from the linked
//    account's balance (line 114: getBalance(linked_account_id)) — there is NO
//    "contribute" action. For net_worth goals, current = Σ signed account
//    balances (line 112). progress_pct = min(100, round(current/target*100)).
//    status changes only via explicit update(status:) — NO auto-complete on
//    reaching the target. velocity_status needs monthsElapsed>0 else
//    'insufficient_data'.
//
// Realistic deviations from the checklist wording:
//  - "Contribute to a goal (add funds toward it)": there is no contribute
//    button. Contributions happen INDIRECTLY — adding income to the goal's
//    linked account raises its balance, which raises the goal's derived
//    current_amount. We test that path.
//  - "Complete a goal (reach the target amount)": no auto-complete exists.
//    The Mark-complete action is only exposed on the OVERDUE panel, so we
//    create a goal with a past target date to surface it.
//  - "Delete a goal": there is NO delete affordance anywhere in the goals UI
//    (the store exposes goals.delete but no route calls it). Unreachable via
//    the UI — flagged as a gap; not testable end-to-end.

// Create a savings goal linked to the onboarding account. Past-date => overdue
// so the Mark-complete action is exposed; future-date for an active goal.
async function createGoal(page: import('@playwright/test').Page, name: string, target: string, date: string) {
	await page.getByRole('link', { name: 'Goals', exact: true }).click();
	await page.getByRole('button', { name: '+ Add goal' }).click();
	const modal = page.getByRole('dialog');
	await modal.getByLabel('Name').fill(name);
	await modal.getByLabel('Target amount').fill(target);
	await pickDate(modal.getByLabel('Target date'), date);
	// Link to the onboarding account so current_amount tracks its balance.
	await modal.getByLabel('Linked account').selectOption({ label: 'Test Checking' });
	await modal.getByRole('button', { name: 'Create' }).click();
	await expect(page.getByRole('dialog')).toBeHidden();
}

test.describe('goals — extended', () => {
	test('fits exact VND totals and localizes the due date on a narrow screen', async ({ onboardedPage: page }) => {
		await createGoal(page, 'Quỹ dự phòng cho cả gia đình và sửa chữa nhà', '24987654321', '2027-12-31');
		await page.setViewportSize({ width: 320, height: 700 });
		await page.getByRole('button', { name: 'Switch to Vietnamese' }).click();
		const main = page.getByRole('main');
		await expect(main.getByText('hạn 31/12/2027')).toBeVisible();
		const total = main.getByRole('definition').filter({ hasText: /^24\.987\.654\.321\s₫$/ });
		await expect(total).toBeInViewport({ ratio: 1 });
	});

	test('creating a goal shows 0% progress and an insufficient-data velocity label', async ({ onboardedPage: page }) => {
		await createGoal(page, 'Emergency Fund', '1m', '2027-12-31');
		// Newly-created goal: 0% (the linked account has ~0 balance) and
		// velocity_status 'insufficient_data' (no months elapsed).
		const card = page.getByRole('main').locator('.goal-item', { hasText: 'Emergency Fund' });
		await expect(card).toBeVisible();
		await expect(card.getByText('Insufficient data')).toBeVisible();
		// current / target shows ₫0 / ₫1,000,000.
		await expect(card.getByText(/₫0/)).toBeVisible();
		await expect(card.getByText(/1,000,000/)).toBeVisible();
	});

	test('adding income to the linked account raises the goal progress (indirect contribution)', async ({ onboardedPage: page }) => {
		// There is no contribute button; progress tracks the linked account's
		// balance (repos/goals.ts:114). Add income → balance up → progress up.
		await createGoal(page, 'New Bike', '500k', '2027-12-31');
		let card = page.getByRole('main').locator('.goal-item', { hasText: 'New Bike' });
		// Initially 0% (₫0 / ₫500,000).
		await expect(card.getByText(/₫0.*500,000|500,000/)).toBeVisible();

		// Add 200k income to the onboarding account.
		await page.getByRole('link', { name: 'Dashboard', exact: true }).click();
		await page.getByRole('button', { name: 'Add transaction' }).first().click();
		const txModal = page.getByRole('dialog');
		await txModal.getByRole('button', { name: 'Income', exact: true }).click();
		await txModal.getByLabel('Amount').fill('200k');
		await txModal.getByRole('button', { name: 'Save' }).click();
		await expect(page.getByRole('dialog')).toBeHidden();

		// Return to goals — current_amount now reflects the 200k balance.
		await page.getByRole('link', { name: 'Goals', exact: true }).click();
		card = page.getByRole('main').locator('.goal-item', { hasText: 'New Bike' });
		await expect(card.getByText(/200,000/)).toBeVisible();
	});

	test('edit a goal: target amount change persists', async ({ onboardedPage: page }) => {
		await createGoal(page, 'Edit Me', '1m', '2027-12-31');
		// Open edit via the row's overflow menu (goals/+page.svelte).
		const card0 = page.getByRole('main').locator('.goal-item', { hasText: 'Edit Me' });
		await card0.getByRole('button', { name: 'Actions: Edit Me' }).click();
		await page.getByRole('menuitem', { name: 'Edit' }).click();
		const editModal = page.getByRole('dialog');
		await expect(editModal.getByRole('heading', { name: 'Edit goal' })).toBeVisible();
		// Type Select is disabled in edit mode (GoalForm.svelte:69) — analogous
		// to the AccountForm pattern; we don't change type.
		await editModal.getByLabel('Target amount').fill('2m');
		await editModal.getByRole('button', { name: 'Save' }).click();
		await expect(page.getByRole('dialog')).toBeHidden();
		// The card now shows ₫2,000,000 as the target.
		const card = page.getByRole('main').locator('.goal-item', { hasText: 'Edit Me' });
		await expect(card.getByText(/2,000,000/)).toBeVisible();
	});

	test('an overdue goal exposes Mark complete, which moves it to the Completed section', async ({ onboardedPage: page }) => {
		// Past target date + balance below target => velocity_status 'overdue'
		// (repos/goals.ts:130), which surfaces the Mark-complete action
		// (goals/+page.svelte:70-76). No auto-complete exists, so this is the
		// only user-driven completion path.
		await createGoal(page, 'Late Goal', '10m', '2020-01-01');
		const card = page.getByRole('main').locator('.goal-item', { hasText: 'Late Goal' });
		await expect(card.getByText('Overdue')).toBeVisible();
		// Actions live in the row's overflow menu (persistent kebab).
		await card.getByRole('button', { name: 'Actions: Late Goal' }).click();
		await page.getByRole('menuitem', { name: 'Mark complete' }).click();
		// ConfirmDialog opens — click confirm to execute.
		await page.getByRole('dialog').getByRole('button', { name: 'Mark complete' }).click();
		// Toast confirms.
		await expect(page.getByText('Goal marked complete.')).toBeVisible();
		// The goal leaves Active and appears under Completed with a ✓.
		await expect(page.getByRole('main').getByText('Late Goal')).toHaveCount(1);
		const completedSection = page.getByRole('main').locator('section', { hasText: 'Completed' });
		await expect(completedSection.getByText('Late Goal')).toBeVisible();
	});

	test('empty state shows the create-first-goal prompt', async ({ onboardedPage: page }) => {
		await page.getByRole('link', { name: 'Goals', exact: true }).click();
		// goals/+page.svelte:53-55: "No active goals." + "Create your first goal".
		await expect(page.getByText('No active goals.')).toBeVisible();
		await expect(page.getByText('Create your first goal')).toBeVisible();
	});

	test('target date is required; missing it blocks creation', async ({ onboardedPage: page }) => {
		await page.getByRole('link', { name: 'Goals', exact: true }).click();
		await page.getByRole('button', { name: '+ Add goal' }).click();
		const modal = page.getByRole('dialog');
		await modal.getByLabel('Name').fill('No Date');
		await modal.getByLabel('Target amount').fill('1m');
		// Leave target date empty.
		await modal.getByRole('button', { name: 'Create' }).click();
		// GoalForm.svelte:40 → validation_target_date_required.
		await expect(modal.getByText('Target date is required')).toBeVisible();
	});

	test('delete a goal via the hover-revealed Delete + confirm dialog', async ({ onboardedPage: page }) => {
		// Goals page now exposes a Delete affordance on each active card
		// (goals/+page.svelte) gated by ConfirmDialog — previously the only way
		// to remove a goal was the store API (no UI).
		await createGoal(page, 'Delete Me', '1m', '2027-12-31');
		const card = page.getByRole('main').locator('.goal-item', { hasText: 'Delete Me' });
		// Delete lives in the row's overflow menu (persistent kebab).
		await card.getByRole('button', { name: 'Actions: Delete Me' }).click();
		await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
		// ConfirmDialog (role=dialog after the a11y fix) → confirm.
		const confirm = page.getByRole('dialog');
		await expect(confirm.getByText('Delete goal?')).toBeVisible();
		await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
		await expect(page.getByText('Goal deleted.')).toBeVisible();
		// Goal removed from the active list.
		await expect(page.getByRole('main').getByText('Delete Me')).toHaveCount(0);
	});

	test('cancelling goal delete then deleting again reopens the dialog', async ({ onboardedPage: page }) => {
		// Regression guard: the dialog's internal Cancel must reset the page's
		// confirmDelete state (via ConfirmDialog onclose), or the one-way
		// `open={confirmDelete !== null}` prop never flips again and a second
		// delete click stays closed until reload.
		await createGoal(page, 'Cancel Delete', '1m', '2027-12-31');
		const card = page.getByRole('main').locator('.goal-item', { hasText: 'Cancel Delete' });
		await card.getByRole('button', { name: 'Actions: Cancel Delete' }).click();
		await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
		await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
		await expect(page.getByRole('dialog')).toHaveCount(0);
		// Delete again — the dialog must reopen for the same goal.
		await card.getByRole('button', { name: 'Actions: Cancel Delete' }).click();
		await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
		await expect(page.getByRole('dialog').getByText('Delete goal?')).toBeVisible();
	});

	test('goal name is plain text; Edit lives in the row context menu', async ({ onboardedPage: page }) => {
		// The goal name must not be an edit trigger — content-click never
		// mutates (accounts pattern). Edit is a menuitem in the row's
		// ContextMenu (goals/+page.svelte).
		await createGoal(page, 'Menu Goal', '1m', '2027-12-31');
		const card = page.getByRole('main').locator('.goal-item', { hasText: 'Menu Goal' });
		// No button whose accessible name is the goal name.
		await expect(page.getByRole('main').getByRole('button', { name: 'Menu Goal', exact: true })).toHaveCount(0);
		// Clicking the visible name must not open the edit form.
		await card.getByText('Menu Goal').click();
		await expect(page.getByRole('dialog')).toBeHidden();
		// Edit is the first item in the row's overflow menu.
		await card.getByRole('button', { name: 'Actions: Menu Goal' }).click();
		await expect(page.getByRole('menuitem').first()).toHaveAccessibleName('Edit');
		await page.getByRole('menuitem', { name: 'Edit' }).click();
		await expect(page.getByRole('dialog').getByRole('heading', { name: 'Edit goal' })).toBeVisible();
	});

	test('Mark complete is available on any active goal (not only overdue)', async ({ onboardedPage: page }) => {
		// goals/+page.svelte now surfaces Mark complete on all active cards
		// (hover-revealed), not just in the overdue panel — so an on-track goal
		// can be completed manually. No auto-complete at 100% by design.
		await createGoal(page, 'Finishable', '1m', '2027-12-31');
		const card = page.getByRole('main').locator('.goal-item', { hasText: 'Finishable' });
		await card.getByRole('button', { name: 'Actions: Finishable' }).click();
		await page.getByRole('menuitem', { name: 'Mark complete' }).click();
		// ConfirmDialog opens — click confirm to execute.
		await page.getByRole('dialog').getByRole('button', { name: 'Mark complete' }).click();
		await expect(page.getByText('Goal marked complete.')).toBeVisible();
		// Moves to the Completed section.
		const completedSection = page.getByRole('main').locator('section', { hasText: 'Completed' });
		await expect(completedSection.getByText('Finishable')).toBeVisible();
	});
});
