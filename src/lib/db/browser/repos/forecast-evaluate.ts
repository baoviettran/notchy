import type { DatabaseService } from '../service';
import type { ForecastEvaluation } from '$lib/forecast/types';
import { NativeAppError } from '$lib/errors';

// Browser snapshot loading lands with browser forecast parity; fail closed until then.
export async function evaluateForecast(_db: DatabaseService, _asOf: string, _includeDrafts: boolean): Promise<ForecastEvaluation> {
	throw new NativeAppError('database_invalid');
}
