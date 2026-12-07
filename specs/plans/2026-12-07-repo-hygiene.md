# Repo Hygiene Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Serves:** STORY-042

**Goal:** Personal CSV exports can't be committed, the native log plugin is on a stable release, every hand-written DTO that crosses the native boundary is type-locked to its Rust-generated twin, and `svelte-check` is warning-free (spec F15–F18).

**Architecture:** Configuration changes plus one compile-time guard module. The guard module generalises the existing `toBudgetBreakdownIsRustShaped` pattern (`src/lib/db/native/client.ts:250-268`). A Vitest test keeps the list of guards complete.

**Tech Stack:** git, Cargo, TypeScript (`pnpm check`), Vitest.

**Spec:** `specs/2026-12-07-whole-app-review-remediation-design.md` §3 F15–F18.

## Global Constraints

- Tasks 1, 2 and 4 are configuration changes: under CLAUDE.md's TDD exceptions they are verified by command rather than a red test. This plan is the owner's approval for that exception.
- Never stage, move or delete the root CSVs or `notchy-*.sqlite`. Do not stage `docs/` or generated Paraglide output.
- Before each commit: `pnpm test` and `pnpm check`; for Task 2 also `cargo test --manifest-path src-tauri/Cargo.toml`.

## Review Focus

- A CSV that belongs to the repo (test fixtures under `src/tests/` or `static/`) is still tracked after Task 1 — pinned by Task 1 Step 2.
- A renamed field in a Rust DTO fails `pnpm check` for every DTO, not just `ToBudgetBreakdown` — pinned in Task 3.
- A new generated DTO without a guard fails the suite — pinned in Task 3.

---

### Task 1: Ignore personal CSV exports in the repo root

**Files:**
- Modify: `.gitignore`

- [x] **Step 1: Add** `/*.csv` under a `# Personal exports (root only)` comment.

- [x] **Step 2: Verify**

Run: `git check-ignore -v transactions.csv accounts.csv` → both reported by `.gitignore`.
Run: `git ls-files '*.csv'` → the same list as before the change (tracked fixtures unaffected).
Run: `git status --short` → the seven root CSVs no longer listed as untracked.

- [x] **Step 3: Commit**

```bash
git add .gitignore
git commit -m "chore(repo): ignore personal csv exports in the repository root"
```

### Task 2: Stable tauri-plugin-log

**Files:**
- Modify: `src-tauri/Cargo.toml` (`tauri-plugin-log = "2"`), `src-tauri/Cargo.lock`

- [x] **Step 1: Change** the requirement; run `cargo update -p tauri-plugin-log --manifest-path src-tauri/Cargo.toml`. The lock already resolves `2.8.0`; the lock may not change.

- [x] **Step 2: Verify**

Run: `cargo test --manifest-path src-tauri/Cargo.toml` → PASS with a nonzero count.
Run: `cargo tree --manifest-path src-tauri/Cargo.toml -d -e normal | head -40` → no new duplicate `tauri-plugin-log` / `log` versions.

- [x] **Step 3: Commit**

```bash
git add src-tauri/Cargo.toml src-tauri/Cargo.lock
git commit -m "chore(deps): pin tauri-plugin-log to its stable release line"
```

### Task 3: Lock every hand-written native DTO to its generated twin

**Files:**
- Create: `src/lib/db/native/dto-guards.ts`
- Modify: `src/lib/db/native/client.ts:250-268` (move `MutuallyAssignable` and `toBudgetBreakdownIsRustShaped` into the new module; import it for its side-effect-free type check)
- Test: `src/tests/unit/native-dto-guards.test.ts`

**Interfaces:**
- Produces: `export type MutuallyAssignable<A, B>` and one `export const <camelName>IsRustShaped: MutuallyAssignable<Hand, Generated> = true;` per pair. Pairs: every type exported from `src/lib/native/contracts.generated.ts` whose name is also exported by `$lib/db/client` (or the browser repo modules it re-exports), e.g. `Transaction`, `Account`, `AccountWithBalance`, `Goal`, `GoalWithProgress`, `Bucket`, `Tag`, `BudgetSummary`, `ToBudgetBreakdown`, `OverviewReport`, `TrendPoint`, `CompareRow`, `CategoryTrendPoint`, `StackedCategoryPoint`, `YearOverYearPoint`, `NetWorthPoint`, `DebtAccount`, `Reconciliation`, `ReconcileResult`, `CategorizeRule`, `Schedule`.
- Known exclusions go in `export const DTO_GUARD_EXCLUSIONS: Record<string, string>` (name → one-line reason), e.g. types that only exist on the generated side.

- [ ] **Step 1: Write the failing test**

`native-dto-guards.test.ts` reads `contracts.generated.ts` and `dto-guards.ts` as text. For each `export type (\w+)` in the generated file that is also exported from `$lib/db/client` (check via `import * as client` key list is impossible for types — instead parse `src/lib/db/client.ts` and the repo files it re-exports for `export (interface|type) Name`), assert `dto-guards.ts` contains `${lowerFirst(Name)}IsRustShaped` or `DTO_GUARD_EXCLUSIONS` has `Name`.

- [ ] **Step 2: Run to verify failure**

Run: `pnpm vitest run src/tests/unit/native-dto-guards.test.ts`
Expected: FAIL — module missing; then, once created empty, lists every unguarded name.

- [ ] **Step 3: Implement** the guards. When `pnpm check` reports a pair as not mutually assignable, that is a real drift: fix the hand-written type to match the generated one (Rust canonical) unless the difference is intentional, in which case add it to `DTO_GUARD_EXCLUSIONS` with the reason.

- [ ] **Step 4: Verify**

Run: `pnpm check && pnpm test`
Expected: 0 errors; guard test PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/db/native src/lib/db src/tests/unit/native-dto-guards.test.ts
git commit -m "test(native): lock every hand-written dto to its rust-generated twin"
```

### Task 4: Warning-free svelte-check

**Files:**
- Modify: `src/routes/quick-add/+page.svelte` (`<style>` → `<style lang="postcss">`)

- [ ] **Step 1: Change** the style tag so the language server treats `@apply` as PostCSS (the build already runs Tailwind over it; rendered CSS is unchanged).

- [ ] **Step 2: Verify**

Run: `pnpm check` → `0 errors and 0 warnings`.
Run: `pnpm vitest run src/tests/unit/components/QuickAddPage.test.ts` → PASS.

- [ ] **Step 3: Commit**

```bash
git add src/routes/quick-add/+page.svelte
git commit -m "chore(quick-add): declare postcss styles so svelte-check stays warning-free"
```

## Self-Review Notes

- F15→T1, F16→T2, F17→T3, F18→T4.
- Task 3 may surface real drifts; each one found is a desktop-only bug and should be called out in the task report.
