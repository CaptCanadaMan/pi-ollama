// Shows config-file problems (model-config.ts) in pi when it starts, so a typo
// in a hand-edited setting is never just silently ignored (GH-14).

import { type ConfigIssue, formatIssue } from "./model-config.js";
import type { SessionStartContext, SessionStartPi } from "./session-start.js";

/**
 * Report once, at pi's own startup. Whenever there is a UI the problems go
 * through ctx.ui.notify: in a terminal errors show red, and over RPC the
 * notification reaches the driving program, which may never read stderr.
 * Only json and print modes (hasUI false) have no UI; they have no TUI to
 * corrupt either, so there the problems go to stderr.
 *
 * The problems are collected when the session starts and with its context,
 * because some can only be judged against pi's own view of a model.
 */
export function registerConfigReporting(
	pi: SessionStartPi,
	getIssues: (ctx: SessionStartContext) => ConfigIssue[],
): void {
	pi.on?.("session_start", async (event, ctx) => {
		if (event.reason !== "startup") return;
		for (const issue of getIssues(ctx)) {
			if (ctx.hasUI === false) process.stderr.write(`${formatIssue(issue)}\n`);
			else ctx.ui.notify(formatIssue(issue), issue.severity);
		}
	});
}
