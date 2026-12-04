import type { DatabaseService } from '../service';
import type { ForecastEvaluation } from '$lib/forecast/types';
import { evaluateWithDrafts } from '$lib/forecast/scenario';
import { loadForecastSnapshot } from './forecast-snapshot';

export async function evaluateForecast(
	db: DatabaseService,
	asOf: string,
	includeDrafts: boolean
): Promise<ForecastEvaluation> {
	const snapshot = await loadForecastSnapshot(db, asOf);
	return evaluateWithDrafts(snapshot, includeDrafts);
}
