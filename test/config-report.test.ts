import { describe, expect, it, vi } from "vitest";
import { registerConfigReporting } from "../src/config-report.js";
import type { ConfigIssue } from "../src/model-config.js";

// Problems in the hand-edited config file are shown in pi when it starts
// (GH-14), so a typo is never a silently ignored setting.

type Handler = (event: { reason: string }, ctx: unknown) => Promise<void>;

function setup(issues: ConfigIssue[]) {
	let handler: Handler | undefined;
	registerConfigReporting({ on: (_event, h) => (handler = h as Handler) }, () => issues);
	const notify = vi.fn();
	return {
		notify,
		// `mode` is left off unless a test gives one, like a pi from before ctx.mode.
		start: (reason = "startup", hasUI = true, mode?: string) =>
			handler?.({ reason }, { hasUI, ...(mode ? { mode } : {}), ui: { notify } }),
	};
}

const issues: ConfigIssue[] = [
	{ severity: "error", path: 'models["gemma4:12b"].warm', message: '= "yes" must be true or false - ignored' },
	{ severity: "warning", path: 'models["gemma4:12b"].colour', message: "is not a known setting - ignored" },
];

describe("config problems at startup", () => {
	it("shows each one in pi, errors as errors and warnings as warnings", async () => {
		const { notify, start } = setup(issues);

		await start();

		expect(notify.mock.calls).toEqual([
			['pi-ollama config: models["gemma4:12b"].warm = "yes" must be true or false - ignored', "error"],
			['pi-ollama config: models["gemma4:12b"].colour is not a known setting - ignored', "warning"],
		]);
	});

	it("hands the session's context to whoever collects the problems", async () => {
		let handler: Handler | undefined;
		const seen: unknown[] = [];
		registerConfigReporting({ on: (_event, h) => (handler = h as Handler) }, (ctx) => {
			seen.push(ctx);
			return [];
		});
		const ctx = { hasUI: true, ui: { notify: vi.fn() } };

		await handler?.({ reason: "startup" }, ctx);

		expect(seen).toEqual([ctx]);
	});

	it("says nothing when the file is fine", async () => {
		const { notify, start } = setup([]);
		await start();
		expect(notify).not.toHaveBeenCalled();
	});

	it("reports once, when pi starts, not on every new or resumed session", async () => {
		const { notify, start } = setup(issues);
		await start("new");
		await start("resume");
		expect(notify).not.toHaveBeenCalled();
	});

	// forge #16: a program driving pi over RPC may never read stderr, and
	// notifications reach it over the extension UI protocol.
	it("over RPC, sends each one as a notification, not to stderr", async () => {
		const { notify, start } = setup(issues);
		const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);

		await start("startup", true, "rpc");

		expect(notify.mock.calls).toEqual([
			['pi-ollama config: models["gemma4:12b"].warm = "yes" must be true or false - ignored', "error"],
			['pi-ollama config: models["gemma4:12b"].colour is not a known setting - ignored', "warning"],
		]);
		expect(write).not.toHaveBeenCalled();
		write.mockRestore();
	});

	it("writes to stderr when there is no UI to show it in", async () => {
		const { notify, start } = setup(issues.slice(0, 1));
		const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);

		await start("startup", false);

		expect(notify).not.toHaveBeenCalled();
		expect(write).toHaveBeenCalledWith(
			'pi-ollama config: models["gemma4:12b"].warm = "yes" must be true or false - ignored\n',
		);
		write.mockRestore();
	});
});
