# Spending forecast verification

Serves STORY-040. Plan: `specs/plans/2026-10-26-spending-forecast.md` (Task 11). Branch `feat/spending-forecast`, Notchy 0.2.2 sources, native schema 10 (browser schema 9).

Status: **automated gates recorded; installed native acceptance (Step 3) is pending the owner's hand-check.** STORY-040, the README pair and the roadmap stay unchanged until that check passes.

## Automated evidence

Fill-in at execution time (2026-12-05), Linux, Node 22, pnpm 10.11.0 via corepack.

| Gate | Observed result |
| --- | --- |
| `pnpm test` | 160 files, **1,493 passed** |
| `pnpm check` | **0 errors**, 3 existing Quick Add CSS warnings |
| `pnpm build` | Production static frontend built (Playwright web server) |
| `pnpm check:db-contracts` | Exit 0, generated bindings current |
| `pnpm test:roadmap` | Exit 0; spending-forecast 10/11 (Task 11 awaits the owner check); unrelated incumbent plans still report stale |
| `cargo test --manifest-path src-tauri/Cargo.toml` | **567 passed**, 0 failed |
| `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` | Exit 0 |
| Production Playwright, serial (`--workers=1`) | **174/174 passed** (5.9 min), zero retries needed; the Step 2 set (spending-forecast, drafts, schedules) also passed 6/6 on its own |

The journey `src/tests/e2e/spending-forecast.spec.ts` (fixed clock 2026-10-14, browser adapter) covers:

- two income sources (salary on the 10th, side job on the 25th);
- the receipt-due pause and confirmation by linking the imported salary exactly once;
- the nearest eligible horizon: `expect(horizon).toBe('2026-10-25')`;
- exact A = 22.8m − 1m − 0.5m = **21,300,000**;
- the chart identities reference = spend-to-date + A and endpoint = spend-to-date + A − P;
- a reserve hold for the bill counted once (A = 21,600,000), then released (back to 21,300,000);
- an ordinary future draft plus an exceptional current draft previewing A = 20,900,000 while the official figures stay put;
- a language switch that keeps the figures.

Gaps in the journey:

- It was written after Tasks 9–10 had landed, so it never ran red first.
- Profile isolation is covered by unit tests (`profile-reset-state.test.ts`, the stale-response case in `forecast-store.test.ts`), not by this journey.
- The refund flow is covered natively and by the shared domain fixture, not by this journey.

Browser persistence is not production evidence.

## Step 3: owner hand-check (installed Linux binary)

Run in scratch paths only. Never use the real profile directory.

1. **Scratch environment.** Export `XDG_CONFIG_HOME` and `XDG_DATA_HOME` to a fresh folder, e.g. `~/notchy-forecast-acceptance/{config,data}`, so the real profile is untouched. Record the platform (`uname -a`, distro) and the Rust/Node versions.
2. **Old data.** Install the published **0.2.2** release (schema 7 era data) into that scratch environment. Create synthetic data:
   - an account;
   - one income;
   - a few expenses across at least 8 Monday weeks (back-dated);
   - one schedule.

   Note the transaction IDs and the account balances (Accounts page). Close the app.
3. **Build and install this branch.**
   - Run `pnpm tauri build --debug` (or a release build) on `feat/spending-forecast`.
   - Install the binary.
   - Record SHA-256 for the installed and the built executable, plus `git rev-parse HEAD`.
4. **Upgrade.** Start the new binary on the same scratch data. Expect:
   - migration to schema 10 without error;
   - the same transaction IDs and balances as in step 2.
5. **Setup.** Open Settings → Forecast setup:
   - select the account and set a buffer;
   - add two income sources (the next dates on either side of today) and enroll the schedule if it is income;
   - mark the coverage as complete;
   - add one bill and one reserve.
6. **Confirm income after a lost response.**
   - Confirm a due income by linking a real income transaction.
   - Simulate a lost response: kill the app right after clicking (or click twice quickly), then restart.
   - Expect exactly one linked occurrence and no duplicate transaction.
7. **Immutable evaluation.**
   - Note A, P, sample weeks and the deduction list on the dashboard.
   - Reload, switch windows and toggle "Preview drafts" several times.
   - Expect the figures unchanged and no new rows in Transactions or Drafts.
8. **Drafts.** Start a new expense, link it to the bill, and leave it unsaved (draft). Expect:
   - the draft preview to lower "With drafts" only;
   - after a restart, the draft to be still listed and still linked.
9. **Backup → restore-as-new → restart.**
   - Make a manual backup. Confirm it contains the sources, the draft and the settings (they reappear after restore).
   - Restore as a new profile, then restart.
   - Compare A, P, horizon and the deductions with step 7. They must match exactly.
   - Check that the source profile is untouched.
   - Check that no old backup-path authority remains: the restored profile's backups write only under its own profile folder.
10. **Record.** Write into this note:
    - the binary and source hashes;
    - the platform;
    - the numbers before and after restore;
    - screenshots of the dashboard card and Forecast setup;
    - any limits (e.g. a debug build, no signing).

When every step passes, the following follow-up actions become due:

- tick Task 11 Step 3;
- set STORY-040 to `shipped`;
- update the README pair and the roadmap;
- commit `test(forecast): verify native predictions and recovery`.

## Known limits

- There is no per-transaction "exclude from forecast" control yet. Exceptional exclusions are set on bills and drafts and can only be removed ("include again") in setup.
- Received-create (recording a new income while confirming) is not exposed in setup. Confirmation links an existing transaction, skips or reschedules.
