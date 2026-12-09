import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OllamaLauncher } from "../src/autostart.js";
import { createExtension } from "../src/index.js";
import { keyFingerprint } from "../src/settings.js";

// The whole extension, loaded the way pi loads it, with a model pinned to a
// named server (forge #18). A warm-up waits for the server its own model is
// on: the default server being down doesn't hold back a pinned model whose
// server answered, and a named server being down holds back only its models.
// pi's agent directory is a throwaway folder and the network is a stubbed
// fetch with one entry per server.

const HOST = "http://ollama.test";
const JETSON = "http://10.0.0.5:11434";
const KEY = "sk-home";

type Pi = Parameters<typeof createExtension>[0];
type Listener = (event: unknown, ctx: unknown) => unknown;
type Command = (args: string, ctx: unknown) => void | Promise<void>;
/** What a server says to /api/show for one model. */
type Show = "chat" | "embedding" | "missing" | "broken";

interface Server {
	up: boolean;
	/** Every model it is asked about, and what it says. Unlisted = missing. */
	models: Record<string, Show>;
}

interface WarmUp {
	server: string;
	model: string;
	auth: string | null;
}

let agentDir: string;

function stubServers(servers: Record<string, Server>) {
	const warmUps: WarmUp[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: RequestInit) => {
			const origin = new URL(url).origin;
			const path = url.slice(origin.length);
			const server = servers[origin];
			if (!server) return new Response("wrong server", { status: 599 });
			if (!server.up) {
				throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
			}
			const chatModels = Object.keys(server.models).filter((id) => server.models[id] === "chat");
			if (path === "/api/tags") return Response.json({ models: chatModels.map((name) => ({ name })) });
			if (path === "/api/ps") return Response.json({ models: [] });
			if (path === "/api/show") {
				const { name } = JSON.parse(String(init?.body)) as { name: string };
				const show = server.models[name] ?? "missing";
				if (show === "chat") return Response.json({ capabilities: ["completion", "tools"] });
				if (show === "embedding") return Response.json({ capabilities: ["embedding"] });
				if (show === "broken") return new Response('{"error":"boom"}', { status: 500 });
				return new Response(`{"error":"model '${name}' not found"}`, { status: 404 });
			}
			if (path === "/api/chat") {
				const { model } = JSON.parse(String(init?.body)) as { model: string };
				warmUps.push({ server: origin, model, auth: new Headers(init?.headers).get("Authorization") });
				return Response.json({ done: true, done_reason: "load" });
			}
			return new Response("unexpected request", { status: 599 });
		}),
	);
	return warmUps;
}

/** A launcher that must never be used: the default server here is not on this machine. */
const noLauncher = {
	locate: () => undefined,
	launch: () => {
		throw new Error("nothing here should start Ollama");
	},
	waitUntilUp: async () => false,
	logPath: "/nowhere",
	manualHint: "",
	description: "",
} satisfies OllamaLauncher;

const PINNED = {
	servers: { jetson: { host: "10.0.0.5:11434" } },
	models: { "gemma4:12b": { server: "jetson" } },
};

/** Load the extension into a stand-in for pi, with the given config file. */
async function load(config: object = PINNED) {
	writeFileSync(
		join(agentDir, "pi-ollama.json"),
		JSON.stringify({ apiKeyApproval: { host: HOST, fingerprint: keyFingerprint(KEY) }, ...config }),
	);
	const registered: Array<Array<{ id: string }>> = [];
	const events = new Map<string, Listener[]>();
	const commands = new Map<string, Command>();
	await createExtension(
		{
			registerProvider: (_name: string, provider: { models: Array<{ id: string }> }) =>
				registered.push(provider.models),
			unregisterProvider: () => undefined,
			registerCommand: (name: string, command: { handler: Command }) => commands.set(name, command.handler),
			on: (event: string, handler: Listener) => events.set(event, [...(events.get(event) ?? []), handler]),
			appendEntry: () => undefined,
		} as unknown as Pi,
		{ createLauncher: () => noLauncher },
	);
	const ui = { notify: () => undefined, select: async () => "Not now", setStatus: () => undefined };
	return {
		/** A session starts on the model with this id, as pi has it registered. */
		startSessionOn: async (id: string) => {
			const model = registered.at(-1)?.find((m) => m.id === id);
			expect(model, `${id} is registered`).toBeDefined();
			for (const handler of events.get("session_start") ?? []) {
				await handler({ reason: "startup" }, { hasUI: true, mode: "tui", ui, model });
			}
		},
		refresh: async () => {
			await commands.get("ollama-refresh")?.("", { ui });
		},
	};
}

/** Long enough for a warm-up that isn't waiting on anything to have gone out. */
const settle = () => new Promise((r) => setTimeout(r, 40));

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "pi-ollama-test-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("OLLAMA_HOST", HOST);
	vi.stubEnv("OLLAMA_API_KEY", KEY);
	vi.stubEnv("OLLAMA_NATIVE_WARM", "1");
	vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(agentDir, { recursive: true, force: true });
});

