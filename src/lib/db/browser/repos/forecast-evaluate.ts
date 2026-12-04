import type { DatabaseService } from '../service';
import type { ForecastEvaluation } from '$lib/forecast/types';
import { evaluateSnapshot } from '$lib/forecast/median';
import { loadForecastSnapshot } from './forecast-snapshot';

export async function evaluateForecast(
	db: DatabaseService,
	asOf: string,
	_includeDrafts: boolean
): Promise<ForecastEvaluation> {
	const snapshot = await loadForecastSnapshot(db, asOf);
	return {
		official: evaluateSnapshot(snapshot),
		draftScenario: null,
		unquantifiedDraftIds: [],
		sourceRevision: snapshot.contentRevision
	};
}
