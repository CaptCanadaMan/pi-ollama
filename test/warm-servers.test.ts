import { afterEach, describe, expect, it, vi } from "vitest";

// The config module is mocked so nothing here touches the real ~/.pi file.
vi.mock("../src/config.js", () => ({
	loadPersistedConfig: () => ({}),
	savePersistedConfig: () => undefined,
}));

const { createServerReadiness, registerWarmup } = await import("../src/warm.js");
import { discoverAll, discoverPinned } from "../src/discovery.js";
import { loadModelConfig } from "../src/model-config.js";
import { settings } from "./fixtures.js";

// Readiness is per server (forge #18). A warm-up waits for the server its
// model is on, so switching between a model on the default server and one
// pinned to a named server waits on the right one each time.

const JETSON = "http://10.0.0.5:11434";

type Handler = (event: unknown, ctx: unknown) => unknown;

const local = { id: "qwen3:8b", api: "ollama-native", provider: "ollama", contextWindow: 8192, baseUrl: settings.baseUrl };
const pinned = { id: "gemma4:12b", api: "ollama-native", provider: "ollama", contextWindow: 8192, baseUrl: JETSON };

/** Both servers answer; every warm-up is recorded with the server it went to. */
function stubOllama() {
	const warmUps: Array<{ server: string; model: string }> = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: RequestInit) => {
			if (url.endsWith("/api/ps")) return Response.json({ models: [] });
			const body = JSON.parse(String(init?.body)) as { model: string; keep_alive?: unknown };
			if (body.keep_alive !== 0) warmUps.push({ server: new URL(url).origin, model: body.model });
			return Response.json({ done: true, done_reason: "load" });
		}),
	);
	return warmUps;
}

function setup() {
	const handlers = new Map<string, Handler>();
	const pi = { on: (event: string, handler: Handler) => handlers.set(event, handler) };
	const ready = createServerReadiness();
	registerWarmup(pi, { ...settings }, { whenReady: ready.whenReady, settleMs: 0 });
	const ui = { setStatus: () => undefined };
	return {
		ready,
		sessionStart: (m: object) => handlers.get("session_start")?.({ reason: "startup" }, { model: m, ui }),
		selectModel: (m: object) => handlers.get("model_select")?.({ model: m }, { model: m, ui }),
	};
}

const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));

afterEach(() => vi.unstubAllGlobals());

describe("readiness per server", () => {
	it("releases only the waiters for the server that was marked, and stays marked", async () => {
		const ready = createServerReadiness();
		const released: string[] = [];
		void ready.whenReady(settings.baseUrl).then(() => released.push("default"));
		void ready.whenReady(JETSON).then(() => released.push("jetson"));

		ready.markReady(JETSON);
		ready.markReady(JETSON);
		await settle(5);
		expect(released).toEqual(["jetson"]);

		await ready.whenReady(JETSON);
		ready.markReady(settings.baseUrl);
		await settle(5);
		expect(released).toEqual(["jetson", "default"]);
	});

	it("treats an address with a trailing slash as the same server", async () => {
		const ready = createServerReadiness();
		ready.markReady(`${JETSON}/`);

		await expect(Promise.race([ready.whenReady(JETSON), settle(20).then(() => "waiting")])).resolves.toBeUndefined();
	});
});

describe("switching between a default-server model and a pinned one", () => {
	it("waits on the pinned model's server after switching to it, and on the default server after switching back", async () => {
		const warmUps = stubOllama();
		const { ready, sessionStart, selectModel } = setup();

		// Neither server has answered: nothing goes out for either model.
		sessionStart(local);
		selectModel(pinned);
		await settle();
		expect(warmUps).toEqual([]);

		// The default server answering doesn't release the pinned model...
		ready.markReady(settings.baseUrl);
		await settle();
		expect(warmUps).toEqual([]);

		// ...its own server does. The warm-up for the model that was left stays dropped.
		ready.markReady(JETSON);
		await vi.waitFor(() => expect(warmUps).toEqual([{ server: JETSON, model: "gemma4:12b" }]));

		selectModel(local);
		await vi.waitFor(() => expect(warmUps).toHaveLength(2));
		expect(warmUps[1]).toEqual({ server: settings.baseUrl, model: "qwen3:8b" });
	});

	it("holds a switch back to the default-server model until the default server answers", async () => {
		const warmUps = stubOllama();
		const { ready, sessionStart, selectModel } = setup();
		ready.markReady(JETSON);

		sessionStart(pinned);
		await vi.waitFor(() => expect(warmUps).toHaveLength(1));
		selectModel(local);
		await settle();
		expect(warmUps).toEqual([{ server: JETSON, model: "gemma4:12b" }]);

		ready.markReady(settings.baseUrl);

		await vi.waitFor(() => expect(warmUps).toHaveLength(2));
		expect(warmUps[1]).toEqual({ server: settings.baseUrl, model: "qwen3:8b" });
	});
});

describe("which named servers discovery says answered", () => {
	const STUDIO = "https://studio.home/ollama";
	const config = loadModelConfig({
		servers: { jetson: { host: "10.0.0.5" }, studio: { host: STUDIO } },
		models: {
			"gemma4:12b": { server: "jetson" },
			"nomic-embed": { server: "jetson" },
			"muse-glimmer:30b": { server: "studio" },
		},
	}).config;

	/** What each server does with /api/show, by model; the default server refuses connections. */
	function stubShow(replies: Record<string, Record<string, () => Response>>) {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				const base = Object.keys(replies).find((b) => url === `${b}/api/show`);
				if (!base) throw new TypeError("fetch failed");
				const { name } = JSON.parse(String(init?.body)) as { name: string };
				return (replies[base]?.[name] ?? (() => new Response('{"error":"not found"}', { status: 404 })))();
			}),
		);
	}
	const chat = () => Response.json({ capabilities: ["completion"] });
	const embedding = () => Response.json({ capabilities: ["embedding"] });
	const broken = () => new Response('{"error":"boom"}', { status: 500 });

	it("lists a server that described a model, and leaves out one that couldn't be reached", async () => {
		stubShow({ [JETSON]: { "gemma4:12b": chat, "nomic-embed": chat } });

		const { answered } = await discoverPinned(config, []);

		expect(answered).toEqual([JETSON]);
	});

	it("lists a server once that only said a model isn't there or can't chat", async () => {
		stubShow({ [JETSON]: { "nomic-embed": embedding }, [STUDIO]: {} });

		const { answered } = await discoverPinned(config, []);

		expect(answered.sort()).toEqual([JETSON, STUDIO].sort());
	});

	it("leaves out a server that only answered with an error status", async () => {
		stubShow({ [JETSON]: { "gemma4:12b": broken, "nomic-embed": broken } });

		const { answered } = await discoverPinned(config, []);

		expect(answered).toEqual([]);
	});

	it("is passed up by discoverAll even when the default server is down", async () => {
		stubShow({ [JETSON]: { "gemma4:12b": chat } });

		const result = await discoverAll({ baseUrl: "http://ollama.test" }, config, []);

		expect(result.defaultError).toBeDefined();
		expect(result.answeredServers).toEqual([JETSON]);
	});
});
