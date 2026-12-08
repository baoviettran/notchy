# Changelog

All notable changes to Notchy will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.2] - 2026-12-08

### Fixed
- Settings → Backup "Last routine backup" stayed at "No backup yet" after **Create backup now**. Since profiles landed, the manual backup path stopped recording `last_backup_at`; backing up the active profile records it again
- Drafts: **Resume** on a quick draft failed on desktop because the main window was not allowed to show or focus the quick-add window
- Backup times ("Last routine backup", automatic "Last success") showed a raw UTC ISO string; they now show local date and time. Reconciliation history and draft dates use the locale date format

## [0.3.1] - 2026-12-08

### Fixed
- "Open backup folder" in Settings → Backup failed with "Not allowed to open path": the opener permission had no path scope. It is now scoped to the profiles directory

## [0.3.0] - 2026-12-07

### Added
- Automatic verified daily backups per profile, with daily/weekly retention and status in Settings
- Durable transaction drafts that survive restart, profile switch and restore-as-new
- Spending forecast until the next income, with Settings → Forecast setup for income, bills and reserves

### Changed
- "Today" and report months follow the local calendar on desktop and web
- Dashboard month flow matches the Reports overview (refunds now raise it)
- Date picker shows localized weekday names and format hints

### Fixed
- Goal pace on desktop was always "insufficient data"
- Desktop and web disagreed on stacked report order, net worth, Vietnamese search, bucket-delete errors and loan write-off validation
- Deleting a transaction showed two undo toasts
- A cleared suggested tag came back
- An unknown stored value was silently read as an expense

### Upgrade
- Native schema 7 → 10; back up before upgrading. Older binaries cannot open the upgraded database.

## [0.2.2] - 2026-10-23

### Added
- Independent financial profiles: create, rename, switch, reset and delete

### Fixed
- Scheduled transactions post and advance atomically; interrupted passes no longer duplicate occurrences
- Retried native mutations replay their original result instead of writing twice

## [0.2.0] - 2026-08-28

### Added
- Budget management with category-level tracking
- Financial goals with progress tracking
- Debt management and payoff tracking
- Year-over-year and composition reports
- Accounts page with balance overview
- Auto-backup with configurable intervals
- Quick-add window (tray-based capture)
- Transaction categorization rules engine
- CSV import support
- Tour/onboarding flow for new users
- Keyboard shortcuts (`n` new transaction, `/` search, `Escape` close)
- Amount shortcuts (`50k`, `1.5tr`, `50k+30k`)
- Bilingual UI (English, Vietnamese)
- Local-first architecture — no cloud dependency

### Security
- Strict CSP policy configured
- Typed error system prevents internal state leaks
- Input validation on monetary values (safe integer range)

## [0.1.0] - 2026-07-01

### Added
- Initial release
- Transaction management with CRUD
- SQLite database with migration system
- Import/export (JSON format)
- Settings page with theme support
