import { afterEach, describe, expect, it, vi } from "vitest";
import { registerCommands } from "../src/commands.js";
import type { DiscoveredModel } from "../src/discovery.js";

type Handler = (args: string, ctx: unknown) => void | Promise<void>;

const baseUrl = "http://ollama.test";

const gemma: DiscoveredModel = {
	id: "gemma4:26b",
	name: "Gemma4 26B (Ollama)",
	tools: true,
	vision: true,
	reasoning: true,
	contextWindow: 262144,
	maxTokens: 8192,
};

// The status rows format context sizes in the host's locale ("262,144" in
// en-US, "262 144" in en-ZA), so build the expected text the same way (GH-14).
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// The fixture's 262,144 is not a size the model reported, so the row shows the
// size this session asks for: the default cap.
const gemmaRow = `gemma4:26b\\s+ctx:${escapeRegExp((32768).toLocaleString())}\\s+\\[tools, vision, reasoning\\]`;

/** Run one command with typed args; resolve with its single notification. */
function command(name: string, models: DiscoveredModel[], ui: object = {}, overrides = {}, ctx: object = {}) {
	const handlers = new Map<string, Handler>();
	const pi = {
		registerCommand: (n: string, config: { handler: Handler }) => handlers.set(n, config.handler),
	};
	const settings = {
		baseUrl,
		numCtx: 32768,
		ghostRetries: 2,
		throughput: true,
		apiKeyStatus: "none" as const,
		...overrides,
	};
	registerCommands(pi, settings, () => models, async () => models, () => undefined);
	return async (args = "") => {
		const notify = vi.fn();
		await handlers.get(name)?.(args, { ...ctx, ui: { ...ui, notify } });
		expect(notify).toHaveBeenCalledTimes(1);
		const [text, level] = notify.mock.calls[0] as [string, string];
		return { text, level };
	};
}

const statusCommand = (models: DiscoveredModel[]) => command("ollama-status", models);

/** Answers /api/tags and /api/ps like a server with one loaded model. */
function stubServer(tags: () => Promise<Response>) {
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string) => {
			if (url === `${baseUrl}/api/tags`) return tags();
			if (url === `${baseUrl}/api/ps`) {
				return Response.json({ models: [{ name: "gemma4:26b", size_vram: 18e9 }] });
			}
			return new Response("unexpected request", { status: 599 });
		}),
	);
}

