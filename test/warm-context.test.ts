import { afterEach, describe, expect, it, vi } from "vitest";

// The config module is mocked so nothing here touches the real ~/.pi file.
vi.mock("../src/config.js", () => ({
	loadPersistedConfig: () => ({}),
	savePersistedConfig: () => undefined,
}));

const { registerWarmup } = await import("../src/warm.js");
import { settings } from "./fixtures.js";

// Ollama can hold a model at a different context size from the num_ctx a
// request carries (forge #21). Before a warm-up that may make Ollama load the
// model again, pi-ollama says so once. It changes nothing else.

const JETSON = "http://10.0.0.5:11434";

type Handler = (event: unknown, ctx: unknown) => unknown;

const qwen = { id: "qwen3.8:latest", api: "ollama-native", provider: "ollama", contextWindow: 8192 };
const pinned = { ...qwen, id: "gemma4:12b", baseUrl: JETSON };

const n = (size: number) => size.toLocaleString();

interface Sent {
	server: string;
	path: string;
	body?: { model: string; keep_alive?: unknown; options?: { num_ctx?: number; num_predict?: number } };
}

/**
 * A stubbed Ollama. `ps` answers /api/ps per server (a thrown error is a
 * failed call); everything sent is recorded in order.
 */
function stubOllama(ps: (server: string) => object[]) {
	const sent: Sent[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: RequestInit) => {
			const { origin: server, pathname: path } = new URL(url);
			if (path === "/api/ps") {
				sent.push({ server, path });
				return Response.json({ models: ps(server) });
			}
			sent.push({ server, path, body: JSON.parse(String(init?.body)) as Sent["body"] });
			return Response.json({ done: true, done_reason: "load" });
		}),
	);
	return {
		sent,
		loads: () => sent.filter((s) => s.path === "/api/chat" && s.body?.keep_alive !== 0),
		unloads: () => sent.filter((s) => s.path === "/api/chat" && s.body?.keep_alive === 0),
	};
}

function setup(ctxExtras: object = {}) {
	const handlers = new Map<string, Handler>();
	const pi = { on: (event: string, handler: Handler) => handlers.set(event, handler) };
	registerWarmup(pi, { ...settings }, { whenReady: async () => {}, settleMs: 0 });
	const notify = vi.fn();
	const ui = { setStatus: () => undefined, notify };
	const ctx = (model: object) => ({ model, ui, mode: "tui", hasUI: true, ...ctxExtras });
	return {
		notify,
		sessionStart: (m: object) => handlers.get("session_start")?.({ reason: "startup" }, ctx(m)),
		selectModel: (m: object) => handlers.get("model_select")?.({ model: m }, ctx(m)),
	};
}

const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));

afterEach(() => vi.unstubAllGlobals());

