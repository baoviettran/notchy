//! Forecast IPC contract. Money and revisions are checked safe-integer minor units.
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::database::types::{NewTransaction, ScheduleFrequency};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ForecastSettings {
    pub selected_account_ids: Vec<String>,
    #[ts(type = "number")]
    pub buffer: i64,
    #[ts(type = "number")]
    pub revision: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct IncomeSource {
    pub id: String,
    pub name: String,
    #[ts(type = "number")]
    pub amount: i64,
    pub account_id: String,
    pub frequency: ScheduleFrequency,
    pub anchor_date: String,
    pub end_date: Option<String>,
    pub enabled: bool,
    pub funds_spending: bool,
    pub schedule_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum IncomeOccurrenceStatus {
    Expected,
    Received,
    Skipped,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct IncomeOccurrence {
    pub id: String,
    pub source_id: String,
    pub original_date: String,
    pub expected_date: String,
    pub status: IncomeOccurrenceStatus,
    pub received_transaction_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum ObligationKind {
    Expense,
    Transfer,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum ObligationTreatment {
    Ordinary,
    Exceptional,
    Scheduled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum ObligationStatus {
    Open,
    Cancelled,
    Settled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ForecastObligation {
    pub id: String,
    pub name: String,
    pub kind: ObligationKind,
    pub account_id: String,
    pub transfer_account_id: Option<String>,
    #[ts(type = "number")]
    pub amount: i64,
    #[ts(type = "number")]
    pub remaining_amount: i64,
    pub due_date: String,
    pub bucket_id: Option<String>,
    pub treatment: ObligationTreatment,
    pub status: ObligationStatus,
    pub schedule_occurrence_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ForecastReserve {
    pub id: String,
    pub name: String,
    pub account_id: String,
    pub bucket_id: Option<String>,
    #[ts(type = "number")]
    pub amount: i64,
    #[ts(type = "number")]
    pub remaining_amount: i64,
    #[ts(type = "number")]
    pub revision: i64,
}

/// One inclusive civil-date range of history the user confirmed or flagged.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ForecastCoverage {
    pub from: String,
    pub through: String,
    pub complete: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ReserveAllocation {
    pub transaction_id: String,
    pub reserve_id: String,
    #[ts(type = "number")]
    pub amount: i64,
    pub earmark_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum EarmarkStatus {
    Active,
    Released,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BillEarmark {
    pub id: String,
    pub reserve_id: String,
    pub obligation_id: String,
    #[ts(type = "number")]
    pub amount: i64,
    #[ts(type = "number")]
    pub held_amount: i64,
    #[ts(type = "number")]
    pub consumed_amount: i64,
    pub status: EarmarkStatus,
    #[ts(type = "number")]
    pub revision: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ObligationSettlement {
    pub transaction_id: String,
    pub obligation_id: String,
    #[ts(type = "number")]
    pub amount: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ForecastState {
    pub settings: ForecastSettings,
    pub sources: Vec<IncomeSource>,
    pub occurrences: Vec<IncomeOccurrence>,
    pub obligations: Vec<ForecastObligation>,
    pub reserves: Vec<ForecastReserve>,
    pub bill_earmarks: Vec<BillEarmark>,
    pub coverage: Vec<ForecastCoverage>,
    pub exceptional_transaction_ids: Vec<String>,
    #[ts(type = "number")]
    pub content_revision: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveSettingsInput {
    pub selected_account_ids: Vec<String>,
    #[ts(type = "number")]
    pub buffer: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveCoverageInput {
    pub ranges: Vec<ForecastCoverage>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetExceptionalInput {
    pub transaction_id: String,
    pub exceptional: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveSourceInput {
    pub id: String,
    pub name: String,
    #[ts(type = "number")]
    pub amount: i64,
    pub account_id: String,
    pub frequency: ScheduleFrequency,
    pub anchor_date: String,
    pub end_date: Option<String>,
    pub enabled: bool,
    pub funds_spending: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnrollScheduleInput {
    pub schedule_id: String,
    pub funds_spending: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum IncomeAction {
    ReceivedCreate,
    ReceivedLink,
    Reschedule,
    Skip,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IncomeResolution {
    pub occurrence_id: String,
    pub action: IncomeAction,
    pub actual_transaction: Option<NewTransaction>,
    pub transaction_id: Option<String>,
    pub expected_date: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveObligationInput {
    pub id: String,
    pub name: String,
    pub kind: ObligationKind,
    pub account_id: String,
    pub transfer_account_id: Option<String>,
    #[ts(type = "number")]
    pub amount: i64,
    pub due_date: String,
    pub bucket_id: Option<String>,
    pub treatment: ObligationTreatment,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SettleObligationInput {
    pub obligation_id: String,
    pub transaction_id: Option<String>,
    pub transaction: Option<NewTransaction>,
    #[ts(type = "number")]
    pub amount: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EntityIdInput {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveReserveInput {
    pub id: String,
    pub name: String,
    pub account_id: String,
    pub bucket_id: Option<String>,
    #[ts(type = "number")]
    pub amount: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AllocateReserveInput {
    pub transaction_id: String,
    pub reserve_id: String,
    #[ts(type = "number")]
    pub amount: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveBillEarmarkInput {
    pub id: String,
    pub reserve_id: String,
    pub obligation_id: String,
    #[ts(type = "number")]
    pub amount: i64,
}

/// One schedule occurrence expected before the horizon; never persisted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledObligation {
    pub schedule_id: String,
    pub original_date: String,
    pub kind: ObligationKind,
    pub account_id: String,
    pub transfer_account_id: Option<String>,
    #[ts(type = "number")]
    pub amount: i64,
    pub bucket_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledExpansion {
    pub items: Vec<ScheduledObligation>,
    pub incomplete: bool,
}

/// Writer variants grow with each domain task; an unknown `kind` fails to decode.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "kind", content = "payload", rename_all = "kebab-case")]
pub enum ForecastChange {
    SaveSettings(SaveSettingsInput),
    SaveCoverage(SaveCoverageInput),
    SetExceptional(SetExceptionalInput),
    SaveSource(SaveSourceInput),
    EnrollSchedule(EnrollScheduleInput),
    ResolveIncome(IncomeResolution),
    SaveObligation(SaveObligationInput),
    SettleObligation(SettleObligationInput),
    CancelObligation(EntityIdInput),
    SaveReserve(SaveReserveInput),
    AllocateReserve(AllocateReserveInput),
    SetBillEarmark(SaveBillEarmarkInput),
    ReleaseBillEarmark(EntityIdInput),
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ForecastMutation {
    #[ts(type = "number")]
    pub expected_revision: i64,
    #[serde(flatten)]
    #[ts(flatten)]
    pub change: ForecastChange,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ForecastMutationResult {
    pub entity_id: Option<String>,
    pub transaction_id: Option<String>,
    #[ts(type = "number")]
    pub content_revision: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum ForecastReason {
    Ready,
    NoSource,
    ReceiptDue,
    HistoryIncomplete,
    Conflict,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ForecastContext {
    pub as_of: String,
    pub horizon: Option<String>,
    #[ts(type = "number")]
    pub days: i64,
    pub reason: ForecastReason,
}