/** A reachable server whose /api/ps lists these loaded models. */
function stubLoaded(loaded: object[]) {
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string) => {
			if (url === `${baseUrl}/api/tags`) return Response.json({ models: [] });
			if (url === `${baseUrl}/api/ps`) return Response.json({ models: loaded });
			return new Response("unexpected request", { status: 599 });
		}),
	);
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("/ollama-status", () => {
	it("lists the registered models and what's loaded when Ollama is reachable", async () => {
		stubServer(async () => Response.json({ models: [{ name: "gemma4:26b" }] }));

		const { text, level } = await statusCommand([gemma])();

		expect(level).toBe("info");
		expect(text).toContain("1 model(s) registered");
		expect(text).toMatch(new RegExp(gemmaRow));
		expect(text).toContain("gemma4:26b (18.0 GB VRAM)");
	});

	it("shows the context size this session asks for on each registered model, with the model's maximum when that is larger", async () => {
		stubLoaded([]);
		const big = { ...gemma, contextWindowKnown: true };
		const small = { ...gemma, id: "small:1b", contextWindow: 4096, contextWindowKnown: true };

		const { text } = await statusCommand([big, small])();

		expect(text).toMatch(
			new RegExp(`^  gemma4:26b\\s+ctx:${escapeRegExp((32768).toLocaleString())} \\(max ${escapeRegExp((262144).toLocaleString())}\\)  \\[`, "m"),
		);
		expect(text).toMatch(new RegExp(`^  small:1b\\s+ctx:${escapeRegExp((4096).toLocaleString())}  \\[`, "m"));
	});

	it("shows the size set with /ollama-context, and the window pi has when models.json changes it", async () => {
		stubLoaded([]);
		const big = { ...gemma, contextWindowKnown: true };
		const other = { ...big, id: "other:8b" };
		const modelRegistry = {
			find: (_provider: string, id: string) => (id === "other:8b" ? { contextWindow: 65536 } : undefined),
		};

		const { text } = await command("ollama-status", [big, other], {}, { contextLength: 8192 }, { modelRegistry })();

		expect(text).toMatch(new RegExp(`^  gemma4:26b\\s+ctx:${escapeRegExp((8192).toLocaleString())} \\(max `, "m"));
		expect(text).toMatch(new RegExp(`^  other:8b\\s+ctx:${escapeRegExp((65536).toLocaleString())} \\(max `, "m"));
	});

	it("shows the context size a loaded model is held at, when Ollama reports it", async () => {
		stubLoaded([{ name: "qwen3.8:latest", size_vram: 9.1e9, context_length: 32768 }]);

		const { text } = await statusCommand([gemma])();

		expect(text).toContain(`  qwen3.8:latest (9.1 GB VRAM, context ${(32768).toLocaleString()})`);
	});

	it("leaves the context size out when Ollama doesn't report it", async () => {
		stubLoaded([{ name: "gemma4:26b", size_vram: 18e9 }, { name: "tiny:1b" }]);

		const { text } = await statusCommand([gemma])();

		expect(text).toMatch(/^  gemma4:26b \(18\.0 GB VRAM\)$/m);
		expect(text).toMatch(/^  tiny:1b$/m);
	});

	it("says when a registered model is loaded at a different size from the one this session asks for", async () => {
		stubLoaded([
			{ name: "gemma4:26b", size_vram: 18e9, context_length: 2048 },
			{ name: "qwen3.8:latest", context_length: 4096 },
		]);
		const asked = { ...gemma, contextWindow: 32768 };

		const { text } = await statusCommand([asked])();

		expect(text).toContain(
			`  gemma4:26b (18.0 GB VRAM, context ${(2048).toLocaleString()} - this session asks for ${(32768).toLocaleString()})`,
		);
		// Not one of ours: just its size.
		expect(text).toMatch(new RegExp(`^  qwen3\\.8:latest \\(context ${escapeRegExp((4096).toLocaleString())}\\)$`, "m"));
	});

	it("says nothing more when a registered model is loaded at the size this session asks for", async () => {
		stubLoaded([{ name: "gemma4:26b", context_length: 32768 }]);

		const { text } = await statusCommand([{ ...gemma, contextWindow: 32768 }])();

		expect(text).toMatch(new RegExp(`^  gemma4:26b \\(context ${escapeRegExp((32768).toLocaleString())}\\)$`, "m"));
	});

	it("doesn't compare a model pinned to another server with what the default server has loaded", async () => {
		stubLoaded([{ name: "gemma4:26b", context_length: 2048 }]);
		const pinned = { ...gemma, contextWindow: 32768, baseUrl: "http://10.0.0.5:11434" };

		const { text } = await statusCommand([pinned])();

		expect(text).toMatch(new RegExp(`^  gemma4:26b \\(context ${escapeRegExp((2048).toLocaleString())}\\)$`, "m"));
	});

	it("compares against the size set with /ollama-context, bounded by what the model reported", async () => {
		stubLoaded([
			{ name: "gemma4:26b", context_length: 32768 },
			{ name: "small:1b", context_length: 4096 },
		]);
		const small = { ...gemma, id: "small:1b", contextWindow: 4096, contextWindowKnown: true };

		const { text } = await command("ollama-status", [gemma, small], {}, { contextLength: 8192 })();

		expect(text).toContain(
			`  gemma4:26b (context ${(32768).toLocaleString()} - this session asks for ${(8192).toLocaleString()})`,
		);
		expect(text).toMatch(new RegExp(`^  small:1b \\(context ${escapeRegExp((4096).toLocaleString())}\\)$`, "m"));
	});

	it("compares against the window pi has for the model when models.json changes it", async () => {
		stubLoaded([{ name: "gemma4:26b", context_length: 32768 }]);
		const modelRegistry = {
			find: (provider: string, id: string) =>
				provider === "ollama" && id === "gemma4:26b" ? { contextWindow: 65536 } : undefined,
		};

		const { text } = await command("ollama-status", [gemma], {}, {}, { modelRegistry })();

		expect(text).toContain(
			`  gemma4:26b (context ${(32768).toLocaleString()} - this session asks for ${(65536).toLocaleString()})`,
		);
	});

	it("reports what Ollama said when it answers with an error", async () => {
		stubServer(async () => new Response('{"error":"server busy"}', { status: 503 }));

		const { text, level } = await statusCommand([gemma])();

		expect(level).toBe("error");
		expect(text).toContain(baseUrl);
		expect(text).toContain("Ollama /api/tags returned HTTP 503: server busy");
	});

	it("says an approved API key is in use, without showing it", async () => {
		stubServer(async () => Response.json({ models: [] }));

		const { text } = await command("ollama-status", [], {}, {
			apiKey: "sk-home",
			apiKeyStatus: "approved",
		})();

		expect(text).toContain("API key: approved for this host (OLLAMA_API_KEY)");
		expect(text).not.toContain("sk-home");
	});

	it("says when a key is set but held back until approved for this host", async () => {
		stubServer(async () => Response.json({ models: [] }));

		const { text } = await command("ollama-status", [], {}, { apiKeyStatus: "unapproved" })();

		expect(text).toContain(
			"API key: set in OLLAMA_API_KEY but not approved for this host - not sent. Restart pi to approve it.",
		);
	});

	it("shows the model loading settings, in the same words as the /ollama-preload menu", async () => {
		stubServer(async () => Response.json({ models: [] }));

		const defaults = await command("ollama-status", [], {}, { warm: true })();
		const custom = await command(
			"ollama-status",
			[],
			{},
			{ warm: false, keepAlive: -1, releaseAfter: "5m" },
		)();

		expect(defaults.text).toContain(
			[
				"Model loading (/ollama-preload to change):",
				"  Preload on Select: on",
				"  Idle Timeout: server default",
				"  Unload on Swap or Exit: immediate",
			].join("\n"),
		);
		expect(custom.text).toContain(
			[
				"  Preload on Select: off",
				"  Idle Timeout: never sleep",
				"  Unload on Swap or Exit: after 5m",
			].join("\n"),
		);
	});

	it("shows which server a pinned model is on", async () => {
		stubServer(async () => Response.json({ models: [] }));
		const pinned = { ...gemma, id: "gemma4:12b", baseUrl: "http://10.0.0.5:11434" };

		const { text } = await command("ollama-status", [gemma, pinned])();

		expect(text).toMatch(/gemma4:12b .*\]  @ http:\/\/10\.0\.0\.5:11434$/m);
		expect(text).toMatch(/gemma4:26b .*\]$/m);
	});

	it("says when the list is limited by discover", async () => {
		stubServer(async () => Response.json({ models: [{ name: "gemma4:26b" }, { name: "qwen3:8b" }] }));

		const limited = await command("ollama-status", [gemma], {}, {
			modelConfig: { models: {}, servers: {}, discover: ["gemma4:26b"] },
		})();
		const unlimited = await statusCommand([gemma])();

		expect(limited.text).toContain(
			"1 model(s) registered (only the ones named by discover in pi-ollama.json)",
		);
		expect(unlimited.text).not.toContain("discover");
	});

	it("reports an error when there's no Ollama to talk to", async () => {
		stubServer(async () => {
			throw new TypeError("fetch failed");
		});

		const { text, level } = await statusCommand([gemma])();

		expect(level).toBe("error");
		expect(text).toBe(`Ollama check failed at ${baseUrl}: fetch failed`);
	});
});

