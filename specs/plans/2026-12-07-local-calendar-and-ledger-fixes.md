# Local Calendar and Ledger Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Serves:** STORY-016 (also STORY-011, STORY-021, STORY-026, STORY-028, STORY-033)

**Goal:** Every "today", month window and displayed date follows the user's local calendar, and the confirmed ledger UI defects F1–F7 are fixed.

**Architecture:** One TS helper (`todayIso`, now local) and one Rust helper (`civil_date::today_iso`, now local via chrono) become the only sources of "today"; every UTC slice is routed through them. Display formatting reads date-only strings as civil dates (`timeZone: 'UTC'`). The remaining fixes are local to their store/component.

**Tech Stack:** SvelteKit 5 runes, Vitest (+ jsdom), Rust/rusqlite/chrono, Paraglide 1.11.8.

**Spec:** `specs/2026-12-07-whole-app-review-remediation-design.md` §2 decisions 1–5, 8; §3 F1–F7.

## Global Constraints

- Branch from `main` at or after `db8730b` (spending-forecast merged, spec §5). Do not stage the root `*.csv`, `docs/`, or generated `src/lib/paraglide/`.
- TDD: each test is seen failing before the fix. Before each commit: `pnpm test`, `pnpm check`; for Rust tasks also `cargo test --manifest-path src-tauri/Cargo.toml` (report a nonzero executed-test count).
- Timezone tests set `process.env.TZ` inside the test file (`beforeAll` set, `afterAll` restore). Node re-reads TZ on assignment. Never rely on the machine's zone.
- Amounts stay integers. Svelte 5 runes only. New strings in both `messages/en.json` and `messages/vi.json`, then `pnpm exec paraglide-js compile --project ./project.inlang --outdir ./src/lib/paraglide`.
- Adapter parity: any SQL or predicate change on one adapter is mirrored on the other in the same task.

## Review Focus

- Entry at 00:30 local in UTC+7 defaults to today's local date in TransactionForm, quick-add and DatePicker "today" highlight — pinned in Task 1.
- A user in a negative-offset zone sees `2026-01-01` rendered as 01/01/2026, not 31/12/2025 — pinned in Task 3.
- A goal created more than 3 months ago gets a non-`insufficient_data` status on desktop — pinned in Task 4.
- A goal created at 23:30 UTC on the last day of a month counts months from its stored date prefix on both adapters (no `Date` parsing) — pinned in Task 4.
- Undo after a single delete restores the row and refreshes the paged list, with exactly one toast — pinned in Task 6.

---

### Task 1: Local "today" in the frontend

**Files:**
- Modify: `src/lib/utils/date.ts:43-47` (`todayIso` → local; reuse `localDateKey`)
- Modify: `src/lib/logic/tx-transform.ts:17-29` (`monthDateRange` → local month)
- Modify (replace every `new Date().toISOString().split('T')[0]` / `.slice(0, 10)` meaning "today" with `todayIso()`): `src/lib/components/forms/TransactionForm.svelte:106,197,364,400,507`, `src/routes/quick-add/+page.svelte:56`, `src/lib/components/primitives/DatePicker.svelte:70`, `src/routes/transactions/+page.svelte:68`, `src/routes/transactions/[id]/+page.svelte:33`, `src/routes/onboarding/+page.svelte:116`, `src/lib/components/forms/AccountForm.svelte:58`, `src/lib/components/sections/FrequentTransactions.svelte:36,68` (thirty-days-ago = `todayIso(new Date(Date.now() - 30 * 86_400_000))`), `src/routes/debts/+page.svelte:66`, `src/routes/settings/backup/+page.svelte:118`, `src/lib/db/browser/repos/accounts.ts:48,99`, `src/lib/db/browser/repos/transactions.ts:316`, `src/lib/db/browser/repos/debts.ts:65`, and the browser reconciliation repo's `today` if it slices `now`.
- Leave alone: `drafts.ts:130` (validation round-trip, zone-independent), `automatic-backup*.ts` (already local), `transactions/+page.svelte:115` (UTC arithmetic on a civil date, correct).
- Test: `src/tests/unit/schedules/today-iso.test.ts`, `src/tests/unit/logic/tx-transform.test.ts`, `src/tests/unit/components/DatePicker.test.ts`

