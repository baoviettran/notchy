import type { DatabaseService } from './service';
import type { ForecastOps } from '../client';
import type { MutationOptions } from '$lib/native/mutation-intent';
import type { ForecastMutation } from '$lib/forecast/types';
import { AppError, NativeAppError } from '$lib/errors';
import { todayIso } from '$lib/utils/date';
import * as repo from './repos/forecast';
import { evaluateForecast } from './repos/forecast-evaluate';

export class BrowserForecastOps implements ForecastOps {
	constructor(private readonly db: DatabaseService) {}
	private async call<T>(action: () => Promise<T>): Promise<T> {
		try { return await action(); } catch (error) {
			if (error instanceof AppError) throw error;
			// Match the native boundary: no SQLite text or financial input escapes.
			throw new NativeAppError('database_invalid');
		}
	}
	read() { return this.call(() => repo.loadForecastState(this.db, todayIso())); }
	mutate(input: ForecastMutation, options?: MutationOptions) { return this.call(() => repo.mutateForecast(this.db, input, todayIso(), options)); }
	evaluate(includeDrafts: boolean) { return this.call(() => evaluateForecast(this.db, todayIso(), includeDrafts)); }
}