describe("heads-up before a warm-up that asks for a different context size", () => {
	it("names the model and both sizes when the model is loaded at another size", async () => {
		const ollama = stubOllama(() => [{ name: "qwen3.8:latest", context_length: 2048 }]);
		const { notify, sessionStart } = setup();

		sessionStart(qwen);
		await vi.waitFor(() => expect(ollama.loads()).toHaveLength(1));

		expect(notify).toHaveBeenCalledTimes(1);
		const [text] = notify.mock.calls[0] as [string, string];
		expect(text).toContain("qwen3.8:latest");
		expect(text).toContain(n(2048));
		expect(text).toContain(n(8192));
	});

	it("says what may happen without claiming which, and asks nothing", async () => {
		const ollama = stubOllama(() => [{ name: "qwen3.8:latest", context_length: 2048 }]);
		const { notify, sessionStart } = setup();

		sessionStart(qwen);
		await vi.waitFor(() => expect(ollama.loads()).toHaveLength(1));

		const [text, level] = notify.mock.calls[0] as [string, string];
		expect(level).toBe("info");
		expect(text).toContain("may load the model again at the new size");
		expect(text).toContain("interrupts anything else using it");
		expect(text).toContain("or keep the size it has");
		expect(text).not.toContain("?");
	});

	it("reaches a program driving pi over RPC", async () => {
		const ollama = stubOllama(() => [{ name: "qwen3.8:latest", context_length: 2048 }]);
		const { notify, sessionStart } = setup({ mode: "rpc", hasUI: true });

		sessionStart(qwen);
		await vi.waitFor(() => expect(ollama.loads()).toHaveLength(1));

		expect(notify).toHaveBeenCalledTimes(1);
	});

	it.each([
		["the model is loaded at the size being asked for", () => [{ name: "qwen3.8:latest", context_length: 8192 }]],
		["Ollama doesn't report a size", () => [{ name: "qwen3.8:latest", size_vram: 9.1e9 }]],
		["the model isn't loaded", () => [{ name: "other:1b", context_length: 2048 }]],
		[
			"the /api/ps call fails",
			() => {
				throw new TypeError("fetch failed");
			},
		],
	])("says nothing when %s", async (_case, ps) => {
		const ollama = stubOllama(ps);
		const { notify, sessionStart } = setup();

		sessionStart(qwen);
		await vi.waitFor(() => expect(ollama.loads()).toHaveLength(1));
		await settle();

		expect(notify).not.toHaveBeenCalled();
	});

	it("says it once for the same model and sizes, and again when the sizes change", async () => {
		let loadedAt = 2048;
		const ollama = stubOllama(() => [{ name: "qwen3.8:latest", context_length: loadedAt }]);
		const { notify, sessionStart } = setup();

		sessionStart(qwen);
		await vi.waitFor(() => expect(ollama.loads()).toHaveLength(1));
		await settle();
		sessionStart(qwen);
		await vi.waitFor(() => expect(ollama.loads()).toHaveLength(2));
		await settle();
		expect(notify).toHaveBeenCalledTimes(1);

		loadedAt = 4096;
		sessionStart(qwen);
		await vi.waitFor(() => expect(ollama.loads()).toHaveLength(3));
		await settle();
		expect(notify).toHaveBeenCalledTimes(2);
		expect((notify.mock.calls[1] as [string])[0]).toContain(n(4096));
	});

	it("checks a model on a named server against that server", async () => {
		// The default server holds a model of the same name at another size; the
		// model's own server holds it at the size being asked for.
		const sizes: Record<string, number> = { [settings.baseUrl]: 2048, [JETSON]: 8192 };
		const ollama = stubOllama((server) => [{ name: "gemma4:12b", context_length: sizes[server] }]);
		const { notify, sessionStart } = setup();

		sessionStart(pinned);
		await vi.waitFor(() => expect(ollama.loads()).toHaveLength(1));
		await settle();
		expect(notify).not.toHaveBeenCalled();
		expect(ollama.sent.map((s) => s.server)).toEqual([JETSON, JETSON]);

		sizes[JETSON] = 2048;
		sessionStart(pinned);
		await vi.waitFor(() => expect(ollama.loads()).toHaveLength(2));
		expect(notify).toHaveBeenCalledTimes(1);
		expect(ollama.sent.every((s) => s.server === JETSON)).toBe(true);
	});

	it("isn't shown where nothing receives notices", async () => {
		const ollama = stubOllama(() => [{ name: "qwen3.8:latest", context_length: 2048 }]);
		const { notify, sessionStart } = setup({ mode: "print", hasUI: false });

		sessionStart(qwen);
		await vi.waitFor(() => expect(ollama.loads()).toHaveLength(1));

		expect(notify).not.toHaveBeenCalled();
	});
});

describe("the warm-up itself, whatever the loaded size", () => {
	const other = { ...qwen, id: "gemma4:e4b" };
	const cases: Array<[string, (server: string) => object[]]> = [
		["loaded at another size", () => [{ name: "qwen3.8:latest", context_length: 2048 }]],
		["loaded at the same size", () => [{ name: "qwen3.8:latest", context_length: 8192 }]],
		["loaded, size not reported", () => [{ name: "qwen3.8:latest" }]],
	];

	it.each(cases)("sends the same request, one /api/ps before it, and leaves the model loaded on a switch: %s", async (_case, ps) => {
		const ollama = stubOllama(ps);
		const { sessionStart, selectModel } = setup();

		sessionStart(qwen);
		await vi.waitFor(() => expect(ollama.loads()).toHaveLength(1));

		expect(ollama.sent.map((s) => s.path)).toEqual(["/api/ps", "/api/chat"]);
		expect(ollama.loads()[0]?.body).toEqual({
			model: "qwen3.8:latest",
			messages: [],
			stream: true,
			truncate: false,
			options: { num_ctx: 8192 },
		});

		// It was loaded before this session touched it, so it is not ours to unload.
		selectModel(other);
		await vi.waitFor(() => expect(ollama.loads()).toHaveLength(2));
		await settle();
		expect(ollama.unloads()).toEqual([]);
	});

	it("still unloads a model it loaded itself and never used", async () => {
		const ollama = stubOllama(() => []);
		const { notify, sessionStart, selectModel } = setup();

		sessionStart(qwen);
		await vi.waitFor(() => expect(ollama.loads()).toHaveLength(1));
		selectModel(other);
		await vi.waitFor(() => expect(ollama.unloads()).toHaveLength(1));

		expect(ollama.unloads()[0]?.body?.model).toBe("qwen3.8:latest");
		expect(notify).not.toHaveBeenCalled();
	});
});
