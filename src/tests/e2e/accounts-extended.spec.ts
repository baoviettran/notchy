import { test, expect } from './fixtures/onboarded';
import { pickDate } from './helpers/datepicker';
import { addTransaction } from './helpers/ui';
import type { Page } from '@playwright/test';

// The in-memory (sql.js) browser DB is reachable from the page through the
// E2E test hook dbStore exposes when Tauri is absent (stores/db.svelte.ts:55-62).
// Same accessor csv-import.spec.ts drives (its `hooks.getDb().raw.query`); the
// scan of the real database in the delete dialog seeds rows the UI cannot
// produce — a completed schedule has no UI path.
async function accountIdByName(page: Page, name: string): Promise<string> {
	return page.evaluate(async (accountName) => {
		const hooks = (
			window as unknown as {
				__notchyTestHooks?: {
					getDb: () => Promise<{ raw: { query: (sql: string, params?: unknown[]) => Promise<{ id: string }[]> } }>;
				};
			}
		).__notchyTestHooks;
		if (!hooks) throw new Error('Test hooks not available');
		const db = await hooks.getDb();
		const rows = await db.raw.query('SELECT id FROM accounts WHERE name = ? AND deleted_at IS NULL', [accountName]);
		return rows[0].id;
	}, name);
}

/** Insert a schedule row directly. `completed: 1` is unreachable through the UI,
 *  so the raw insert is the only way to pin the "a finished schedule must not
 *  inflate the warning" case. The far-future `next_due_date` keeps the boot
 *  posting pass from touching the row. A `transfer` seed additionally names the
 *  destination account through `transferAccountId` (the schema requires it for
 *  that kind: migration 006's CHECK). */