**Interfaces:**
- Produces: `todayIso(at?: Date): string` — local `YYYY-MM-DD`; `monthDateRange(now: Date)` — local month bounds. `localMonthKey(at?: Date): string` (`YYYY-MM`, local) added to `date.ts` for Task 5.

- [x] **Step 1: Write the failing tests**

In `today-iso.test.ts`, with `process.env.TZ = 'Asia/Ho_Chi_Minh'`:
```ts
expect(todayIso(new Date('2026-12-06T17:30:00Z'))).toBe('2026-12-07'); // 00:30 local
expect(todayIso(new Date('2026-12-07T16:59:00Z'))).toBe('2026-12-07'); // 23:59 local
expect(localMonthKey(new Date('2026-11-30T17:00:00Z'))).toBe('2026-12');
```
Replace the existing UTC expectations (`2026-10-03T23:30:00Z` → now `'2026-10-04'`). In `tx-transform.test.ts`, same zone: `monthDateRange(new Date('2026-11-30T17:30:00Z'))` → `{ dateFrom: '2026-12-01', dateTo: '2026-12-31' }`; update the existing `+08:00` case to the local expectation. In `DatePicker.test.ts`: with fake timers at `2026-12-06T17:30:00Z` and TZ Asia/Ho_Chi_Minh, the day button for 7 carries the today marker.

Add `src/tests/unit/no-utc-today.test.ts`: reads every `src/**/*.{ts,svelte}` outside `src/tests` and `src/lib/paraglide`, and asserts none matches `/new Date\(\)\.toISOString\(\)\.(split\('T'\)\[0\]|slice\(0, ?10\))/`.

- [x] **Step 2: Run tests to verify they fail**

Run: `pnpm vitest run src/tests/unit/schedules/today-iso.test.ts src/tests/unit/logic/tx-transform.test.ts src/tests/unit/components/DatePicker.test.ts src/tests/unit/no-utc-today.test.ts`
Expected: FAIL — UTC dates (`2026-12-06`), `localMonthKey` not exported, guard lists the call sites.

- [x] **Step 3: Implement**

`todayIso` returns `localDateKey(at)`; update its doc comment to say local. `monthDateRange` uses `getFullYear/getMonth` and `new Date(year, month + 1, 0).getDate()`; update the file header comment. Replace every listed call site with `todayIso()` imported from `$lib/utils/date`.

- [x] **Step 4: Run tests to verify they pass**

Run: `pnpm test && pnpm check`
Expected: all green, 0 errors.

- [x] **Step 5: Commit**

```bash
git add src/lib src/routes src/tests/unit
git commit -m "fix(dates): use the local calendar day for every frontend today"
```

### Task 2: Local "today" in Rust

**Files:**
- Modify: `src-tauri/src/database/domains/civil_date.rs:50-69`
- Modify: `src-tauri/src/database/domains/accounts.rs:237`, `src-tauri/src/database/domains/reconciliations.rs:94`, `src-tauri/src/database/domains/debts.rs:136` (replace `now[..10]` with `civil_date::today_iso()`)
- Test: inline `#[cfg(test)]` module in `civil_date.rs:88`

**Interfaces:**
- Produces: `pub fn today_iso_at(now: chrono::DateTime<chrono::FixedOffset>) -> String`, `pub fn year_month_at(now: chrono::DateTime<chrono::FixedOffset>) -> (i32, u32)`; `today_iso()` / `current_year_month()` keep their signatures and call these with `chrono::Local::now().fixed_offset()`. Reports (`reports.rs:227,375,433,557`) therefore switch to the local month with no edit.

- [x] **Step 1: Write the failing tests**

