import { invoke } from '$lib/native/invoke';
import type { SessionInvoker } from '$lib/profiles/session';
import type { MutationOptions } from '$lib/native/mutation-intent';
import type { ForecastOps } from '../client';
import type { ForecastEvaluation, ForecastMutation, ForecastMutationResult, ForecastState } from '$lib/forecast/types';

export class NativeForecastOps implements ForecastOps {
	constructor(private readonly invoker: SessionInvoker = invoke) {}
	read() { return this.invoker<ForecastState>('forecast_read'); }
	mutate(input: ForecastMutation, options?: MutationOptions) { return this.invoker<ForecastMutationResult>('forecast_mutate', { input }, options); }
	evaluate(includeDrafts: boolean) { return this.invoker<ForecastEvaluation>('forecast_evaluate', { includeDrafts }); }
}
