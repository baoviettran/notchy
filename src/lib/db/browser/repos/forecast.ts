import type { DatabaseService } from '../service';
import type { MutationOptions } from '$lib/native/mutation-intent';
import type { ForecastMutation, ForecastMutationResult, ForecastState } from '$lib/forecast/types';
import { NativeAppError } from '$lib/errors';

// Browser parity lands with the shared fixture replay; until then the web build
// must not expose forecasting, so every call fails explicitly.
export async function loadForecastState(_db: DatabaseService, _asOf: string): Promise<ForecastState> {
	throw new NativeAppError('database_invalid');
}
export async function mutateForecast(_db: DatabaseService, _input: ForecastMutation, _today: string, _options?: MutationOptions): Promise<ForecastMutationResult> {
	throw new NativeAppError('database_invalid');
}
