//! Debt domain service — ported from `src/lib/db/repos/debts.ts`.
//!
//! Lists loan accounts split by direction, and performs write-off transactions.

use rusqlite::{Connection, OptionalExtension, params};

use super::{balance, civil_date};
use crate::database::error::{DbError, DbResult, ErrorCode, map_sqlite_error, validate_money};
use crate::database::migrations::now_iso_utc;
use crate::database::receipt::run_idempotent;
use crate::database::types::{DebtAccount, DebtSummary, OperationId};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/// List all active loan accounts, split by direction.
pub fn list_debts(conn: &Connection) -> DbResult<DebtSummary> {
    let mut stmt = conn
        .prepare(
            "SELECT id, name, type, COALESCE(counterparty, '') FROM accounts
             WHERE type IN ('loan_to_person', 'loan_from_person')
               AND deleted_at IS NULL AND archived = 0",
        )
        .map_err(map_sqlite_error)?;

    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
            ))
        })
        .map_err(map_sqlite_error)?;

    let mut i_owe = Vec::new();
    let mut owed_to_me = Vec::new();

    for row in rows {
        let (id, name, acc_type, counterparty) = row.map_err(map_sqlite_error)?;
        let balance = balance::account_balance_as_of(conn, &id, &civil_date::today_iso())?;

        // Most recent transaction date.
        let last_activity: Option<String> = conn
            .query_row(
                "SELECT date FROM transactions WHERE account_id = ?1 AND deleted_at IS NULL ORDER BY date DESC LIMIT 1",
                [&id],
                |r| r.get(0),
            )
            .optional()
            .map_err(map_sqlite_error)?;

        let debt = DebtAccount {
            id,
            name,
            r#type: acc_type.clone(),
            counterparty,
            balance,
            last_activity,
        };

        if acc_type == "loan_from_person" {
            i_owe.push(debt);
        } else {
            owed_to_me.push(debt);
        }
    }

    // Sort by last_activity descending (most recent first).
    let by_activity = |a: &DebtAccount, b: &DebtAccount| {
        (b.last_activity.as_deref().unwrap_or(""))
            .cmp(a.last_activity.as_deref().unwrap_or(""))
    };
    i_owe.sort_by(&by_activity);
    owed_to_me.sort_by(&by_activity);

    Ok(DebtSummary { i_owe, owed_to_me })
}

/// Write off a debt amount. Creates an expense (loan_to_person) or
/// income (loan_from_person) transaction. Returns the new transaction ID.
///
/// A missing tag resolves to the seeded `tag_loss` here rather than at the
/// caller: `tag_id` is a foreign key, so an empty string is rejected by SQLite
/// as corruption instead of being read as "no tag chosen". The TypeScript
/// reference defaults the same way (`src/lib/db/browser/repos/debts.ts:57`).
pub fn write_off(
    conn: &mut Connection,
    op_id: OperationId,
    account_id: &str,
    amount: i64,
    tag_id: Option<String>,
) -> DbResult<String> {
    let tag_id = tag_id.unwrap_or_else(|| "tag_loss".to_string());
    #[derive(serde::Serialize, serde::Deserialize)]
    struct Created { id: String }

    run_idempotent(conn, op_id, "write_off", &(&account_id, &amount, &tag_id), |tx| {
    // Validate account exists and is a loan type.
    let acc_type: Option<String> = tx
        .query_row(
            "SELECT type FROM accounts WHERE id = ?1 AND deleted_at IS NULL",
            [account_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sqlite_error)?;
    let acc_type = acc_type.ok_or_else(|| DbError::new(ErrorCode::InvalidInput))?;

    // Only loan accounts can be written off.
    if acc_type != "loan_to_person" && acc_type != "loan_from_person" {
        return Err(DbError::new(ErrorCode::InvalidInput));
    }

    // loan_to_person write-off = expense (we lose money).
    // loan_from_person write-off = income (debt forgiven to us).
    let kind = if acc_type == "loan_to_person" {
        "expense"
    } else {
        "income"
    };

    // The write-off amount goes straight to `transactions.amount`; without this
    // guard an over-cap value is rejected by SQLite's CHECK, and surfaces as
    // `InvalidInput` rather than `AmountOutOfRange`.
    validate_money(amount)?;


        let now = now_iso_utc();
        let today = &civil_date::today_iso();
        let id = OperationId::generate().as_str().to_string();
        tx.execute(
            "INSERT INTO transactions \
             (id, kind, date, amount, account_id, tag_id, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![id, kind, today, amount, account_id, tag_id, now, now],
        )
        .map_err(map_sqlite_error)?;
        Ok(Created { id })
    })
    .map(|r| r.id)
}
