import { afterEach, describe, expect, it, vi } from "vitest";
import { type DiscoveredModel, discoverAll } from "../src/discovery.js";
import { formatIssue, loadModelConfig } from "../src/model-config.js";

// With `discover` set (forge #15) only the named models are looked up: one
// /api/show each on the default server and no /api/tags. The stub answers
// /api/tags too, with more models than are named, so a full listing would
// show up both in the calls and in what gets registered.

const DEFAULT = "http://ollama.test";
const JETSON = "http://10.0.0.5:11434";

const CHAT = { capabilities: ["completion", "tools"], model_info: { "gemma4.context_length": 131072 } };
const EMBEDDING = { capabilities: ["embedding"] };

interface Call {
	url: string;
	model?: string;
	auth: string | null;
}

/** `servers` maps a base URL to the models it has; a server mapped to "down" refuses connections. */
function stubServers(servers: Record<string, Record<string, object> | "down">) {
	const calls: Call[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: RequestInit) => {
			const base = Object.keys(servers).find((b) => url.startsWith(`${b}/`));
			const model = init?.body ? (JSON.parse(String(init.body)) as { name: string }).name : undefined;
			calls.push({ url, ...(model && { model }), auth: new Headers(init?.headers).get("Authorization") });
			const has = base ? servers[base] : undefined;
			if (!base || !has) return new Response("wrong server", { status: 599 });
			if (has === "down") throw new TypeError("fetch failed");
			if (url.endsWith("/api/tags")) {
				return Response.json({ models: Object.keys(has).map((name) => ({ name })) });
			}
			const reply = model ? has[model] : undefined;
			if (reply) return Response.json(reply);
			return new Response(`{"error":"model '${model}' not found"}`, { status: 404 });
		}),
	);
	return calls;
}

const config = (raw: object) => loadModelConfig(raw).config;

const cachedModel = (id: string, baseUrl?: string): DiscoveredModel => ({
	id,
	name: id,
	tools: true,
	vision: false,
	reasoning: false,
	contextWindow: 32768,
	maxTokens: 8192,
	...(baseUrl && { baseUrl }),
});

afterEach(() => vi.unstubAllGlobals());

