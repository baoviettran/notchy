import { dataEpoch } from '$lib/profiles/epoch';
import { getDb } from '$lib/db';
import { mapError } from '$lib/utils/errors';
import type { ForecastEvaluation, ForecastMutation, ForecastState } from '$lib/forecast/types';

type MutationBody = ForecastMutation extends infer M ? (M extends unknown ? Omit<M, 'expectedRevision'> : never) : never;

class ForecastStore {
	state = $state<ForecastState | null>(null);
	evaluation = $state<ForecastEvaluation | null>(null);
	loading = $state(false);
	error = $state<string | null>(null);
	// Each refresh gets a ticket so an older response can never overwrite a newer one.
	#ticket = 0;

	#inflight: Promise<void> | null = null;
	#again = false;

	/** One load at a time; calls during a load coalesce into one more pass, so the latest change still lands. */
	refresh(): Promise<void> {
		if (this.#inflight) {
			this.#again = true;
			return this.#inflight;
		}
		this.#inflight = (async () => {
			do {
				this.#again = false;
				await this.#load();
			} while (this.#again);
		})().finally(() => (this.#inflight = null));
		return this.#inflight;
	}

	async #load(): Promise<void> {
		const epoch = dataEpoch();
		const ticket = ++this.#ticket;
		const current = () => epoch === dataEpoch() && ticket === this.#ticket;
		this.loading = true;
		this.error = null;
		try {
			const db = getDb();
			// Sequential on purpose: the browser adapter's single sql.js
			// connection cannot overlap two read transactions.
			const state = await db.forecast.read();
			const evaluation = await db.forecast.evaluate(true);
			if (current()) {
				this.state = state;
				this.evaluation = evaluation;
			}
		} catch (e) {
			if (current()) this.error = mapError(e);
		} finally {
			if (current()) this.loading = false;
		}
	}

	async mutate(input: MutationBody): Promise<void> {
		if (!this.state) await this.refresh();
		const expectedRevision = this.state?.contentRevision ?? 0;
		await getDb().forecast.mutate({ expectedRevision, ...input } as ForecastMutation);
		await this.refresh();
	}

	reset(): void {
		this.#ticket++;
		this.state = null;
		this.evaluation = null;
		this.loading = false;
		this.error = null;
	}
}

export const forecast = new ForecastStore();
