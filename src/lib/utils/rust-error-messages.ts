/**
 * User-facing copy for every native error code.
 *
 * Keyed by the generated `ErrorCode` union, which makes exhaustiveness a
 * compile error: add a variant in `error.rs`, regenerate, and the build fails
 * here until it has copy. Codes with no bespoke wording take an explicit
 * `generic` entry — a decision, not an accident.
 *
 * `database_corrupt` deliberately does NOT take the generic entry. It is the
 * one string shared with the browser namespace, and the dispatch test needs
 * the two paths to be distinguishable to be worth anything.
 */
import * as m from '$lib/paraglide/messages';
import type { ErrorCode } from '$lib/native/contracts.generated';
import type { ErrorParams } from '$lib/errors';

const generic = (): string => m.errors_unknown();

export const RUST_ERROR_MESSAGES: Record<ErrorCode, (params: ErrorParams) => string> = {
	database_busy: generic,
	database_locked: generic,
	database_not_ready: generic,
	database_update_required: generic,
	unauthorized_caller: generic,
	schema_too_old: generic,
	schema_too_new: generic,
	database_invalid: generic,
	database_corrupt: () => m.errors_native_database_corrupt(),
	backup_unavailable: generic,
	restore_failed: generic,
	operation_id_conflict: generic,
	amount_out_of_range: () => m.errors_amount_out_of_range(),
	invalid_ulid: generic,
	invalid_date: generic,
	invalid_input: generic,
	bucket_has_tags: () => m.errors_bucket_has_tags(),
	bucket_has_transactions: () => m.errors_bucket_has_transactions(),
	// The browser switch already formats this message; the two are kept as
	// parallel entries rather than sharing a helper because the browser path is
	// intentionally untouched in this phase. Collapse them if a third caller
	// appears.
	account_delete_linked_goals: (params) => {
		const count = Number(params.count);
		const names = String(params.names);
		return count === 1
			? m.errors_account_delete_linked_goals_one({ count, names })
			: m.errors_account_delete_linked_goals({ count, names });
	},
	recovery_required: generic,
	profile_not_found: () => m.errors_profile_not_found(),
	profile_name_invalid: () => m.errors_profile_name_invalid(),
	profile_session_expired: () => m.errors_profile_session_expired(),
	profile_registry_invalid: () => m.errors_profile_registry_invalid(),
	profile_transition_blocked: () => m.errors_profile_transition_blocked(),
	profile_operation_conflict: () => m.errors_profile_operation_conflict(),
	profile_export_unsafe: () => m.errors_profile_export_unsafe(),
	draft_revision_conflict: () => m.errors_draft_revision_conflict(),
	draft_ownership_conflict: () => m.errors_draft_ownership_conflict(),
	draft_terminal: () => m.errors_draft_terminal(),
	draft_unsupported: () => m.errors_draft_unsupported(),
	forecast_revision_conflict: () => m.errors_forecast_revision_conflict(),
	forecast_backing_conflict: () => m.errors_forecast_backing_conflict(),
};
