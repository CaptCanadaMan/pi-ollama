import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import extension from "../src/index.js";
import { THINK_MODEL_DEFAULT } from "../src/thinking.js";

// The whole extension, loaded the way pi loads it, for a model whose thinking
// levels come from pi's models.json modelOverrides (GH-17). pi merges those
// onto the model itself, so the startup check of a per-model thinkingLevel
// has to ask pi what the model has, not go by what Ollama reported.

const HOST = "http://ollama.test";
const NOT_SUPPORTED = /pi-ollama config: models\["qwen3:8b"\]\.thinkingLevel = "xhigh" is not a level this model supports/;

let agentDir: string;

/** Load the extension and start a session; pi's registry holds `merged`, if given. */
async function startupMessages(merged?: object) {
	writeFileSync(
		join(agentDir, "pi-ollama.json"),
		JSON.stringify({ models: { "qwen3:8b": { thinkingLevel: "xhigh" } } }),
	);
	const events = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	await extension({
		registerProvider: () => undefined,
		unregisterProvider: () => undefined,
		registerCommand: () => undefined,
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) =>
			events.set(event, [...(events.get(event) ?? []), handler]),
		appendEntry: () => undefined,
	} as unknown as Parameters<typeof extension>[0]);

	const notify = vi.fn();
	const ctx = {
		hasUI: true,
		mode: "tui",
		ui: { notify, setStatus: () => undefined },
		model: undefined,
		...(merged && {
			modelRegistry: {
				find: (provider: string, id: string) =>
					provider === "ollama" && id === "qwen3:8b" ? merged : undefined,
			},
		}),
	};
	for (const handler of events.get("session_start") ?? []) await handler({ reason: "startup" }, ctx);
	return notify.mock.calls.map(([text]) => String(text)).join("\n");
}

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "pi-ollama-test-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("OLLAMA_HOST", HOST);
	vi.stubEnv("OLLAMA_API_KEY", "");
	vi.stubEnv("OLLAMA_NATIVE_WARM", "0");
	// A server whose one model reports no thinking at all.
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string) => {
			if (url === `${HOST}/api/tags`) return Response.json({ models: [{ name: "qwen3:8b" }] });
			if (url === `${HOST}/api/show`) return Response.json({ capabilities: ["completion", "tools"] });
			return new Response("unexpected request", { status: 599 });
		}),
	);
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(agentDir, { recursive: true, force: true });
});

describe("a per-model thinkingLevel on a level added in models.json", () => {
	it("is not reported as unsupported when pi's model has that level", async () => {
		const said = await startupMessages({
			id: "qwen3:8b",
			api: "ollama-native",
			reasoning: true,
			thinkingLevelMap: { xhigh: THINK_MODEL_DEFAULT },
		});

		expect(said).not.toMatch(NOT_SUPPORTED);
	});

	it("is still reported when nothing gives the model that level", async () => {
		expect(await startupMessages()).toMatch(NOT_SUPPORTED);
		expect(await startupMessages({ id: "qwen3:8b", api: "ollama-native", reasoning: false })).toMatch(
			NOT_SUPPORTED,
		);
	});
});
