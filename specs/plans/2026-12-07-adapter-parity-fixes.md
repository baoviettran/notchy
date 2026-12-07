# Adapter Parity Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Serves:** STORY-041 (also STORY-031)

**Goal:** The desktop (Rust) and web (sql.js) adapters return the same ordering, search hits, net worth, idempotent replays and error codes for the same ledger (spec F8–F14).

**Architecture:** Rust stays canonical. Where Rust is right, the browser repo is changed to match it. Where Rust is wrong (search normalisation, bucket error codes, unknown kinds), Rust is fixed first and the browser is checked against the fix. Each task adds the same fixture to both suites.

**Tech Stack:** Rust/rusqlite, ts-rs bindings (`pnpm generate:db-contracts`), TypeScript, Vitest with real SQLite (`createTestDb`).

**Spec:** `specs/2026-12-07-whole-app-review-remediation-design.md` §2 decisions 6–7; §3 F8–F14.

## Global Constraints

- Execute after `2026-12-07-local-calendar-and-ledger-fixes` (both touch reports and dates). Do not stage the root `*.csv`, `docs/`, or generated Paraglide output.
- TDD with real SQLite on both sides; no DB mocks (`src/tests/CLAUDE.md`). Before each commit: `pnpm test`, `pnpm check`, `cargo test --manifest-path src-tauri/Cargo.toml` with a nonzero executed count.
- Parity rule (CLAUDE.md): Rust query and browser query carry the identical `ORDER BY` and predicate.
- Adding an `ErrorCode` variant means: enum, `ErrorCode::ALL`, `as_str`, `pnpm generate:db-contracts`, `pnpm check:db-contracts` clean, and an entry in `src/lib/utils/rust-error-messages.ts`.
- No new migration and no schema-version bump in this plan.

## Review Focus

- A Vietnamese payee typed with a decomposed IME (NFD) is found by an NFC search on both adapters — pinned in Task 3.
- Retrying a committed tag delete with the same operation id replays success instead of erroring — pinned in Task 4.
- Net worth with a deleted account and a transfer into it equals the native figure — pinned in Task 2.
- Deleting a bucket that still has tags shows the specific "bucket has tags" message on desktop — pinned in Task 5.
- A write-off on a checking account is rejected on the web build exactly as on desktop — pinned in Task 6.

---

### Task 1: Same stacked-category order on both adapters

**Files:**
- Modify: `src-tauri/src/database/domains/reports.rs:478` (add tiebreak)
- Modify: `src/lib/db/browser/repos/reports.ts:253`
- Test: `src-tauri/tests/domain_reports_export.rs`, `src/tests/unit/reports.test.ts`

**Interfaces:**
- Order: `total` descending, then `tag_id` ascending with `None`/`null` first.

- [x] **Step 1: Write the failing tests**

Fixture (current local month): expenses tag A 100, tag B 300, tag C 300, untagged 50. Expect `tags.map(t => t.tagId)` = `[B, C, A, null]` when `B < C` lexically (use ids `tag_b`, `tag_c`, `tag_a`). Same assertion in Rust on `StackedTag.tag_id`.

- [x] **Step 2: Run to verify failure**

Run: `pnpm vitest run src/tests/unit/reports.test.ts` and `cargo test --manifest-path src-tauri/Cargo.toml --test domain_reports_export`
Expected: TS FAIL (insertion order); Rust may pass or fail on the B/C tie — either is fine; the TS red is required.

- [x] **Step 3: Implement** the shared comparator on both sides.

- [x] **Step 4: Run tests** — both commands PASS.

- [x] **Step 5: Commit**

```bash
git add src-tauri/src/database/domains/reports.rs src/lib/db/browser/repos/reports.ts src-tauri/tests/domain_reports_export.rs src/tests/unit/reports.test.ts
git commit -m "fix(reports): order stacked category tags identically on both adapters"
```

### Task 2: Browser net-worth series uses the native query

**Files:**
- Modify: `src/lib/db/browser/repos/reports.ts:323-350`
- Test: `src/tests/unit/reports.test.ts`