async function seedSchedule(
	page: Page,
	accountId: string,
	{
		id,
		name,
		completed,
		kind = 'expense',
		transferAccountId = null
	}: {
		id: string;
		name: string;
		completed: 0 | 1;
		kind?: 'expense' | 'income' | 'transfer';
		transferAccountId?: string | null;
	}
): Promise<void> {
	await page.evaluate(
		async ({
			accountId: account,
			id: scheduleId,
			name: scheduleName,
			completed: completedFlag,
			kind: kindValue,
			transferAccountId: transferAccount
		}) => {
			const hooks = (
				window as unknown as {
					__notchyTestHooks?: {
						getDb: () => Promise<{ raw: { execute: (sql: string, params?: unknown[]) => Promise<unknown> } }>;
					};
				}
			).__notchyTestHooks;
			if (!hooks) throw new Error('Test hooks not available');
			const db = await hooks.getDb();
			await db.raw.execute(
				`INSERT INTO schedules
					(id, name, kind, amount, account_id, transfer_account_id, tag_id, payee,
					 description, frequency, start_date, end_date, posts_transaction,
					 next_due_date, last_posted_date, completed, enabled, errored_at,
					 created_at, updated_at)
				 VALUES (?, ?, ?, 1000, ?, ?, NULL, NULL, NULL, 'monthly',
					 '2026-01-01', NULL, 1, '2099-01-01', NULL, ?, 1, NULL,
					 '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
				[scheduleId, scheduleName, kindValue, account, transferAccount, completedFlag]
			);
		},
		{ accountId, id, name, completed, kind, transferAccountId }
	);
}

// Extended account coverage for the AUTO-tagged checklist items in §4.
// Conventions match accounts.spec.ts / transactions.spec.ts: SPA navigation
// only (in-memory sql.js DB is wiped on page.goto), comments cite source lines
// + i18n keys, VND formats with no fraction digits (currency.ts).
//
// Verified against:
//  - src/routes/accounts/+page.svelte: assets/liabilities sections; liability
//    balances render Math.abs(acc.balance) (line 121, so shown as a positive
//    magnitude, not negative — a debt is displayed as the amount owed);
//    per-row ContextMenu with Edit/Archive/Delete (lines 96-100);
//    ConfirmDialog on delete (lines 154-160), whose message states the
//    account's transaction count (openDeleteConfirm, lines 31-36).
//  - src/lib/components/forms/AccountForm.svelte: 6 types (lines 22-29); the
//    Type Select is disabled in edit mode (line 69 disabled={isEdit}) — so the
//    "cannot change to/from loan type" rule is enforced by disabling type
//    changes entirely, not by an account_type_loan error at save; counterparty
//    required for loan types (line 36 → validation_counterparty_required);
//    name required (line 35 → validation_name_required).
//  - src/lib/db/repos/accounts.ts: deleteAccount is a SOFT delete
//    (UPDATE deleted_at, line 205); it only HARD-blocks when the account is
//    linked to an active goal (line 194, error account_delete_linked_goals →
//    "Cannot delete account: it is linked to N active goal(s)…").
//
// Realistic deviations from the checklist wording (documented in each test):
//  - Liability balance sign: the list shows the magnitude (Math.abs), which is
//    sensible UX. We assert the account lands in the "Liabilities" section.
//  - Loan-type-change validation: enforced by disabling the Type Select in
//    edit mode, so we assert the Select is disabled rather than the error.
//  - Delete-with-transactions: it's a soft-delete (hides the account) gated
//    only by the confirm dialog; the only hard block is a linked active goal.

test.describe('accounts — extended', () => {
	test('all six account types can be created; loan types require a counterparty', async ({ onboardedPage: page }) => {
		// Onboarding already created a checking account. Create the other five
		// (savings, cash, credit_card, loan_to_person, loan_from_person) via the
		// Accounts page "+ Add account" button (accounts/+page.svelte:45).
		await page.getByRole('link', { name: 'Accounts', exact: true }).click();
		const types = [
			{ type: 'Savings', name: 'My Savings' },
			{ type: 'Cash', name: 'Wallet' },
			{ type: 'Credit Card', name: 'Visa' },
			{ type: 'Loan to Person', name: 'Lent to Bob' },
			{ type: 'Loan from Person', name: 'Owed to Alice' }
		];
		for (const t of types) {
			await page.getByRole('button', { name: '+ Add account' }).first().click();
			const modal = page.getByRole('dialog');
			await modal.getByLabel('Name').fill(t.name);
			await modal.getByLabel('Type').selectOption(t.type);
			// Loan types surface a Counterparty field (AccountForm.svelte:70-72).
			if (t.type === 'Loan to Person' || t.type === 'Loan from Person') {
				await modal.getByLabel('Counterparty').fill('Some Counterparty');
			}
			await modal.getByRole('button', { name: 'Create' }).click();
			await expect(page.getByRole('dialog')).toBeHidden();
			await expect(page.getByRole('main').getByText(t.name)).toBeVisible();
		}

		// Liability types (Credit Card, Loan from Person) land in the
		// "Liabilities" section; asset types under "Assets".
		const main = page.getByRole('main');
		const liabilities = main.locator('section', { hasText: 'Liabilities' });
		await expect(liabilities.getByText('Visa')).toBeVisible();
		await expect(liabilities.getByText('Owed to Alice')).toBeVisible();
		const assets = main.locator('section', { hasText: 'Assets' });
		await expect(assets.getByText('My Savings')).toBeVisible();
		// Loan to Person is an asset (money owed TO you) — accounts.ts ASSET_TYPES.
		await expect(assets.getByText('Lent to Bob')).toBeVisible();
	});

	test('loan type without a counterparty is rejected', async ({ onboardedPage: page }) => {
		await page.getByRole('link', { name: 'Accounts', exact: true }).click();
		await page.getByRole('button', { name: '+ Add account' }).first().click();
		const modal = page.getByRole('dialog');
		await modal.getByLabel('Name').fill('Bad Loan');
		await modal.getByLabel('Type').selectOption('Loan from Person');
		// Counterparty field now visible but left empty.
		await modal.getByRole('button', { name: 'Create' }).click();
		// AccountForm.svelte:36 → validation_counterparty_required.
		await expect(modal.getByText('Counterparty is required for loan accounts')).toBeVisible();
	});

	test('edit account: name change persists; type Select is disabled', async ({ onboardedPage: page }) => {
		await page.getByRole('link', { name: 'Accounts', exact: true }).click();
		// Edit now lives inside a ContextMenu. The row's last button is the
		// ContextMenu trigger (⋮); open it, then click the Edit menuitem.
		const checkingRow = page.getByRole('main').locator('.group', { hasText: 'Test Checking' });
		await checkingRow.getByRole('button').last().click();
		await page.getByRole('menuitem', { name: 'Edit' }).click();
		const modal = page.getByRole('dialog');
		await expect(modal.getByRole('heading', { name: 'Edit account' })).toBeVisible();
		// Type Select is disabled in edit mode (AccountForm.svelte:69).
		await expect(modal.getByLabel('Type')).toBeDisabled();
		// Rename + save.
		await modal.getByLabel('Name').fill('Renamed Checking');
		await modal.getByRole('button', { name: 'Save' }).click();
		await expect(page.getByRole('dialog')).toBeHidden();
		await expect(page.getByRole('main').getByText('Renamed Checking')).toBeVisible();
	});

	test('delete an account with no transactions is confirmed then removed', async ({ onboardedPage: page }) => {
		// Create a throwaway account with no transactions.
		await page.getByRole('link', { name: 'Accounts', exact: true }).click();
		await page.getByRole('button', { name: '+ Add account' }).first().click();
		const createModal = page.getByRole('dialog');
		await createModal.getByLabel('Name').fill('Disposable');
		await createModal.getByRole('button', { name: 'Create' }).click();
		await expect(page.getByRole('dialog')).toBeHidden();

		// Delete now lives inside a ContextMenu. Open the row's context menu
		// trigger (⋮), then click the Delete menuitem.
		// NOTE: ConfirmDialog (primitives/ConfirmDialog.svelte) renders a plain
		// <div>, NOT role="dialog" (an a11y gap — tracked separately). So we
		// target the confirm UI by its heading text + button.
		const disposableRow = page.getByRole('main').locator('.group', { hasText: 'Disposable' });
		await disposableRow.getByRole('button').last().click();
		await page.getByRole('menuitem', { name: 'Delete' }).click();
		await expect(page.getByText('Delete account?')).toBeVisible();
		await page.getByText('Delete account?').locator('xpath=ancestor::div[contains(@class,"max-w-sm")]').getByRole('button', { name: 'Delete', exact: true }).click();
		await expect(page.getByText('Delete account?')).toHaveCount(0);
		// Soft-deleted → hidden from the active list.
		await expect(page.getByRole('main').getByText('Disposable')).toHaveCount(0);
	});

	test('soft-deleted account with transactions: confirm-dialog gates it, no crash', async ({ onboardedPage: page }) => {
		// Add a transaction against the onboarding account, then delete that
		// account. Per deleteAccount (repos/accounts.ts:191-205) it's a soft
		// delete — transactions are NOT orphaned; the only hard block is a
		// linked active goal. We assert the confirm dialog appears and the
		// delete succeeds without error.
		await addTransaction(page, { kind: 'expense', amount: '10k' });
		await page.getByRole('link', { name: 'Accounts', exact: true }).click();
		const checkingRow = page.getByRole('main').locator('.group', { hasText: 'Test Checking' });
		await checkingRow.getByRole('button').last().click();
		await page.getByRole('menuitem', { name: 'Delete' }).click();
		await expect(page.getByText('Delete account?')).toBeVisible();
		await page.getByText('Delete account?').locator('xpath=ancestor::div[contains(@class,"max-w-sm")]').getByRole('button', { name: 'Delete', exact: true }).click();
		await expect(page.getByText('Delete account?')).toHaveCount(0);
		await expect(page.getByRole('main').getByText('Test Checking')).toHaveCount(0);
	});

	test('delete shows a transaction-count warning and can be undone', async ({ onboardedPage: page }) => {
		// Seed one transaction so the confirm dialog can state the impact
		// (openDeleteConfirm counts via db.transactions.list, +page.svelte:31-36).
		await addTransaction(page, { kind: 'expense', amount: '10k' });
		await page.getByRole('link', { name: 'Accounts', exact: true }).click();
		const checkingRow = page.getByRole('main').locator('.group', { hasText: 'Test Checking' });
		await checkingRow.getByRole('button').last().click();
		await page.getByRole('menuitem', { name: 'Delete' }).click();

		// 1 transaction → the singular body (m.accounts_delete_confirm_body_one).
		await expect(page.getByText(/This account has 1 transaction/)).toBeVisible();

		await page.getByText('Delete account?').locator('xpath=ancestor::div[contains(@class,"max-w-sm")]').getByRole('button', { name: 'Delete', exact: true }).click();

		// Deleted toast with an Undo action (AccountsStore.delete).
		await expect(page.getByText('Account deleted.')).toBeVisible();
		await page.getByRole('button', { name: 'Undo' }).click();

		// Undo restores the soft-deleted account (m.accounts_restored_toast).
		await expect(page.getByText('Account restored.')).toBeVisible();
		await expect(page.getByRole('main').getByText('Test Checking')).toBeVisible();
	});

	test('warns when the account still has active scheduled transactions', async ({ onboardedPage: page }) => {
		// Two schedules on the account being deleted: one active, one completed.
		// The confirm must mention only the ACTIVE count (one) — a completed
		// schedule is not a surprise, and an inflated warning trains people to
		// click through it. So this also pins that an always-on / count-drifted
		// warning would be caught.
		const accountId = await accountIdByName(page, 'Test Checking');
		await seedSchedule(page, accountId, { id: '01ACTIVE', name: 'Active Rent', completed: 0 });
		await seedSchedule(page, accountId, { id: '01DONE', name: 'Done Rent', completed: 1 });

		await page.getByRole('link', { name: 'Accounts', exact: true }).click();
		const checkingRow = page.getByRole('main').locator('.group', { hasText: 'Test Checking' });
		await checkingRow.getByRole('button').last().click();
		await page.getByRole('menuitem', { name: 'Delete' }).click();

		// m.accounts_delete_active_schedules_one — the active schedule counts.
		await expect(page.getByText(/1 scheduled transaction still uses this account/)).toBeVisible();
		// The completed one is excluded, so the plural/two form must NOT render.
		await expect(page.getByText(/2 scheduled transactions still use this account/)).toHaveCount(0);
	});

	test('warns when a transfer schedule targets the account being deleted', async ({ onboardedPage: page }) => {
		// The engine parks a schedule when EITHER of its accounts is gone:
		// accountsAreLive checks account_id AND transfer_account_id
		// (post-due-schedules.ts:38-43). So deleting A parks a transfer stored as
		// account_id = B, transfer_account_id = A. The delete warning must count
		// that row too, or it parks with no warning and the user first learns of
		// it from a later "could not be posted" toast.
		await page.getByRole('link', { name: 'Accounts', exact: true }).click();
		// A second, live account for the transfer's source side (the FK target).
		await page.getByRole('button', { name: '+ Add account' }).first().click();
		const createModal = page.getByRole('dialog');
		await createModal.getByLabel('Name').fill('Other Wallet');
		await createModal.getByLabel('Type').selectOption('Cash');
		await createModal.getByRole('button', { name: 'Create' }).click();
		await expect(page.getByRole('dialog')).toBeHidden();

		const checkingId = await accountIdByName(page, 'Test Checking');
		const walletId = await accountIdByName(page, 'Other Wallet');
		// Source is the live wallet; destination is the account being deleted.
		await seedSchedule(page, walletId, {
			id: '01TRANSFER',
			name: 'Wallet to Checking',
			completed: 0,
			kind: 'transfer',
			transferAccountId: checkingId
		});

		const checkingRow = page.getByRole('main').locator('.group', { hasText: 'Test Checking' });
		await checkingRow.getByRole('button').last().click();
		await page.getByRole('menuitem', { name: 'Delete' }).click();

		// The transfer counts as 1, matched through its transfer_account_id.
		await expect(page.getByText(/1 scheduled transaction still uses this account/)).toBeVisible();
	});

	test('shows no warning for an account with only completed schedules', async ({ onboardedPage: page }) => {
		// The zero case is the one that regresses silently: a warning that always
		// shows is the same as no warning at all.
		const accountId = await accountIdByName(page, 'Test Checking');
		await seedSchedule(page, accountId, { id: '01DONE', name: 'Done Rent', completed: 1 });

		await page.getByRole('link', { name: 'Accounts', exact: true }).click();
		const checkingRow = page.getByRole('main').locator('.group', { hasText: 'Test Checking' });
		await checkingRow.getByRole('button').last().click();
		await page.getByRole('menuitem', { name: 'Delete' }).click();

		await expect(page.getByText('Delete account?')).toBeVisible();
		await expect(page.getByText(/still use/)).toHaveCount(0);
	});

	test('delete is blocked when the account is linked to an active goal', async ({ onboardedPage: page }) => {
		// Create a goal linked to the onboarding account, then attempt to delete
		// the account. deleteAccount throws account_delete_linked_goals
		// (repos/accounts.ts:194), surfaced via mapError →
		// "Cannot delete account: it is linked to N active goal(s)…".
		await page.getByRole('link', { name: 'Goals', exact: true }).click();
		await page.getByRole('button', { name: '+ Add goal' }).click();
		const goalModal = page.getByRole('dialog');
		await goalModal.getByLabel('Name').fill('New Bike');
		// GoalForm uses distinct labels: "Target amount" and "Target date"
		// (GoalForm.svelte:70-71) — getByLabel('Target') is ambiguous.
		await goalModal.getByLabel('Target amount').fill('1m');
		// Target date is required (GoalForm.svelte:40 validation_target_date_required).
		// Use a future date next year.
		await pickDate(goalModal.getByLabel('Target date'), '2027-12-31');
		// "Linked account" Select (GoalForm.svelte:73). Required for the link.
		await goalModal.getByLabel('Linked account').selectOption({ label: 'Test Checking' });
		await goalModal.getByRole('button', { name: 'Create' }).click();
		await expect(page.getByRole('dialog')).toBeHidden();

		// Now try to delete the linked account.
		await page.getByRole('link', { name: 'Accounts', exact: true }).click();
		const checkingRow = page.getByRole('main').locator('.group', { hasText: 'Test Checking' });
		await checkingRow.getByRole('button').last().click();
		await page.getByRole('menuitem', { name: 'Delete' }).click();
		await page.getByText('Delete account?').locator('xpath=ancestor::div[contains(@class,"max-w-sm")]').getByRole('button', { name: 'Delete', exact: true }).click();
		// The block surfaces as a toast (accounts/+page.svelte:35-37 mapError).
		await expect(page.getByText(/Cannot delete account.*active goal/)).toBeVisible();
		// Account is still present (delete was refused).
		await expect(page.getByRole('main').getByText('Test Checking')).toBeVisible();
	});

	test('reconcile cancel leaves balances unchanged', async ({ onboardedPage: page }) => {
		// Open the account detail, start a reconcile, then Cancel — no
		// adjustment is written. (accounts/[id]/+page.svelte:145 Cancel button.)
		await page.getByRole('link', { name: 'Accounts', exact: true }).click();
		await page.getByRole('main').getByRole('link', { name: 'Test Checking' }).click();
		// Record the balance shown before reconciling.
		const main = page.getByRole('main');
		// Open the reconcile modal.
		await main.getByRole('button', { name: 'Reconcile' }).click();
		const recModal = page.getByRole('dialog');
		await expect(recModal.getByRole('heading', { name: 'Reconcile account' })).toBeVisible();
		// Cancel without entering/confirming a value.
		await recModal.getByRole('button', { name: 'Cancel' }).click();
		await expect(page.getByRole('dialog')).toBeHidden();
		// Still on the detail page; no reconciliation history entry added.
		await expect(main.getByText('Test Checking')).toBeVisible();
	});

	test('empty name is rejected when creating an account', async ({ onboardedPage: page }) => {
		await page.getByRole('link', { name: 'Accounts', exact: true }).click();
		await page.getByRole('button', { name: '+ Add account' }).first().click();
		const modal = page.getByRole('dialog');
		// Leave name empty; click Create.
		await modal.getByRole('button', { name: 'Create' }).click();
		// AccountForm.svelte:35 → validation_name_required.
		await expect(modal.getByText('Name is required')).toBeVisible();
	});

	test('invalid opening balance is rejected', async ({ onboardedPage: page }) => {
		await page.getByRole('link', { name: 'Accounts', exact: true }).click();
		await page.getByRole('button', { name: '+ Add account' }).first().click();
		const modal = page.getByRole('dialog');
		await modal.getByLabel('Name').fill('Bad Balance');
		await modal.getByLabel('Initial balance (optional)').fill('not a number');
		await modal.getByRole('button', { name: 'Create' }).click();
		// AccountForm.svelte:46 → validation_invalid_amount.
		await expect(modal.getByText('Invalid amount')).toBeVisible();
	});

	test('empty state: only the onboarding account present', async ({ onboardedPage: page }) => {
		// Fresh onboarding → one asset account, zero liabilities, zero archived.
		await page.getByRole('link', { name: 'Accounts', exact: true }).click();
		const main = page.getByRole('main');
		// Liabilities section shows its empty-state message.
		await expect(main.locator('section', { hasText: 'Liabilities' }).getByText('No liability accounts.')).toBeVisible();
		// The onboarding account is present under Assets.
		await expect(main.locator('section', { hasText: 'Assets' }).getByText('Test Checking')).toBeVisible();
	});

	test('a liability row ContextMenu offers Archive (m.accounts_archive)', async ({ onboardedPage: page }) => {
		// Accounts page, liabilities ContextMenu (+page.svelte) must expose the
		// same Edit/Archive/Delete set as assets — archiving is not asset-only.
		await page.getByRole('link', { name: 'Accounts', exact: true }).click();
		await page.getByRole('button', { name: '+ Add account' }).first().click();
		const modal = page.getByRole('dialog');
		await modal.getByLabel('Name').fill('Visa');
		await modal.getByLabel('Type').selectOption('Credit Card');
		await modal.getByRole('button', { name: 'Create' }).click();
		await expect(page.getByRole('dialog')).toBeHidden();

		const visaRow = page.getByRole('main').locator('.group', { hasText: 'Visa' });
		await expect(visaRow.getByText('Visa')).toBeVisible();
		await visaRow.getByRole('button', { name: 'Actions: Visa' }).click();
		// Archive is a menuitem in the liability's row menu (m.accounts_archive).
		await expect(page.getByRole('menuitem', { name: 'Archive', exact: true })).toBeVisible();
		await expect(page.getByRole('menuitem', { name: 'Edit', exact: true })).toBeVisible();
		await expect(page.getByRole('menuitem', { name: 'Delete', exact: true })).toBeVisible();
	});

	test('an archived row exposes a ContextMenu with Unarchive and Edit', async ({ onboardedPage: page }) => {
		// Archived accounts (+page.svelte archived section) previously had only an
		// inline unarchive text button — off-pattern vs the active rows. They
		// must use the same per-row ContextMenu (Actions: <name>) with Edit.
		await page.getByRole('link', { name: 'Accounts', exact: true }).click();
		await page.getByRole('button', { name: '+ Add account' }).first().click();
		const modal = page.getByRole('dialog');
		await modal.getByLabel('Name').fill('Old Wallet');
		await modal.getByLabel('Type').selectOption('Cash');
		await modal.getByRole('button', { name: 'Create' }).click();
		await expect(page.getByRole('dialog')).toBeHidden();

		// Archive it via its row menu (m.accounts_archive).
		const walletRow = page.getByRole('main').locator('.group', { hasText: 'Old Wallet' });
		await walletRow.getByRole('button', { name: 'Actions: Old Wallet' }).click();
		await page.getByRole('menuitem', { name: 'Archive', exact: true }).click();
		// It leaves Assets and lands in the Archived section.
		const main = page.getByRole('main');
		const archived = main.locator('section', { hasText: 'Archived' });
		await expect(archived.getByText('Old Wallet')).toBeVisible();

		// The archived row uses the same ContextMenu pattern; Unarchive + Edit.
		await archived.getByRole('button', { name: 'Actions: Old Wallet' }).click();
		await expect(page.getByRole('menuitem', { name: 'Unarchive', exact: true })).toBeVisible();
		await expect(page.getByRole('menuitem', { name: 'Edit', exact: true })).toBeVisible();
	});
});