```rust
#[test]
fn today_is_the_local_civil_date() {
    let at = chrono::DateTime::parse_from_rfc3339("2026-12-07T00:30:00+07:00").unwrap();
    assert_eq!(today_iso_at(at), "2026-12-07");
    assert_eq!(year_month_at(chrono::DateTime::parse_from_rfc3339("2026-12-01T00:10:00+07:00").unwrap()), (2026, 12));
}
```
Add a grep-style test in `src-tauri/tests/` is not needed; instead assert in the same module that `include_str!("debts.rs")`, `include_str!("reconciliations.rs")` and `include_str!("accounts.rs")` contain no `now[..10]`.

- [x] **Step 2: Run to verify it fails**

Run: `cargo test --manifest-path src-tauri/Cargo.toml civil_date`
Expected: compile error (`today_iso_at` not found) — a valid red.

- [x] **Step 3: Implement**

`today_iso_at` = `now.format("%Y-%m-%d")`; `year_month_at` = `(now.year(), now.month())`. Delete `days_since_epoch` if unused. Update doc comments from "UTC" to "local". Replace the three `now[..10]` slices.

- [x] **Step 4: Run tests**

Run: `cargo test --manifest-path src-tauri/Cargo.toml` then `pnpm test`
Expected: all pass. If a Rust test hard-codes a UTC "today" assumption, fix the test to inject a date, not the code.

- [x] **Step 5: Commit**

```bash
git add src-tauri/src/database/domains
git commit -m "fix(dates): derive native today and report months from the local clock"
```

### Task 3: Display date-only values without a zone shift

**Files:**
- Modify: `src/lib/utils/date.ts:9-41` (`formatDate`, `formatMonth`, `formatMonthShort`)
- Test: `src/tests/unit/date.test.ts`

- [x] **Step 1: Write the failing test**

With `process.env.TZ = 'America/Los_Angeles'`:
```ts
expect(formatDate('2026-01-01', 'vi')).toBe('01/01/2026');
expect(formatMonth('2026-01', 'en')).toBe('January 2026');
expect(formatMonthShort('2026-01', 'en')).toBe('Jan 2026');
```

- [x] **Step 2: Run to verify it fails**

Run: `pnpm vitest run src/tests/unit/date.test.ts`
Expected: FAIL — `31/12/2025`, `December 2025`.

- [x] **Step 3: Implement**

Add `timeZone: 'UTC'` to all three `Intl.DateTimeFormat` option objects; `formatDate` builds its instant with `Date.UTC(y, m - 1, d)` from the split string.

- [x] **Step 4: Run tests**

Run: `pnpm test`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add src/lib/utils/date.ts src/tests/unit/date.test.ts
git commit -m "fix(dates): format date-only values as civil dates in every zone"
```

### Task 4: Goal pace works on desktop and matches the browser

**Files:**
- Modify: `src-tauri/src/database/domains/goals.rs:58,80-127`
- Modify: `src/lib/db/browser/repos/goals.ts:129,134-158`
- Test: inline `#[cfg(test)] mod tests` in `goals.rs`; `src/tests/unit/goals.test.ts`

**Interfaces:**
- Produces (Rust): `fn compute_velocity_status(goal: &GoalWithProgress, current: i64, today: &str) -> VelocityStatus`; `enrich_goal` passes `&civil_date::today_iso()`.
- Produces (TS): `export function computeVelocityStatus(goal: Goal, current: number, today: string): VelocityStatus`.
- Algorithm (both sides, string dates only): overdue iff `target_date < today` (string compare) and `current < target_amount`; months are `(y2-y1)*12 + (m2-m1)` from the first 10 chars of each date (`created_at` is an RFC 3339 instant; take its `YYYY-MM-DD` prefix); remaining thresholds unchanged.

- [ ] **Step 1: Write the failing tests**

