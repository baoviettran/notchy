import type { Migration } from './runner';
import { migration001 } from './001_initial';
import { migration002 } from './002_triggers';
import { migration003 } from './003_seed';
import { migration004 } from './004_rollover_toggle';
import { migration005 } from './005_categorize_rules';
import { migration006 } from './006_schedules';
import { migration007 } from './007_automatic_backup';
import { migration008 } from './008_transaction_drafts';
import { migration009 } from './009_spending_forecast';

export const migrations: Migration[] = [
	migration001,
	migration002,
	migration003,
	migration004,
	migration005,
	migration006,
	migration007,
	migration008,
	migration009,
];

export const LATEST_SCHEMA_VERSION = Math.max(...migrations.map((migration) => migration.version));
export const MIN_SUPPORTED_SCHEMA_VERSION = 3;
