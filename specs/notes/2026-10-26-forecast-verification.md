# Spending forecast verification

Serves STORY-040. Plan: `specs/plans/2026-10-26-spending-forecast.md` (Task 11). Branch `feat/spending-forecast`, Notchy 0.2.2 sources, native schema 10 (browser schema 9).

Status: **automated gates recorded.** The agent has run the Step 3 data checks on real native binaries; every check passed, with the deviations listed below. Step 3 is ticked only once the owner accepts that run or does the remaining manual checks. Until then, STORY-040, the README pair and the roadmap stay unchanged.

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

## Step 3 run: agent-driven native acceptance (2026-12-07)

The agent ran the checklist against real native binaries. It did not use the browser build. The run deviates from the owner hand-check as written; the deviations are listed under "Deviations from the written check" below.

**Environment**

- Platform: Fedora Linux 45, kernel 7.3.7-300.fc45 x86_64, WebKitGTK 2.54.3, rustc 1.99.1, Node 24.22.0.
- Each app run was a fresh process with the following setup:
  - an Xvfb display;
  - its own D-Bus session, so the single-instance plugin cannot reach a real Notchy;
  - driven by WebKitWebDriver (`TAURI_WEBVIEW_AUTOMATION=true`);
  - scratch `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME` and `XDG_STATE_HOME`.
- The real profile under `~/.local/share/com.notchy.app` and `~/.config/com.notchy.app` was not touched (last modified 2026-12-02).

**Binaries** (debug builds, `pnpm tauri build --debug --no-bundle`)

| Build | Source | SHA-256 |
| --- | --- | --- |
| 0.2.2 | tag `v0.2.2` = `543426b4aea86196a7ef7c6520acb70d882ef34f` | `e4af193879156c67593d5dd724f4c4416da3b8e4c4a32aab82663cce3410583e` |
| Branch, steps 2–9 | `83bdf20703e3be22ba3e94c85a5a1348e70a6067` | `d6e21881a93199ff5f9e1805f70b48be233e5fa89639a5e76eaf12ba085b6a23` |
| Branch + setup "Next" fix (rechecked on the same data) | working tree on `83bdf20` + this fix | `fdb3d923cf7989b52c0cab5d3700ae91c78e95320fdb787663675778d5fa01f2` |

**Results**

| Step | Observed |
| --- | --- |
| 2. Old data | See "Step 2 data" below. |
| 4. Upgrade | See "Step 4 upgrade" below. |
| 5. Setup | Settings: account plus a 1,000,000 buffer, and complete coverage 2026-09-28..2026-12-06. Sources: Salary 9,000,000 monthly (anchor 2026-12-05), plus the enrolled income schedule. Bill: Rent 2,000,000 due 2026-12-15, exceptional. Reserve: Repairs 500,000. The forecast paused with `receipt-due`. |
| 6. Lost response | See "Step 6 lost response" below. |
| 7. Immutable evaluation | See "Step 7 immutable evaluation" below. |
| 8. Drafts | See "Step 8 drafts" below. |
| 9. Backup → restore-as-new → restart | See "Step 9 backup and restore" below. |
| UI | The dashboard card text equals the evaluation in every run: `forecast-setup.png` and `dashboard-card.png` beside this note. |

**Step 2 data.** The 0.2.2 binary created the data through its own commands:

- profile "Acceptance";
- one checking account;
- an opening income of 30,000,000 on 2026-09-01;
- ten 500,000 essentials expenses, one per Monday week from 2026-09-28 through 2026-11-30;
- a 150,000 expense on 2026-12-07;
- the "ACME payroll" income of 9,000,000 on 2026-12-05;
- a monthly income schedule "Side job" of 3,000,000 starting 2026-12-20.

Result: schema 7, `last_successful_app_version` 0.2.2, balance 33,850,000, 13 transaction IDs recorded.

**Step 4 upgrade.**