Shared cases (same inputs in Rust and TS), goal `{ target_amount: 12_000_000, starting_amount: 0, target_date: '2027-06-30', created_at: '2026-06-01T03:00:00Z' }`, today `'2026-12-07'` (6 months elapsed, 6 remaining):
- `current = 7_000_000` → `ahead` (pace 1 166 666 ≥ 1.2 × 833 333)
- `current = 6_000_000` → `on_track`
- `current = 1_000_000` → `behind`
- `created_at: '2026-10-01T03:00:00Z'` → `insufficient_data`
- `created_at: '2026-05-31T23:30:00Z'`, `current = 8_000_000` → `ahead` (7 months from the `2026-05` prefix on both adapters, regardless of device zone)
- `target_date: '2026-12-06'`, `current = 1` → `overdue`

- [ ] **Step 2: Run to verify failure**

Run: `cargo test --manifest-path src-tauri/Cargo.toml goals` and `pnpm vitest run src/tests/unit/goals.test.ts`
Expected: Rust returns `InsufficientData` for the first case; TS `computeVelocityStatus` not exported / wrong signature.

- [ ] **Step 3: Implement** the shared algorithm on both sides; TS caller passes `todayIso()`.

- [ ] **Step 4: Run tests**

Run: `cargo test --manifest-path src-tauri/Cargo.toml && pnpm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/database/domains/goals.rs src/lib/db/browser/repos/goals.ts src/tests/unit/goals.test.ts
git commit -m "fix(goals): compute goal pace from civil dates on both adapters"
```

### Task 5: Dashboard month flow from the overview aggregate

**Files:**
- Modify: `src/lib/stores/transactions.svelte.ts:67-78`
- Modify: `src/lib/logic/tx-transform.ts` (delete `flowSum`, `FlowItem` if no other caller remains; delete `monthDateRange` too if unused after this task) and `src/tests/unit/logic/tx-transform.test.ts` accordingly
- Test: `src/tests/unit/transactions-store.test.ts`

**Interfaces:**
- Consumes: `localMonthKey()` (Task 1); `db.reports.getOverview(month: string): Promise<OverviewReport>` (`net_cash_flow` field).

- [ ] **Step 1: Write the failing test**