describe("warming a model pinned to a named server", () => {
	it("warms at session start when the default server is down and its own server answered", async () => {
		const warmUps = stubServers({
			[HOST]: { up: false, models: {} },
			[JETSON]: { up: true, models: { "gemma4:12b": "chat" } },
		});
		const pi = await load();

		await pi.startSessionOn("gemma4:12b");

		await vi.waitFor(() => expect(warmUps).toHaveLength(1));
		await settle();
		expect(warmUps).toEqual([{ server: JETSON, model: "gemma4:12b", auth: null }]);
	});

	it("sends nothing while its server is down, until a refresh reaches that server", async () => {
		const servers = {
			[HOST]: { up: true, models: { "qwen3:8b": "chat" } },
			[JETSON]: { up: true, models: { "gemma4:12b": "chat" } },
		} satisfies Record<string, Server>;
		stubServers(servers);
		await load(); // an earlier run, which leaves the cached entry
		servers[JETSON].up = false;
		const warmUps = stubServers(servers);
		const pi = await load();

		await pi.startSessionOn("gemma4:12b");
		await settle();
		expect(warmUps).toEqual([]);

		// Still down: a refresh that doesn't reach it changes nothing.
		await pi.refresh();
		await settle();
		expect(warmUps).toEqual([]);

		servers[JETSON].up = true;
		await pi.refresh();

		await vi.waitFor(() => expect(warmUps).toHaveLength(1));
		expect(warmUps[0]).toEqual({ server: JETSON, model: "gemma4:12b", auth: null });
	});

	it.each([
		["doesn't have", "missing"],
		["says is not a chat model", "embedding"],
	] as const)(
		"counts its server as up when the server answered about another model, one it %s",
		async (_what, answer) => {
			// The server is answering, but the lookup for gemma4:12b itself fails,
			// so the entry from an earlier run stands in for it.
			const servers = {
				[HOST]: { up: true, models: { "qwen3:8b": "chat" } },
				[JETSON]: { up: true, models: { "gemma4:12b": "chat", "other:1b": answer } },
			} satisfies Record<string, Server>;
			const config = { ...PINNED, models: { ...PINNED.models, "other:1b": { server: "jetson" } } };
			stubServers(servers);
			await load(config);
			const warmUps = stubServers({
				...servers,
				[JETSON]: { up: true, models: { "gemma4:12b": "broken", "other:1b": answer } },
			});
			const pi = await load(config);

			await pi.startSessionOn("gemma4:12b");

			await vi.waitFor(() => expect(warmUps).toHaveLength(1));
			expect(warmUps[0]).toEqual({ server: JETSON, model: "gemma4:12b", auth: null });
		},
	);

	it("doesn't count a server as up when every lookup on it failed without an answer about a model", async () => {
		const servers = {
			[HOST]: { up: true, models: { "qwen3:8b": "chat" } },
			[JETSON]: { up: true, models: { "gemma4:12b": "chat" } },
		} satisfies Record<string, Server>;
		stubServers(servers);
		await load();
		const warmUps = stubServers({ ...servers, [JETSON]: { up: true, models: { "gemma4:12b": "broken" } } });
		const pi = await load();

		await pi.startSessionOn("gemma4:12b");
		await settle();

		expect(warmUps).toEqual([]);
	});
});

describe("warming a model on the default server, with a named server configured", () => {
	it("warms at session start with the key, whether or not the named server is up", async () => {
		const warmUps = stubServers({
			[HOST]: { up: true, models: { "qwen3:8b": "chat" } },
			[JETSON]: { up: false, models: {} },
		});
		const pi = await load();

		await pi.startSessionOn("qwen3:8b");

		await vi.waitFor(() => expect(warmUps).toHaveLength(1));
		expect(warmUps[0]).toEqual({ server: HOST, model: "qwen3:8b", auth: `Bearer ${KEY}` });
	});

	it("waits while the default server is down, even though the named one answered", async () => {
		const servers = {
			[HOST]: { up: true, models: { "qwen3:8b": "chat" } },
			[JETSON]: { up: true, models: { "gemma4:12b": "chat" } },
		} satisfies Record<string, Server>;
		stubServers(servers);
		await load(); // an earlier run, which leaves the cached entry
		servers[HOST].up = false;
		const warmUps = stubServers(servers);
		const pi = await load();

		await pi.startSessionOn("qwen3:8b");
		await settle();
		expect(warmUps).toEqual([]);

		// The first refresh failed; a later one succeeds, as after Ollama is started.
		servers[HOST].up = true;
		await pi.refresh();

		await vi.waitFor(() => expect(warmUps).toHaveLength(1));
		expect(warmUps[0]).toEqual({ server: HOST, model: "qwen3:8b", auth: `Bearer ${KEY}` });
	});
});
