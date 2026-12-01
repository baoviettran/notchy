import type { DraftRecord } from '$lib/drafts/types';

/** Module store: the drafts page opens a resume editor here, the shell
 * renders it in a modal mounted outside the locale key so a live language
 * switch never destroys a resumed capture. */
function createDraftResume() {
	let record: DraftRecord | null = $state(null);
	let open = $state(false);

	return {
		get record() { return record; },
		get open() { return open; },
		set open(value: boolean) {
			open = value;
			if (!value) record = null;
		},
		resume(next: DraftRecord) {
			record = next;
			open = true;
		},
		close() {
			open = false;
			record = null;
		}
	};
}

export const draftResume = createDraftResume();
