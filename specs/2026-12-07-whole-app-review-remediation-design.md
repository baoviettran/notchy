# Whole-App Review Remediation — Design

**Serves:** STORY-041 (also STORY-016, STORY-021, STORY-026, STORY-028, STORY-031, STORY-033, STORY-011, STORY-042)

**Date:** 2026-12-07 · **Status:** approved for planning (owner: "làm story và plan để fix hết")

## 1. Evidence

A whole-app engineering review ran on `feat/spending-forecast` at `83bdf20` (2026-12-07):

- Baseline: `vitest run` 160 files / 1493 tests green; `svelte-check` 0 errors, 3 warnings.
- A read-only scout swept Rust domains, both adapters and the Svelte UI. Every finding kept
  below was re-opened and confirmed in source by the orchestrator. File:line anchors are in §3.

## 2. Decisions (locked)

1. **"Today" is the user's local civil date, everywhere.** UI defaults, browser repos and Rust
   domains (`civil_date::today_iso`, `current_year_month`, the `now[..10]` slices) all derive the
   date from the local clock. UTC instants (`created_at`, `updated_at`, `now_iso_utc`) stay UTC.
   Reason: the primary audience is UTC+7; UTC dates are wrong 00:00–06:59 local every day.
2. **Report month windows use the local month** on both adapters (follows from 1).
3. **Dashboard month flow = Reports overview `net_cash_flow`** for the local month
   (`total_income − total_expense`, refunds net against expense, adjustments excluded). This
   replaces the 500-row JS sum. Behaviour change: a refund now raises the month flow, matching
   the Reports screen.
4. **The transactions store owns the delete-undo toast.** Pages pass an `onRestored` callback to
   refresh their own view; they never show a second toast.
5. **A suggested tag is applied once per payee.** Clearing the tag sticks until the payee changes.
6. **Rust is canonical for parity.** Browser repos change to match Rust, except where Rust itself
   is wrong (goal velocity, NFC search, bucket error codes), in which case Rust is fixed and the
   browser matches the fixed behaviour.
7. **Unknown enum strings in a row are an error, not a default.**
8. New user-visible strings go through Paraglide in both `en` and `vi`.

## 3. Findings → fixes

