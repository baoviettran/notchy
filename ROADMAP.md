# Notchy — Roadmap

## Current source: v0.3.1

The active product backlog is [product/stories/index.md](product/stories/index.md). [specs/STATUS.md](specs/STATUS.md) is generated from implementation plans and Git history; regenerate it with `pnpm test:roadmap`.

The desktop app uses a Rust-owned SQLite boundary, verified upgrade/restore snapshots, recurring transactions, a visible To Budget pool with per-bucket rollover controls, and extended reporting. Settings includes classification-rule management. The browser adapter is currently an in-memory development/test environment, not durable browser storage.

Release readiness also requires the [desktop smoke checklist](specs/2026-07-27-desktop-release-smoke-checklist.md). Automatic backups are enabled by default per profile while Notchy is open: changed content is captured at most once per local day, with seven daily/four weekly representatives and a per-schema recovery floor. Manual and other unmanaged copies are preserved. See [installed Linux verification](specs/notes/2026-10-26-automatic-backup-verification.md) for evidence and limits.

The dashboard shows a spending forecast until the nearest fixed income (STORY-040). The forecast covers two figures:

- **Available to spend:** selected cash minus known bills, reserves and a buffer.
- **Predicted remainder:** derived from the weekly median of fully covered history.

Pending drafts can be previewed without changing the official figures. Setup lives in Settings → Forecast setup. See [native verification](specs/notes/2026-10-26-forecast-verification.md) for evidence, deviations and limits.

## Historical milestones

The following milestones describe earlier work. The exploratory ideas below them are not an approved release schedule; each new feature needs an evidence-backed user story before a spec or plan.

**v0.1.0 — Foundation:**
- 6 account types (checking, savings, cash, credit card, personal loans)
- 5 transaction kinds (expense, income, transfer, refund, adjustment)
- Monthly envelope budgets per bucket
- 3 reports (overview, trend, compare)
- Goals with velocity tracking
- Personal debts (I owe / owed to me)
- Reconciliation with adjustment creation
- Auto-backup, CSV export, SQLite export/import
- Onboarding flow (language → currency → first account)
- English and Vietnamese (Paraglide JS)
- Dark mode
- Keyboard shortcuts

**v0.1.1 — Budget Roll-overs + CSV Profile Model:**
- Per-category budget roll-overs (cumulative, budget-row-gated, toggleable)
- CSV import mapping-profile storage model (data layer only, no UI)

**v0.1.2 — Tray Quick-Capture (Desktop):**
- System tray icon with global shortcut `CmdOrCtrl+Shift+N`
- 360×200 decoration-less "tape" quick-add window
- Single-line tokenizer (`quick_parse.ts`)
- Default quick-account persisted in `app_meta`
- Cross-window refresh via Tauri `transaction:saved` event

**v0.1.3 — First-Run Tour + UX Friction-Reduction:**
- 5-step spotlight coachmark tour auto-starting after onboarding
- Tour grandfather logic for existing users + replay button in Settings
- EmptyState + ContextMenu primitives for consistent empty states and actions
- TopBar utility bar (dead hamburger menu removed)
- BottomNav "More" sheet for mobile secondary navigation
- TransactionForm reordered (amount first with autofocus)
- Dashboard inline quick-entry removed, EmptyState adopted for recent list
- App icon and favicon updated to match VFD design system

**v0.1.4 — Categorize Rules Engine:**
- Auto-categorization rules that learn from user behavior (3+ consistent transactions)
- Vietnamese diacritic normalization (cà phê = ca phe)
- Specificity ranking (exact > starts_with > contains)
- Auto-fill tag in TransactionForm when payee matches a rule
- "Auto" indicator showing when tag was auto-filled
- Schema version bumped to 5

---

## Exploratory — Durable Browser App

**Goal:** Run Notchy in a browser with the same data model.

- [ ] SvelteKit web build using SQLite WASM (OPFS-SAH pool VFS)
- [ ] Cross-platform database parity test suite
- [ ] Web Lock for multi-tab access
- [ ] `navigator.storage.persist()` for durable storage
- [ ] Service Worker + PWA installability
- [ ] Responsive layout pass (mobile-first)

---

## Exploratory — File-Based Sync

**Goal:** Sync between devices via a shared folder (Syncthing, iCloud Drive, Dropbox).

- [ ] Lock file to prevent simultaneous writes
- [ ] External-change detection and database reload
- [ ] WAL-mode considerations documented
- [ ] Setup guide for Syncthing / iCloud Drive / Dropbox

---

## Exploratory — Peer-to-Peer Sync

**Goal:** Real-time sync between devices without a server.

- [ ] Hybrid Logical Clock (HLC) replacing ISO timestamps
- [ ] `prev_updated_at` column on all data tables
- [ ] `sync_peers` and `sync_conflicts` tables
- [ ] WebRTC manual signalling (QR code offer/answer)
- [ ] Last-write-wins with conflict logging
- [ ] Conflict review UI (Settings → Sync → Conflicts)
- [ ] Transitive sync (A↔B, B↔C → A gets C's changes)
- [ ] Resumable sync with batch commits
- [ ] `sync_in_progress` guard on triggers
- [ ] LAN discovery via mDNS (stretch goal)

---

## Exploratory — Power-User Features

**Goal:** Features requested after daily use.

- [ ] Recently-deleted view with 30-day restore
- [ ] Yearly report
- [ ] Cash-flow report (Money Movements + Adjustments)
- [ ] Schema-versioned exports
- [ ] Import-merge mode (HLC-based conflict resolution)

---

## Other ideas without committed scope

Features planned but not yet scheduled:

- [x] Recurring transactions (weekly, biweekly, monthly, yearly; posted on launch)
- [ ] Additional recurrence patterns (daily, custom)
- [ ] Multi-currency with exchange rates
- [x] CSV bank import with mapping and duplicate detection
- [ ] OFX bank import
- [ ] Receipt-photo attachments
- [ ] Encrypted backup (passphrase-based)
- [ ] App lock with PIN / biometric
- [ ] Mobile build (Tauri Mobile)
- [ ] Investment and asset tracking
- [ ] Notifications (budget exceeded, goal milestones)
- [ ] Split transactions
- [ ] Pinned / favourite transactions
- [ ] Activity log and "edited on" indicators
- [ ] Custom dashboard widgets
- [ ] Account groups and pinning
- [ ] Reconciliation reminders
- [ ] Live number formatting during input
- [ ] Multi-account goals

---

## Principles (all versions)

1. **Data outlives the application.** SQLite is the source of truth.
2. **Local-first.** No cloud dependency, no telemetry.
3. **Built for a decade.** Pinned deps, reproducible builds, archived binaries.
4. **Small and shippable.** Each version is intentionally scoped.

---

## Permanent Exclusions

These will never be part of Notchy:

- Telemetry or analytics
- Cloud-hosted accounts or sign-in
- Server-rendered UI
- Plugin systems
- Public APIs or direct bank integrations
