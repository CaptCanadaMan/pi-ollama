import { afterEach, describe, expect, it, vi } from "vitest";
import type { PersistedConfig } from "../src/config.js";

// The config module is mocked so approvals never touch the real ~/.pi file.
let saved: PersistedConfig | undefined;
const stored: PersistedConfig = { keepAlive: "1h" };
vi.mock("../src/config.js", () => ({
	loadPersistedConfig: () => ({ ...stored }),
	savePersistedConfig: (c: PersistedConfig) => {
		saved = c;
	},
}));

const { registerApiKeyApproval } = await import("../src/api-key-approval.js");
const { keyFingerprint } = await import("../src/settings.js");
const { serverVersion, targetFor } = await import("../src/ollama-client.js");

type SessionStart = (event: { reason: string }, ctx: unknown) => Promise<void>;

const home = "http://ollama.home:11434";

function setup(answer: string | undefined, apiKeyStatus: "none" | "approved" | "unapproved") {
	let onStart: SessionStart | undefined;
	const pi = {
		on: (event: string, handler: SessionStart) => {
			if (event === "session_start") onStart = handler;
		},
	};
	const settings = {
		baseUrl: home,
		numCtx: 32768,
		ghostRetries: 2,
		throughput: true,
		apiKeyStatus,
		apiKey: undefined as string | undefined,
	};
	const refresh = vi.fn(async () => []);
	registerApiKeyApproval(pi, settings, refresh, "sk-home");
	const select = vi.fn(async () => answer);
	const notify = vi.fn();
	// `mode` is left off unless a test gives one, like a pi from before ctx.mode.
	const start = (reason = "startup", hasUI = true, mode?: string) =>
		onStart?.({ reason }, { hasUI, ...(mode ? { mode } : {}), ui: { select, notify } });
	return { settings, refresh, select, notify, start };
}

afterEach(() => {
	saved = undefined;
});

describe("approving OLLAMA_API_KEY for this host", () => {
	it("on yes, remembers the host and a fingerprint (never the key), then uses the key", async () => {
		const { settings, refresh, select, start } = setup("Yes, send it to this server", "unapproved");

		await start();

		expect(select).toHaveBeenCalledTimes(1);
		expect(saved).toEqual({
			keepAlive: "1h",
			apiKeyApproval: { host: home, fingerprint: keyFingerprint("sk-home") },
		});
		expect(JSON.stringify(saved)).not.toContain("sk-home");
		expect(settings.apiKey).toBe("sk-home");
		expect(settings.apiKeyStatus).toBe("approved");
		expect(refresh).toHaveBeenCalledTimes(1);
	});

	it("on no, saves nothing and keeps the key back", async () => {
		const { settings, refresh, start } = setup("No, not this session", "unapproved");

		await start();

		expect(saved).toBeUndefined();
		expect(settings.apiKey).toBeUndefined();
		expect(settings.apiKeyStatus).toBe("unapproved");
		expect(refresh).not.toHaveBeenCalled();
	});

	it("doesn't ask when the key is already approved for this host", async () => {
		const { select, start } = setup("Yes, send it to this server", "approved");

		await start();

		expect(select).not.toHaveBeenCalled();
	});

	it("never asks, and never sends the key, without a UI (rpc/print modes)", async () => {
		const { settings, select, start } = setup("Yes, send it to this server", "unapproved");

		await start("startup", false);

		expect(select).not.toHaveBeenCalled();
		expect(settings.apiKey).toBeUndefined();
	});

	it.each(["new", "resume", "fork", "reload"])(
		"asks only when pi starts, not on a %s session",
		async (reason) => {
			const { select, start } = setup("Yes, send it to this server", "unapproved");

			await start(reason);

			expect(select).not.toHaveBeenCalled();
		},
	);

	it("reports, rather than throws, when discovery with the approved key fails", async () => {
		const { refresh, notify, start } = setup("Yes, send it to this server", "unapproved");
		refresh.mockRejectedValueOnce(new Error("The key in OLLAMA_API_KEY was rejected"));

		await expect(start()).resolves.toBeUndefined();

		expect(notify).toHaveBeenCalledWith(
			expect.stringContaining("The key in OLLAMA_API_KEY was rejected"),
			"error",
		);
	});
});

// forge #16: over RPC there is a UI but nobody at a terminal to ask, so the
// saved approval decides and one notice says how to give it.
describe("OLLAMA_API_KEY is unapproved and pi is driven over RPC", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("doesn't ask; says once that the key was held back and how to approve it", async () => {
		const { settings, refresh, select, notify, start } = setup(
			"Yes, send it to this server",
			"unapproved",
		);

		await start("startup", true, "rpc");

		expect(select).not.toHaveBeenCalled();
		expect(saved).toBeUndefined();
		expect(settings.apiKeyStatus).toBe("unapproved");
		expect(refresh).not.toHaveBeenCalled();
		expect(notify).toHaveBeenCalledTimes(1);
		const [message, type] = notify.mock.calls[0]!;
		expect(message).toContain(`not approved for ${home}`);
		expect(message).toMatch(/was not sent/);
		expect(message).toMatch(/terminal/);
		expect(message).not.toContain("sk-home");
		expect(type).toBe("warning");
	});

	it("sends no key on the requests that follow", async () => {
		const { settings, start } = setup("Yes, send it to this server", "unapproved");
		const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
			Response.json({ version: "0.34.4" }),
		);
		vi.stubGlobal("fetch", fetchMock);

		await start("startup", true, "rpc");
		await serverVersion(targetFor(settings));

		expect(fetchMock).toHaveBeenCalledTimes(1);
		const headers = new Headers(fetchMock.mock.calls[0]![1]?.headers);
		expect(headers.has("Authorization")).toBe(false);
	});

	it("says nothing when the key is already approved, or on a resumed session", async () => {
		const approved = setup("Yes, send it to this server", "approved");
		const resumed = setup("Yes, send it to this server", "unapproved");

		await approved.start("startup", true, "rpc");
		await resumed.start("resume", true, "rpc");

		expect(approved.notify).not.toHaveBeenCalled();
		expect(resumed.notify).not.toHaveBeenCalled();
	});

	it("still asks in pi's terminal UI when pi reports its mode", async () => {
		const { settings, select, start } = setup("Yes, send it to this server", "unapproved");

		await start("startup", true, "tui");

		expect(select).toHaveBeenCalledTimes(1);
		expect(settings.apiKey).toBe("sk-home");
	});
});
