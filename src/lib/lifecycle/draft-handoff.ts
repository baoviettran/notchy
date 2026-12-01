import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { discardDurableDrafts, flushDurableDrafts } from '$lib/drafts/editor.svelte';
import type { ProfileSession } from '$lib/profiles/types';

export type HandoffDecision = 'retry' | 'discard' | 'stay';
export type HandoffPrompt = () => Promise<HandoffDecision>;

/**
 * Hide/show handoff for the main and Quick Add windows: every durable draft
 * persists (or is explicitly retired) before the window leaves the screen. A
 * failure loops through retry/discard; the user may always keep the window
 * open, so timeout or cancel never wipes the typed input.
 */
export async function runHandoffFlush(
	session: ProfileSession | null,
	prompt?: HandoffPrompt
): Promise<boolean> {
	for (;;) {
		try {
			await flushDurableDrafts(session);
			return true;
		} catch {
			if (!prompt) return false;
			const decision = await prompt();
			if (decision === 'retry') continue;
			if (decision !== 'discard') return false;
			try {
				await discardDurableDrafts(session);
				return true;
			} catch {
				return false;
			}
		}
	}
}

type CloseRequestedPayload = { requestId: string };

/**
 * Native close handshake half: acknowledge only after the awaited handoff
 * completes; cancel keeps the window open. The Rust sweeper bounds how long
 * a stuck webview can defer a close.
 */
export async function installCloseHandshake(options: {
	session: () => ProfileSession | null;
	run: (session: ProfileSession | null, prompt?: HandoffPrompt) => Promise<boolean>;
	prompt?: HandoffPrompt;
}): Promise<() => void> {
	return listen<CloseRequestedPayload>('app:close-requested', async ({ payload }) => {
		const ok = await options.run(options.session(), options.prompt);
		// Literal command names at each call site: the native-boundary test
		// resolves every invoke() against the Rust generate_handler list.
		if (ok) await invoke('app_close_ack', { requestId: payload.requestId }).catch(() => {});
		else await invoke('app_close_cancel', { requestId: payload.requestId }).catch(() => {});
	});
}