| # | Finding (confirmed) | Fix | Plan |
|---|---|---|---|
| F1 | UTC "today": `date.ts:45`, `TransactionForm.svelte:106,197,364,400,507`, `quick-add/+page.svelte:56`, `DatePicker.svelte:70`, `transactions/+page.svelte:68`, `transactions/[id]/+page.svelte:33`, `onboarding/+page.svelte:116`, `AccountForm.svelte:58`, `FrequentTransactions.svelte:36,68`, `debts/+page.svelte:66`, `accounts.ts:48,99`, `transactions.ts:316`, `debts.ts:65`, `tx-transform.ts:21`; Rust `civil_date.rs:52-69`, `accounts.rs:237`, `reconciliations.rs:94`, `debts.rs:136` | Decision 1 | local-calendar |
| F2 | `formatDate` parses a date-only string as UTC midnight then formats local (`date.ts:15`); `formatMonth*` build `Date.UTC` then format local (`date.ts:28,40`) | Format with `timeZone: 'UTC'` | local-calendar |
| F3 | Rust goal velocity always `InsufficientData`: `created_at.split('-')` breaks on `…T10:00:00Z` (`goals.rs:91`). Browser twin parses with `Date` (`goals.ts:136`), so month counts depend on the device zone | Parse the `YYYY-MM-DD` prefix; one string-date algorithm on both sides | local-calendar |
| F4 | Month flow sums ≤500 rows in JS (`transactions.svelte.ts:70`) | Decision 3 | local-calendar |
| F5 | Two undo toasts per delete (`transactions/+page.svelte:164` + `transactions.svelte.ts:100`) | Decision 4 | local-calendar |
| F6 | `$effect` re-applies suggested tag after the user clears it (`TransactionForm.svelte:184`) | Decision 5 | local-calendar |
| F7 | DatePicker hardcodes `WEEKDAYS` (English) and `dd/mm/yyyy` (wrong for `en`) (`DatePicker.svelte:37,243`); quick-add `aria-label="Escape key"` (`quick-add/+page.svelte:448`) | Intl weekday names; Paraglide strings | local-calendar |
| F8 | Stacked category series: Rust sorts tags by total desc (`reports.rs:478`), browser does not (`reports.ts:253`) | Sort desc, tiebreak `tag_id` asc, both sides | parity |
| F9 | Search: browser NFC-normalises the needle (`transactions.ts:327`), Rust does not (`transactions.rs:62`) | Rust normalises to NFC too (`unicode-normalization`) | parity |
| F10 | `delete_tag` validates before `run_idempotent` (`categories.rs:336`): a retried committed delete returns `InvalidInput` | Move checks inside the idempotent closure | parity |
| F11 | `delete_bucket` returns `InvalidInput` (`categories.rs:163,177`); browser throws `bucket_has_tags` / `bucket_has_transactions` | New Rust `ErrorCode` variants with the same snake_case codes | parity |
| F12 | Browser `writeOff` accepts non-loan accounts and any amount, and throws `account_not_found` (`debts.ts:53`); Rust rejects with `InvalidInput` (`debts.rs:104-118`) | Browser mirrors Rust guards and codes | parity |
| F13 | Rust maps unknown `kind` to `Expense` (`transactions.rs:30`) | Return a conversion error | parity |
| F14 | Browser net-worth series: one balance query per account per month (`reports.ts:331`); Rust uses one `net_worth_as_of` per month | Port `net_worth_as_of` SQL to the browser | parity |
| F15 | Personal CSV exports in repo root are not git-ignored | Ignore `/*.csv` | hygiene |
| F16 | `tauri-plugin-log = "2.0.0-rc"` beside stable plugins (`Cargo.toml`) | Pin stable `2` | hygiene |
| F17 | Both clients `implements` the shared port interfaces, but only `ToBudgetBreakdown` is type-locked to its Rust-generated DTO (`native/client.ts:250-268`); every other hand-written DTO can drift from the Rust shape with `pnpm check` green | Mutual-assignability guard per DTO pair, kept complete by a test | hygiene |
| F18 | 3 `svelte-check` warnings (`@apply` in `quick-add/+page.svelte` `<style>`) | `<style lang="postcss">` | hygiene |

## 4. Rejected review items (with reason)

- **Query batching for trend/YoY/category/stacked, budgets rollover, goals, debts, forecast
  link lookups, forecast read+evaluate double load.** Native runs each whole loop inside one
  executor job against in-process SQLite, so there are no per-query round trips; loop sizes are
  12–366 indexed lookups. No measured slowness exists, so there is no story. Only F14 is kept
  because it is a parity defect as well as accounts×months full scans in wasm.
- **New indexes** (`transfer_account_id`, `(deleted_at,date)`). Balance queries use an `OR`
  predicate an index cannot serve; a migration bumps the schema version and every import
  literal (CLAUDE.md gotcha) for no measured gain.
- **Merging `parseAmount` into the exact draft parser.** VND/USD amounts stay far below 2^53;
  STORY-005 is shipped and tested.
- **Splitting TransactionForm / ForecastSettings / quick-add.** No behaviour goal; F1/F6 extract
  the logic that held bugs. Revisit if a future story touches those files.
- **`createTauriDb` "dead code"** — intentionally reachable from E2E/unit backup tests.
- **Executor `yield_now` spin, streaming backup hash** — bounded queue is rarely full; personal
  databases are a few MB.

## 5. Sequencing

The local-calendar plan changes `civil_date::today_iso`, which the forecast commands call. `spending-forecast` merged to `main` in `db8730b`; branch from `main` at or after that commit.
Order: local-calendar → parity → hygiene. Each plan ships independently.
