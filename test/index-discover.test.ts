import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import extension from "../src/index.js";

// The whole extension, loaded the way pi loads it, with `discover` in the
// config file (forge #15). pi's agent directory is a throwaway folder, so the
// real ~/.pi is never read or written; the network is a stubbed fetch.

const HOST = "http://ollama.test";
const SERVER_HAS = ["gemma4:12b", "gemma4:26b", "qwen3:8b"];

type Handler = (args: string, ctx: unknown) => void | Promise<void>;

let agentDir: string;

function stubServer() {
	const calls: string[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: RequestInit) => {
			if (url === `${HOST}/api/tags`) {
				calls.push("/api/tags");
				return Response.json({ models: SERVER_HAS.map((name) => ({ name })) });
			}
			if (url === `${HOST}/api/show`) {
				const { name } = JSON.parse(String(init?.body)) as { name: string };
				calls.push(`/api/show ${name}`);
				if (SERVER_HAS.includes(name)) return Response.json({ capabilities: ["completion", "tools"] });
				return new Response(`{"error":"model '${name}' not found"}`, { status: 404 });
			}
			return new Response("unexpected request", { status: 599 });
		}),
	);
	return calls;
}

/** Load the extension into a stand-in for pi and hand back what it registered. */
async function load(config: object) {
	writeFileSync(join(agentDir, "pi-ollama.json"), JSON.stringify(config));
	const registered: string[][] = [];
	const commands = new Map<string, Handler>();
	const events = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	await extension({
		registerProvider: (_name: string, provider: { models: Array<{ id: string }> }) =>
			registered.push(provider.models.map((m) => m.id)),
		unregisterProvider: () => undefined,
		registerCommand: (name: string, command: { handler: Handler }) => commands.set(name, command.handler),
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) =>
			events.set(event, [...(events.get(event) ?? []), handler]),
		appendEntry: () => undefined,
	} as unknown as Parameters<typeof extension>[0]);

	const run = async (name: string) => {
		const notify = vi.fn();
		await commands.get(name)?.("", { ui: { notify } });
		return notify.mock.calls.map(([text]) => String(text)).join("\n");
	};
	/** What the extension tells the user when a session starts in a terminal. */
	const startSession = async () => {
		const notify = vi.fn();
		const ctx = { hasUI: true, mode: "tui", ui: { notify, setStatus: () => undefined }, model: undefined };
		for (const handler of events.get("session_start") ?? []) await handler({ reason: "startup" }, ctx);
		return notify.mock.calls.map(([text]) => String(text)).join("\n");
	};
	return { registered, run, startSession };
}

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "pi-ollama-test-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("OLLAMA_HOST", HOST);
	vi.stubEnv("OLLAMA_API_KEY", "");
	// Warm-up would send its own requests; it has its own tests.
	vi.stubEnv("OLLAMA_NATIVE_WARM", "0");
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(agentDir, { recursive: true, force: true });
});

describe("loading the extension with discover set", () => {
	it("makes one /api/show request, no /api/tags request, and offers pi that model only", async () => {
		const calls = stubServer();

		const { registered } = await load({ discover: ["gemma4:12b"] });

		expect(calls).toEqual(["/api/show gemma4:12b"]);
		expect(registered).toEqual([["gemma4:12b"]]);
	});

	it("reports a named model the server doesn't have when the session starts", async () => {
		stubServer();

		const { registered, startSession } = await load({ discover: ["gemma4:12b", "gemma4:99b"] });

		expect(registered).toEqual([["gemma4:12b"]]);
		expect(await startSession()).toContain(
			`pi-ollama config: discover names "gemma4:99b", which ${HOST} doesn't have - not registered`,
		);
	});

	it("/ollama-refresh looks up the named models again, still without /api/tags", async () => {
		const calls = stubServer();
		const { registered, run } = await load({ discover: ["gemma4:12b", "qwen3:8b"] });
		calls.length = 0;

		const text = await run("ollama-refresh");

		expect([...calls].sort()).toEqual(["/api/show gemma4:12b", "/api/show qwen3:8b"]);
		expect(registered.at(-1)).toEqual(["gemma4:12b", "qwen3:8b"]);
		expect(text).toContain("2 model(s) registered");
	});
});

describe("loading the extension without discover", () => {
	it("lists everything the server has, as before", async () => {
		const calls = stubServer();

		const { registered } = await load({});

		expect(calls[0]).toBe("/api/tags");
		expect(calls).toHaveLength(1 + SERVER_HAS.length);
		expect(registered).toEqual([SERVER_HAS]);
	});

	it("does the same when discover can't be used, and says why at startup", async () => {
		const calls = stubServer();

		const { registered, startSession } = await load({ discover: [] });

		expect(calls[0]).toBe("/api/tags");
		expect(registered).toEqual([SERVER_HAS]);
		expect(await startSession()).toContain(
			"pi-ollama config: discover = [] names no models - ignored, every model is discovered",
		);
	});
});
