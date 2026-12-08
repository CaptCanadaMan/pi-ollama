// Which of pi's run modes a handler is in, as far as this extension cares.
//
// pi's mode table (docs/extensions.md, "Mode Behavior"):
//   tui   - ctx.mode "tui",   hasUI true:  a person at a terminal.
//   rpc   - ctx.mode "rpc",   hasUI true:  dialogs and notifications travel to
//           the driving program over the extension UI sub-protocol.
//   json  - ctx.mode "json",  hasUI false.
//   print - ctx.mode "print", hasUI false.
//
// So hasUI says "something will receive UI calls", not "a person is watching a
// terminal". Anything that only makes sense in a terminal - a question at
// startup, a spinner, a live figure - asks isTerminal instead.

export interface ModeContext {
	/** pi's run mode. Absent on a pi from before ctx.mode existed. */
	mode?: string;
	hasUI?: boolean;
}

/**
 * True in pi's terminal UI. A pi too old to report its mode counts as a
 * terminal unless it says it has no UI, which is how it behaved before.
 */
export function isTerminal(ctx: ModeContext): boolean {
	return ctx.mode === undefined ? ctx.hasUI !== false : ctx.mode === "tui";
}
