import { describe, expect, it } from "vitest";
import { isTerminal } from "../src/mode.js";

// pi's mode table: tui and rpc both have a UI, json and print don't. Only tui
// is a person at a terminal.

describe("is this pi's terminal UI", () => {
	it.each([
		[{ mode: "tui", hasUI: true }, true],
		[{ mode: "rpc", hasUI: true }, false],
		[{ mode: "json", hasUI: false }, false],
		[{ mode: "print", hasUI: false }, false],
	])("follows pi's mode when it reports one (%j)", (ctx, expected) => {
		expect(isTerminal(ctx)).toBe(expected);
	});

	it.each([
		[{ hasUI: true }, true],
		[{}, true],
		[{ hasUI: false }, false],
	])("on an older pi with no mode, is a terminal unless there is no UI (%j)", (ctx, expected) => {
		expect(isTerminal(ctx)).toBe(expected);
	});
});