**Interfaces:**
- Produces: `netWorthAsOf(db: DatabaseService, asOf: string): Promise<number>` in `src/lib/db/browser/repos/reports.ts`, SQL copied verbatim from `src-tauri/src/database/domains/balance.rs:45-62` (`net_worth_as_of`). `getNetWorthSeries` drops the `SELECT id FROM accounts` loop and calls it once per month.

- [x] **Step 1: Write the failing test**

Fixture: live accounts L1, L2; account D soft-deleted (`deleted_at` set). Rows dated in the previous month: income 1 000 000 to L1; transfer 200 000 L1→L2; transfer 300 000 L1→D; expense 50 000 on D. Expect the previous month's `netWorth` = `1_000_000 - 300_000` = `700_000` (the L1→L2 transfer nets to zero; D's own rows are excluded; the transfer out of L1 still counts). Also spy `db.query` and assert `calls ≤ months`.

- [x] **Step 2: Run to verify failure**

Run: `pnpm vitest run src/tests/unit/reports.test.ts`
Expected: FAIL — D is included (`950_000`) and the query count is accounts × months.

- [x] **Step 3: Implement** `netWorthAsOf` and rewire the series.

- [x] **Step 4: Run tests** — `pnpm test` PASS.

- [x] **Step 5: Commit**

```bash
git add src/lib/db/browser/repos/reports.ts src/tests/unit/reports.test.ts
git commit -m "fix(reports): compute browser net worth with the native live-account query"
```

### Task 3: NFC-normalised search on desktop

**Files:**
- Modify: `src-tauri/Cargo.toml` (add `unicode-normalization = "0.1"`), `src-tauri/src/database/domains/transactions.rs:61-73`
- Test: `src-tauri/tests/domain_accounts_transactions.rs`, `src/tests/unit/transactions.test.ts`

**Interfaces:**
- `escape_like` normalises its input with `UnicodeNormalization::nfc()` before escaping, matching `escapeLike` in `src/lib/db/browser/repos/transactions.ts:326`.

- [x] **Step 1: Write the failing tests**

Store payee `"Cà phê"` (NFC). Search with needle `"Cà phê"` (NFD) → one hit. Same fixture on both sides (the TS test pins existing behaviour).

- [x] **Step 2: Run to verify failure**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --test domain_accounts_transactions`
Expected: FAIL — zero hits.

- [x] **Step 3: Implement.**

- [x] **Step 4: Run tests** — Rust and `pnpm test` PASS.

- [x] **Step 5: Commit**

```bash
git add src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/src/database/domains/transactions.rs src-tauri/tests/domain_accounts_transactions.rs src/tests/unit/transactions.test.ts
git commit -m "fix(search): normalise desktop search text to NFC like the web build"
```

### Task 4: Idempotent replay for tag deletion

**Files:**
- Modify: `src-tauri/src/database/domains/categories.rs:329-` (`delete_tag`)
- Test: `src-tauri/tests/command_idempotency.rs` (or `domain_categories_budgets.rs` if that is where `run_idempotent` replays are tested for categories)

- [ ] **Step 1: Write the failing test**

Create tag T; `delete_tag(conn, op, T, "uncategorise")` → Ok; again with the **same** `op` → Ok (replay). Same for the merge option. A **new** op on the deleted tag → `InvalidInput`. A system tag → `InvalidInput`.

- [ ] **Step 2: Run to verify failure**

Expected: the same-op replay returns `InvalidInput`.

- [ ] **Step 3: Implement**: move the existence and `is_system` checks inside each `run_idempotent` closure (using `tx`), so a stored receipt is returned before validation.

- [ ] **Step 4: Run tests** — PASS.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/database/domains/categories.rs src-tauri/tests
git commit -m "fix(categories): replay a committed tag delete instead of rejecting it"
```

### Task 5: Specific error codes for blocked bucket deletes