Seed (real test DB via the store's test client) 501 expense rows of 1 000 and one income of 2 000 000 in the current local month, plus a refund of 500: `await transactions.loadMonthFlow(); expect(transactions.monthFlow).toBe(2_000_000 - 501_000 + 500)`.

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm vitest run src/tests/unit/transactions-store.test.ts`
Expected: FAIL — value reflects only 500 rows and ignores the refund.

- [ ] **Step 3: Implement**: `this.monthFlow = (await db.reports.getOverview(localMonthKey())).net_cash_flow`, keeping the epoch guard and the `catch → null`.

- [ ] **Step 4: Run tests**

Run: `pnpm test && pnpm check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/stores/transactions.svelte.ts src/lib/logic/tx-transform.ts src/tests/unit
git commit -m "fix(dashboard): compute month flow from the overview aggregate"
```

### Task 6: One undo toast per delete

**Files:**
- Modify: `src/lib/stores/transactions.svelte.ts:93-112`
- Modify: `src/routes/transactions/+page.svelte:161-173`
- Test: `src/tests/unit/transactions-store.test.ts`

**Interfaces:**
- Produces: `delete(id: string, options?: { onRestored?: () => void | Promise<void> }): Promise<void>` — after restore it calls `this.load()`, then `options.onRestored`, then shows the restored toast.

- [ ] **Step 1: Write the failing test**

```ts
const onRestored = vi.fn();
const show = vi.spyOn(toast, 'show');
await transactions.delete('tx1', { onRestored });
expect(show).toHaveBeenCalledTimes(1);
await toast.current!.onaction!();
expect(onRestored).toHaveBeenCalledOnce();
expect(await getDb().transactions.get('tx1')).not.toBeNull();
```

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm vitest run src/tests/unit/transactions-store.test.ts`
Expected: FAIL — `onRestored` never called.

- [ ] **Step 3: Implement** the option; in the page, delete the `toast.show(...)` block and call `transactions.delete(id, { onRestored: loadPage })`.

- [ ] **Step 4: Run tests**

Run: `pnpm test && pnpm check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/stores/transactions.svelte.ts src/routes/transactions/+page.svelte src/tests/unit/transactions-store.test.ts
git commit -m "fix(transactions): show a single undo toast for a deleted row"
```

### Task 7: A cleared suggested tag stays cleared

**Files:**
- Modify: `src/lib/components/forms/TransactionForm.svelte:180-186`
- Test: `src/tests/unit/components/TransactionForm.test.ts`

- [ ] **Step 1: Write the failing test**

With a rule mapping payee `Highlands` → tag `tag_food`: type payee `Highlands` → tag select shows `tag_food`; clear the tag → it stays empty after a tick; change payee to `Grab` (rule → `tag_transport`) → tag shows `tag_transport`.

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm vitest run src/tests/unit/components/TransactionForm.test.ts`
Expected: FAIL — tag re-populates with `tag_food`.

- [ ] **Step 3: Implement**: track `let appliedSuggestionFor = $state<string | null>(null)`; the effect applies `suggestedTag` only when `!tagId && payee !== appliedSuggestionFor`, then sets `appliedSuggestionFor = payee`.

- [ ] **Step 4: Run tests**

Run: `pnpm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/components/forms/TransactionForm.svelte src/tests/unit/components/TransactionForm.test.ts
git commit -m "fix(transactions): keep a cleared suggested tag cleared"
```

### Task 8: Localise DatePicker and the quick-add Escape hint

**Files:**
- Modify: `src/lib/components/primitives/DatePicker.svelte:37,243,266`
- Modify: `src/routes/quick-add/+page.svelte:448`
- Modify: `messages/en.json`, `messages/vi.json`
- Test: `src/tests/unit/components/DatePicker.test.ts`, `src/tests/unit/components/QuickAddPage.test.ts`

**Interfaces:**
- New keys: `datepicker_format_hint` (en `mm/dd/yyyy`, vi `dd/mm/yyyy`); `quick_add_escape_key_label` (en `Escape key`, vi `Phím Escape`).
- Weekday headers: `$derived` list of 7 `Intl.DateTimeFormat(localeTag, { weekday: 'narrow', timeZone: 'UTC' })` names for 2024-01-01 (a Monday) … 2024-01-07.

- [ ] **Step 1: Write the failing tests**

DatePicker with `settings.locale = 'vi'`: first header is `T2`-style vi narrow name (assert equals `new Intl.DateTimeFormat('vi-VN', { weekday: 'narrow', timeZone: 'UTC' }).format(Date.UTC(2024,0,1))`) and hint text `dd/mm/yyyy`; with `en`: hint `mm/dd/yyyy`. QuickAddPage with vi: `getByRole('img', { name: 'Phím Escape' })`.

- [ ] **Step 2: Run to verify failure**

Run: `pnpm vitest run src/tests/unit/components/DatePicker.test.ts src/tests/unit/components/QuickAddPage.test.ts`
Expected: FAIL — `Mo`, `dd/mm/yyyy` under en, `Escape key` under vi.

- [ ] **Step 3: Implement**; add keys to both catalogs; run the Paraglide compile command.

- [ ] **Step 4: Run tests**

Run: `pnpm test && pnpm check`
Expected: PASS, i18n parity test green.

- [ ] **Step 5: Commit**

```bash
git add src/lib/components/primitives/DatePicker.svelte src/routes/quick-add/+page.svelte messages src/tests/unit/components
git commit -m "fix(i18n): localise date picker weekdays, format hint and escape label"
```

## Self-Review Notes

- Spec F1→T1/T2, F2→T3, F3→T4, F4→T5, F5→T6, F6→T7, F7→T8. Decision 2 (local report months) lands through T2 (Rust) — the browser already uses local months.
- Browser goal balance already uses `getBalance` (as of today); no change needed there.