describe("discoverAll with discover set", () => {
	it("asks for the one named model and nothing else", async () => {
		const calls = stubServers({ [DEFAULT]: { "gemma4:12b": CHAT, "gemma4:26b": CHAT, "qwen3:8b": CHAT } });

		const result = await discoverAll({ baseUrl: DEFAULT }, config({ discover: ["gemma4:12b"] }), []);

		expect(calls).toEqual([{ url: `${DEFAULT}/api/show`, model: "gemma4:12b", auth: null }]);
		expect(result.models).toEqual([
			expect.objectContaining({ id: "gemma4:12b", tools: true, contextWindow: 131072, contextWindowKnown: true }),
		]);
		expect(result.models[0]?.baseUrl).toBeUndefined();
		expect(result.issues).toEqual([]);
		expect(result.defaultError).toBeUndefined();
	});

	it("registers the named models in the order they were written", async () => {
		stubServers({ [DEFAULT]: { "gemma4:12b": CHAT, "gemma4:26b": CHAT, "qwen3:8b": CHAT } });

		const result = await discoverAll({ baseUrl: DEFAULT }, config({ discover: ["qwen3:8b", "gemma4:12b"] }), []);

		expect(result.models.map((m) => m.id)).toEqual(["qwen3:8b", "gemma4:12b"]);
	});

	it("reports a name the server doesn't have, and registers nothing under it", async () => {
		const calls = stubServers({ [DEFAULT]: { "gemma4:12b": CHAT } });

		const result = await discoverAll(
			{ baseUrl: DEFAULT },
			config({ discover: ["gemma4:12b", "gemma4:99b"] }),
			// Even a cached entry is not used: the server answered that it has no such model.
			[cachedModel("gemma4:99b")],
		);

		expect(calls.map((c) => c.url)).toEqual([`${DEFAULT}/api/show`, `${DEFAULT}/api/show`]);
		expect(result.models.map((m) => m.id)).toEqual(["gemma4:12b"]);
		expect(result.issues).toEqual([
			{
				severity: "warning",
				path: "discover",
				message: `names "gemma4:99b", which ${DEFAULT} doesn't have - not registered`,
			},
		]);
		expect(result.issues.map(formatIssue)).toEqual([
			`pi-ollama config: discover names "gemma4:99b", which ${DEFAULT} doesn't have - not registered`,
		]);
		// The server was reached, so this is a config problem and not an outage.
		expect(result.defaultError).toBeUndefined();
	});

	it("leaves out a named model that can't chat, and says so", async () => {
		stubServers({ [DEFAULT]: { "nomic-embed": EMBEDDING } });

		const result = await discoverAll({ baseUrl: DEFAULT }, config({ discover: ["nomic-embed"] }), []);

		expect(result.models).toEqual([]);
		expect(result.issues).toEqual([
			{
				severity: "warning",
				path: "discover",
				message: `names "nomic-embed", which is not a chat model on ${DEFAULT} - not registered`,
			},
		]);
		expect(result.defaultError).toBeUndefined();
	});

	it("falls back to the cached named models when the server can't be reached", async () => {
		const calls = stubServers({ [DEFAULT]: "down" });
		const cached = [
			cachedModel("gemma4:26b"),
			cachedModel("gemma4:12b"),
			// Same name, but from a named server: never stands in for the default one.
			cachedModel("qwen3:8b", JETSON),
		];

		const result = await discoverAll(
			{ baseUrl: DEFAULT },
			config({ discover: ["gemma4:12b", "qwen3:8b"] }),
			cached,
		);

		expect(calls.some((c) => c.url.endsWith("/api/tags"))).toBe(false);
		expect(result.models).toEqual([cachedModel("gemma4:12b")]);
		expect(result.defaultError).toBeInstanceOf(TypeError);
		// An outage is reported once, as the outage - not as a problem with each name.
		expect(result.issues).toEqual([]);
	});

	it("treats a refused request as the server failing, not as a missing model", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response('{"error":"unauthorized"}', { status: 401 })),
		);

		const result = await discoverAll({ baseUrl: DEFAULT }, config({ discover: ["gemma4:12b"] }), [
			cachedModel("gemma4:12b"),
		]);

		expect(result.models).toEqual([cachedModel("gemma4:12b")]);
		expect(String(result.defaultError)).toContain("HTTP 401");
		expect(result.issues).toEqual([]);
	});

	it("keeps the models that answered when one lookup fails on a server that is up", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: string, init?: RequestInit) => {
				const { name } = JSON.parse(String(init?.body)) as { name: string };
				if (name === "gemma4:12b") return Response.json(CHAT);
				return new Response('{"error":"llama runner busy"}', { status: 500 });
			}),
		);

		const result = await discoverAll(
			{ baseUrl: DEFAULT },
			config({ discover: ["gemma4:12b", "qwen3:8b", "gemma4:26b"] }),
			[cachedModel("qwen3:8b")],
		);

		expect(result.models.map((m) => m.id)).toEqual(["gemma4:12b", "qwen3:8b"]);
		expect(result.defaultError).toBeUndefined();
		expect(result.issues.map((i) => i.message)).toEqual([
			`names "qwen3:8b", but its lookup on ${DEFAULT} failed (Ollama /api/show returned HTTP 500: llama runner busy) - using the cached entry`,
			`names "gemma4:26b", but its lookup on ${DEFAULT} failed (Ollama /api/show returned HTTP 500: llama runner busy) - not registered`,
		]);
	});

	it("registers a pinned model too, asking its own server without the API key", async () => {
		const calls = stubServers({
			[DEFAULT]: { "gemma4:12b": CHAT, "gemma4:26b": CHAT },
			[JETSON]: { "qwen3:8b": CHAT },
		});

		const result = await discoverAll(
			{ baseUrl: DEFAULT, apiKey: "sk-home" },
			config({
				discover: ["gemma4:12b"],
				servers: { jetson: { host: "10.0.0.5" } },
				models: { "qwen3:8b": { server: "jetson" } },
			}),
			[],
		);

		expect(result.models.map((m) => [m.id, m.baseUrl])).toEqual([
			["gemma4:12b", undefined],
			["qwen3:8b", JETSON],
		]);
		expect(result.issues).toEqual([]);
		expect([...calls].sort((a, b) => a.url.localeCompare(b.url))).toEqual([
			{ url: `${JETSON}/api/show`, model: "qwen3:8b", auth: null },
			{ url: `${DEFAULT}/api/show`, model: "gemma4:12b", auth: "Bearer sk-home" },
		]);
	});

	it("doesn't ask the default server for a named model that is pinned elsewhere", async () => {
		const calls = stubServers({ [DEFAULT]: {}, [JETSON]: { "qwen3:8b": CHAT } });

		const result = await discoverAll(
			{ baseUrl: DEFAULT },
			config({
				discover: ["qwen3:8b"],
				servers: { jetson: { host: "10.0.0.5" } },
				models: { "qwen3:8b": { server: "jetson" } },
			}),
			[],
		);

		expect(calls).toEqual([{ url: `${JETSON}/api/show`, model: "qwen3:8b", auth: null }]);
		expect(result.models.map((m) => [m.id, m.baseUrl])).toEqual([["qwen3:8b", JETSON]]);
		expect(result.issues).toEqual([]);
		expect(result.defaultError).toBeUndefined();
	});
});

describe("discoverAll with an unusable discover", () => {
	it.each([
		["an empty list", []],
		["a string", "gemma4:12b"],
		["a list with a non-name in it", ["gemma4:12b", 7]],
	])("runs the full discovery for %s", async (_what, value) => {
		const calls = stubServers({ [DEFAULT]: { "gemma4:12b": CHAT, "gemma4:26b": CHAT } });
		const loaded = loadModelConfig({ discover: value });

		const result = await discoverAll({ baseUrl: DEFAULT }, loaded.config, []);

		expect(loaded.issues.map((i) => i.path)).toEqual(["discover"]);
		expect(calls[0]?.url).toBe(`${DEFAULT}/api/tags`);
		expect(result.models.map((m) => m.id)).toEqual(["gemma4:12b", "gemma4:26b"]);
	});
});