- Migration 7 → 10 ran without error; `last_migrated_from_schema` is 7.
- An upgrade copy was written: `backups/upgrades/notchy-backup-v7-0.2.2-….sqlite`.
- Transactions (all columns that identify money), the schedule and the account are byte-identical before and after.
- The balance is still 33,850,000.

**Step 6 lost response.**

1. The confirmation (`resolve-income`, `received-link` to the payroll transaction) was sent with a fixed operation id. The app was then `SIGKILL`ed. The kill landed before commit: the occurrence was still `expected` and the ledger had 13 rows.
2. After a restart, the same operation id was retried against the original revision. It applied once (revision 9 → 11).
3. A second "click" with a fresh id was rejected (`invalid_input`).
4. After another restart, replaying the original id returned the stored result (revision 11, unchanged). This is the committed-but-response-lost case.

Final state: exactly 1 linked occurrence, 13 transactions, no duplicate. The next salary occurrence (2027-01-05) materialized.

**Step 7 immutable evaluation.**

- Figures: A = 33,850,000 − 2,000,000 − 500,000 − 1,000,000 = **30,350,000**. P = **29,421,428** (additional 928,572). Horizon 2026-12-20, D = 13, 10 sample weeks. Deductions: the one exceptional bill.
- Session activity: a page reload, four "Preview drafts" toggles, navigation to Transactions and Setup, and repeated evaluations. The figures stayed unchanged throughout.
- A full `sqlite3 .dump` taken before and after that session is identical, excluding `app_meta.last_startup_at`.

**Step 8 drafts.**

- Two unsaved drafts were created through `draft_upsert`:
  - a V2 draft of 2,000,000 linked to Rent (allocated 2,000,000, ordinary);
  - an ordinary draft of 300,000.
- "With drafts" showed 30,050,000. The bill-linked draft is counted once. The official figure stayed 30,350,000.
- After a restart, both drafts are `active` and the V2 draft keeps its `forecastLinks`.

**Step 9 backup and restore.**

1. Manual backup and export were made, then restore-as-new created "Acceptance (restored)".
2. The restored profile was compared with the source over two restarts. These are identical:
   - the full evaluation: A, P, horizon, D, sample weeks, balances, deductions, draft scenario;
   - the full forecast state: settings, sources, occurrences, obligations, reserves, coverage, revision 11;
   - both drafts with their links;
   - the card text.
3. The source dump is identical before and after the restore, and after all later runs.
4. The restored profile's backups were written only under `profiles/<restored-id>/backups/`. The source's backup folder gained nothing.

**Defect found and fixed in this run.** After the 2026-12-05 salary was confirmed, Forecast setup still showed "Next: 12/05/2026", which is the recurrence anchor. It now shows the earliest `expected` occurrence: "Next: 01/05/2027". The fix was made red-first in `ForecastSettings.test.ts` and rechecked on the rebuilt native binary against the same scratch data.

**Deviations from the written check**

- Debug executables were run straight from `target/debug`. Nothing was installed from a package, nothing was signed, and there was no release build.
- The 0.2.2 binary was built from the `v0.2.2` tag. The downloaded release artifact was not used.
- Steps 5, 6, 8 and 9 called the same native commands the setup page and forms use (`forecast_mutate`, `draft_upsert`, `profile_*`) through the webview. They did not click through every form. The visible results (card, setup page) were read from the UI.
- Opening the restored profile used the startup path. `lastActiveId` was set in the scratch `profiles.json`, then the app was restarted.
- **Open item (not a forecast regression).** Under this automation, every profile switch from an open profile was canceled. This covers the sidebar switcher and the native prepare/ack barrier. One window acknowledged `resolved: false`. The switcher treats that as a cancel and shows nothing. The 0.2.2 binary behaves identically on a fresh scratch profile, so this branch did not introduce it. Whether a real desktop session shows the same silent no-op still needs a manual check.

## Known limits

- There is no per-transaction "exclude from forecast" control yet. Exceptional exclusions are set on bills and drafts and can only be removed ("include again") in setup.
- Received-create (recording a new income while confirming) is not exposed in setup. Confirmation links an existing transaction, skips or reschedules.