**Files:**
- Modify: `src-tauri/src/database/error.rs` (variants `BucketHasTags`, `BucketHasTransactions`; `ALL`; `as_str` → `bucket_has_tags`, `bucket_has_transactions`)
- Modify: `src-tauri/src/database/domains/categories.rs:163,177`
- Regenerate: `src/lib/native/contracts.generated.ts` via `pnpm generate:db-contracts`
- Modify: `src/lib/utils/rust-error-messages.ts` (map to `m.errors_bucket_has_tags()` / `m.errors_bucket_has_transactions()`)
- Test: `src-tauri/tests/domain_categories_budgets.rs`, `src/tests/unit/rust-error-parity.test.ts` (existing exhaustiveness test turns red until the map is updated)

- [ ] **Step 1: Write the failing test**

Rust: bucket with a live tag → `delete_bucket` error code `BucketHasTags`; bucket whose tags are deleted but a live transaction still references one → `BucketHasTransactions`.

- [ ] **Step 2: Run to verify failure** — Rust returns `InvalidInput`.

- [ ] **Step 3: Implement**, regenerate contracts, add message mapping.

- [ ] **Step 4: Run tests**

Run: `cargo test --manifest-path src-tauri/Cargo.toml && pnpm check:db-contracts && pnpm test && pnpm check`
Expected: all PASS; contracts reported current.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/database src/lib/native/contracts.generated.ts src/lib/utils/rust-error-messages.ts src-tauri/tests
git commit -m "fix(categories): report why a bucket cannot be deleted on desktop"
```

### Task 6: Browser write-off validates like desktop

**Files:**
- Modify: `src/lib/db/browser/repos/debts.ts:53-`
- Test: `src/tests/unit/debts.test.ts`

**Interfaces:**
- Errors, matching `debts.rs:96-120`: missing account → `invalid_input`; non-loan account → `invalid_input`; `|amount| > 999_999_999_999` → `amount_out_of_range`.

- [ ] **Step 1: Write the failing tests** for the three cases (`rejects.toMatchObject({ code: ... })`) plus a passing `loan_to_person` write-off still creating an expense.

- [ ] **Step 2: Run to verify failure** — checking-account write-off succeeds; missing account throws `account_not_found`.

- [ ] **Step 3: Implement** the guards (reuse the `MAX_AMOUNT` value; export it from one module if forecast's copy can be shared without a cycle).

- [ ] **Step 4: Run tests** — `pnpm test` PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/db/browser/repos/debts.ts src/tests/unit/debts.test.ts
git commit -m "fix(debts): validate browser write-offs like the native adapter"
```

### Task 7: Unknown transaction kinds fail loudly

**Files:**
- Modify: `src-tauri/src/database/domains/transactions.rs:21-31` (and any sibling row mapper that defaults an enum column: check `rules.rs:42`, `accounts.rs:30`, `goals.rs` `parse_goal_type(...).unwrap_or(...)`)
- Test: `src-tauri/tests/domain_accounts_transactions.rs`

- [ ] **Step 1: Write the failing test**

Insert a transaction, then `PRAGMA ignore_check_constraints = ON; UPDATE transactions SET kind = 'bogus'`; `list_transactions` returns `Err` (code `DatabaseInvalid` or `InvalidInput` — assert it is an error, not an `Expense`).

- [ ] **Step 2: Run to verify failure** — row comes back as `Expense`.

- [ ] **Step 3: Implement**: unknown string → `rusqlite::Error::FromSqlConversionFailure(1, Type::Text, ...)`; apply the same to the sibling mappers found in the Files list.

- [ ] **Step 4: Run tests** — PASS.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/database/domains src-tauri/tests/domain_accounts_transactions.rs
git commit -m "fix(transactions): reject unknown stored kinds instead of reading them as expenses"
```

## Self-Review Notes

- F8→T1, F14→T2, F9→T3, F10→T4, F11→T5, F12→T6, F13→T7.
- If the CHECK constraint on `kind` cannot be bypassed in Task 7's fixture, write the row through a raw connection with `PRAGMA ignore_check_constraints` as shown; if SQLite still refuses, test the mapper directly via an inline `#[cfg(test)]` module with a `SELECT 'bogus', ...` row.