describe("/ollama-info <model>", () => {
	function stubShow(reply: () => Promise<Response>) {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) =>
				url === `${baseUrl}/api/show` ? reply() : new Response("unexpected", { status: 599 }),
			),
		);
	}

	it("shows the model's details and which thinking levels pi exposes", async () => {
		stubShow(async () =>
			Response.json({
				capabilities: ["completion", "tools", "thinking"],
				thinking: { values: [false, "low", "high"] },
			}),
		);

		const { text, level } = await command("ollama-info", [gemma])("gemma4:26b");

		expect(level).toBe("info");
		expect(text.startsWith("gemma4:26b\n")).toBe(true);
		expect(text).toContain('"capabilities"');
		expect(text).toMatch(/low/);
	});

	it("with no model given, offers the registered models in the status row format", async () => {
		stubShow(async () => Response.json({ capabilities: ["completion"] }));
		const select = vi.fn(async (_title: string, options: string[]) => options[0]);

		const { text } = await command("ollama-info", [gemma], { select })();

		const offered = select.mock.calls[0]![1];
		expect(offered).toHaveLength(1);
		expect(offered[0]).toMatch(new RegExp(`^${gemmaRow}$`));
		expect(text.startsWith("gemma4:26b\n")).toBe(true);
	});

	it("reports what Ollama said when the model can't be shown", async () => {
		stubShow(async () => new Response('{"error":"model \'nope\' not found"}', { status: 404 }));

		const { text, level } = await command("ollama-info", [gemma])("nope");

		expect(level).toBe("error");
		expect(text).toContain("Ollama /api/show returned HTTP 404: model 'nope' not found");
	});
});
