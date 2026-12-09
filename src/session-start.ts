// The slice of pi's extension API used by the startup prompts (autostart and
// API-key approval): the session_start event and the dialogs its context
// offers. Structural, like the other modules' pi types.

import type { ModelLookup } from "./thinking-default.js";

export interface SessionStartContext {
	/**
	 * pi's run mode: "tui", "rpc", "json" or "print". Absent on a pi from
	 * before ctx.mode existed. Only "tui" is a person at a terminal - ask
	 * isTerminal (mode.ts) before putting a question to anyone.
	 */
	mode?: string;
	/**
	 * True in tui AND rpc modes, false in json and print. Over RPC the dialogs
	 * and notifications travel to the driving program over pi's extension UI
	 * protocol, so true means "notify reaches something", not "someone can
	 * answer a question".
	 */
	hasUI?: boolean;
	ui: {
		select(title: string, options: string[]): Promise<string | undefined>;
		notify(message: string, type?: "info" | "warning" | "error"): void;
	};
	/** pi's models, with models.json overrides merged in. Absent on an older pi. */
	modelRegistry?: ModelLookup;
}

export interface SessionStartEvent {
	/** "startup" only when pi itself starts; also "new", "resume", "fork", "reload". */
	reason: string;
}

// Optional, like status.ts: an older pi without events just never runs these.
export interface SessionStartPi {
	on?: (
		event: "session_start",
		handler: (event: SessionStartEvent, ctx: SessionStartContext) => Promise<void>,
	) => void;
}
