import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OllamaLauncher } from "../src/autostart.js";
import { createExtension } from "../src/index.js";

// The whole extension, loaded the way pi loads it, with Ollama not running
// (forge #17). With "autostart": "always" saved, Ollama is started while the
// extension loads, so the provider has its real models before pi resolves
// --provider/--model. pi's agent directory is a throwaway folder, the network
// is a stubbed fetch, and the launcher is a fake passed in: nothing here can
// start a real Ollama (test/setup.ts fails any test that tries).

const HOST = "http://127.0.0.1:11434";
const LOG_PATH = "/home/me/.ollama/logs/server.log";
const STOP_HINT = "Stop it with: kill 4242";

type Pi = Parameters<typeof createExtension>[0];
type Listener = (event: unknown, ctx: unknown) => unknown;
type Command = (args: string, ctx: unknown) => void | Promise<void>;

/** What Node's fetch throws when nothing is listening on the port. */
const refused = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
const timedOut = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");

let agentDir: string;
let stderr: string[];

interface Server {
	/** The models it has once it answers. */
	has: string[];
	/** Whether it answers at all yet. */
	up: boolean;
	/** What a request gets while it isn't up. Default: connection refused. */
	down?: () => unknown;
	/** Someone else starts it between the failed discovery and the look before launching. */
	upByRecheck?: boolean;
	calls: string[];
}

function stubServer(server: Partial<Server> = {}): Server {
	const state: Server = { has: ["gemma4:12b", "qwen3:8b"], up: false, calls: [], ...server };
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: RequestInit) => {
			const path = url.slice(new URL(url).origin.length);
			if (path === "/api/version" && state.upByRecheck) state.up = true;
			if (!state.up) throw (state.down ?? refused)();
			if (path === "/api/version") return Response.json({ version: "0.34.4" });
			if (path === "/api/tags") {
				state.calls.push("/api/tags");
				return Response.json({ models: state.has.map((name) => ({ name })) });
			}
			if (path === "/api/show") {
				const { name } = JSON.parse(String(init?.body)) as { name: string };
				state.calls.push(`/api/show ${name}`);
				if (state.has.includes(name)) return Response.json({ capabilities: ["completion", "tools"] });
				return new Response(`{"error":"model '${name}' not found"}`, { status: 404 });
			}
			if (path === "/api/ps") return Response.json({ models: [] });
			if (path === "/api/chat") {
				state.calls.push("/api/chat");
				return Response.json({ done: true, done_reason: "load" });
			}
			return new Response("unexpected request", { status: 599 });
		}),
	);
	return state;
}

/** A launcher that starts nothing: "launching" just makes the stubbed server answer, or not. */
function fakeLauncher(server: Server, { comesUp = true, startable = "/Applications/Ollama.app" } = {}) {
	return {
		locate: vi.fn((): string | undefined => startable || undefined),
		launch: vi.fn(() => ({ stopHint: STOP_HINT })),
		waitUntilUp: vi.fn(async () => {
			server.up = comesUp;
			return comesUp;
		}),
		logPath: LOG_PATH,
		manualHint: "Or open the Ollama app yourself.",
		description: "Start Ollama in the menu bar (no window)?",
	} satisfies OllamaLauncher;
}

/** Load the extension into a stand-in for pi, with the given config file and launcher. */
async function load(config: object, launcher: OllamaLauncher) {
	writeFileSync(join(agentDir, "pi-ollama.json"), JSON.stringify(config));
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
		{ createLauncher: () => launcher },
	);

	const select = vi.fn(async () => "Not now");
	const notify = vi.fn();
	const startSession = async ({ reason = "startup", hasUI = true, mode = "tui", model = undefined as unknown } = {}) => {
		const ctx = { hasUI, mode, ui: { notify, select, setStatus: () => undefined }, model };
		for (const handler of events.get("session_start") ?? []) await handler({ reason }, ctx);
	};
	return {
		/** The model ids pi was given, one entry per registration. */
		registered: () => registered.map((models) => models.map((m) => m.id)),
		latest: () => registered.at(-1) ?? [],
		notices: () => notify.mock.calls.map(([text, type]) => `${type}: ${text}`),
		select,
		startSession,
		/** Run a slash command and hand back what it told the user. */
		run: async (name: string) => {
			const said = vi.fn();
			await commands.get(name)?.("", { ui: { notify: said } });
			return said.mock.calls.map(([text]) => String(text)).join("\n");
		},
	};
}

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "pi-ollama-test-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("OLLAMA_HOST", HOST);
	vi.stubEnv("OLLAMA_API_KEY", "");
	// Warm-up would send its own requests; the one test about it switches it on.
	vi.stubEnv("OLLAMA_NATIVE_WARM", "0");
	stderr = [];
	vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
		stderr.push(String(chunk));
		return true;
	});
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(agentDir, { recursive: true, force: true });
});

describe('loading with "autostart": "always" and Ollama not running', () => {
	it("starts Ollama once and registers the server's models before the factory returns", async () => {
		const server = stubServer();
		const launcher = fakeLauncher(server);

		const pi = await load({ autostart: "always" }, launcher);

		expect(launcher.launch).toHaveBeenCalledTimes(1);
		expect(launcher.launch).toHaveBeenCalledWith("/Applications/Ollama.app");
		expect(launcher.waitUntilUp).toHaveBeenCalledTimes(1);
		expect(pi.registered().at(-1)).toEqual(["gemma4:12b", "qwen3:8b"]);
	});

	it("says on stderr that it is starting Ollama, and not that Ollama is unreachable", async () => {
		const server = stubServer();

		await load({ autostart: "always" }, fakeLauncher(server));

		expect(stderr).toHaveLength(1);
		expect(stderr[0]).toMatch(/^\[pi-ollama\] Ollama isn't running at http:\/\/127\.0\.0\.1:11434 - starting it/);
	});

	it("tells the first session that it started Ollama, with the model count and how to stop it", async () => {
		const server = stubServer();
		const pi = await load({ autostart: "always" }, fakeLauncher(server));

		await pi.startSession();

		expect(pi.notices()).toEqual([`info: Started Ollama - 2 model(s) registered. ${STOP_HINT}`]);
	});

	it("lets a warm-up that was waiting for Ollama go ahead", async () => {
		vi.stubEnv("OLLAMA_NATIVE_WARM", "1");
		const server = stubServer();
		const pi = await load({ autostart: "always" }, fakeLauncher(server));

		await pi.startSession({ model: pi.latest()[0] });

		await vi.waitFor(() => expect(server.calls).toContain("/api/chat"));
	});

	it("with discover naming one model, looks it up once after the launch and never lists the server", async () => {
		const server = stubServer();
		const launcher = fakeLauncher(server);

		const pi = await load({ autostart: "always", discover: ["gemma4:12b"] }, launcher);

		expect(launcher.launch).toHaveBeenCalledTimes(1);
		expect(server.calls).toEqual(["/api/show gemma4:12b"]);
		expect(pi.registered().at(-1)).toEqual(["gemma4:12b"]);
	});

	it("with a cache from an earlier run, still starts it and registers the fresh list", async () => {
		const earlier = stubServer({ up: true, has: ["old-model:1b"] });
		await load({ autostart: "always" }, fakeLauncher(earlier));
		const server = stubServer();
		const launcher = fakeLauncher(server);

		const pi = await load({ autostart: "always" }, launcher);

		expect(launcher.launch).toHaveBeenCalledTimes(1);
		expect(pi.registered()).toEqual([["old-model:1b"], ["gemma4:12b", "qwen3:8b"]]);
	});

	it("doesn't launch again when the session starts, and says nothing on later sessions", async () => {
		const server = stubServer();
		const launcher = fakeLauncher(server);
		const pi = await load({ autostart: "always" }, launcher);

		await pi.startSession();
		await pi.startSession();
		for (const reason of ["new", "resume", "reload"]) await pi.startSession({ reason });

		expect(launcher.launch).toHaveBeenCalledTimes(1);
		expect(pi.notices()).toHaveLength(1);
		expect(pi.select).not.toHaveBeenCalled();
	});

	it.each(["new", "resume", "reload"])("a %s session is told nothing", async (reason) => {
		const server = stubServer();
		const pi = await load({ autostart: "always" }, fakeLauncher(server));

		await pi.startSession({ reason });

		expect(pi.notices()).toEqual([]);
	});

	it("without a UI, says it started Ollama on stderr instead of notifying", async () => {
		const server = stubServer();
		const pi = await load({ autostart: "always" }, fakeLauncher(server));
		stderr.length = 0;

		await pi.startSession({ hasUI: false, mode: "print" });

		expect(pi.notices()).toEqual([]);
		expect(stderr).toEqual([`[pi-ollama] Started Ollama - 2 model(s) registered. ${STOP_HINT}\n`]);
	});

	it("/ollama-status repeats how to stop what it started", async () => {
		const server = stubServer();
		const pi = await load({ autostart: "always" }, fakeLauncher(server));

		expect(await pi.run("ollama-status")).toContain(`Started by pi at startup. ${STOP_HINT}`);
	});

	it("starts nothing when a last look right before launching finds Ollama answering", async () => {
		const server = stubServer({ upByRecheck: true });
		const launcher = fakeLauncher(server);

		const pi = await load({ autostart: "always" }, launcher);
		await pi.startSession();

		expect(launcher.launch).not.toHaveBeenCalled();
		expect(launcher.waitUntilUp).not.toHaveBeenCalled();
		expect(pi.registered().at(-1)).toEqual(["gemma4:12b", "qwen3:8b"]);
		expect(pi.notices()).toEqual([]);
		expect(stderr).toEqual([]);
	});
});

describe('loading with "autostart": "always" when the launched Ollama never answers', () => {
	it("launches once, leaves nothing registered, and says so on stderr", async () => {
		const server = stubServer();
		const launcher = fakeLauncher(server, { comesUp: false });

		const pi = await load({ autostart: "always" }, launcher);

		expect(launcher.launch).toHaveBeenCalledTimes(1);
		expect(pi.registered()).toEqual([[]]);
		expect(stderr.join("")).toContain(
			`[pi-ollama] Started Ollama, but it didn't answer at ${HOST}. Its output is in ${LOG_PATH}.\n`,
		);
		expect(stderr.join("")).toContain("Ollama not reachable and no cache available");
	});

	it("keeps the cached list registered", async () => {
		const earlier = stubServer({ up: true, has: ["old-model:1b"] });
		await load({ autostart: "always" }, fakeLauncher(earlier));
		const server = stubServer();

		const pi = await load({ autostart: "always" }, fakeLauncher(server, { comesUp: false }));

		expect(pi.registered()).toEqual([["old-model:1b"]]);
		expect(stderr.join("")).toContain("Loaded 1 model(s) from cache");
	});

	it("tells the first session where to look, and doesn't launch a second time", async () => {
		const server = stubServer();
		const launcher = fakeLauncher(server, { comesUp: false });
		const pi = await load({ autostart: "always" }, launcher);

		await pi.startSession();
		await pi.startSession();

		expect(pi.notices()).toEqual([
			`error: Started Ollama, but it didn't answer at ${HOST}. Its output is in ${LOG_PATH}.`,
		]);
		expect(launcher.launch).toHaveBeenCalledTimes(1);
		expect(pi.select).not.toHaveBeenCalled();
	});

	it("without a UI, doesn't repeat on stderr what loading already said there", async () => {
		const server = stubServer();
		const pi = await load({ autostart: "always" }, fakeLauncher(server, { comesUp: false }));
		stderr.length = 0;

		await pi.startSession({ hasUI: false, mode: "print" });

		expect(pi.notices()).toEqual([]);
		expect(stderr).toEqual([]);
	});
});

describe('loading with "autostart": "always" when Ollama starts but discovery fails', () => {
	it("keeps that error: stderr at load, an error notice at session start, no second launch", async () => {
		const server = stubServer({ has: [] });
		const launcher = fakeLauncher(server);
		// Up, but /api/tags answers 500.
		const answer = vi.mocked(fetch).getMockImplementation()!;
		vi.mocked(fetch).mockImplementation(async (url, init) =>
			server.up && String(url).endsWith("/api/tags")
				? new Response('{"error":"boom"}', { status: 500 })
				: answer(url, init),
		);

		const pi = await load({ autostart: "always" }, launcher);
		await pi.startSession();

		expect(launcher.launch).toHaveBeenCalledTimes(1);
		expect(pi.notices()).toHaveLength(1);
		expect(pi.notices()[0]).toMatch(/^error: Started Ollama, but discovering models failed: .*boom/);
		expect(stderr.join("")).toMatch(/\[pi-ollama\] Started Ollama, but discovering models failed: .*boom/);
	});
});

describe("loading with Ollama not running and nothing to start it with at load", () => {
	it("with no autostart saved, starts nothing at load and asks in a terminal as before", async () => {
		const server = stubServer();
		const launcher = fakeLauncher(server);

		const pi = await load({}, launcher);

		expect(launcher.launch).not.toHaveBeenCalled();
		expect(pi.registered()).toEqual([[]]);
		expect(stderr.join("")).toContain("Ollama not reachable and no cache available");

		await pi.startSession();

		expect(pi.select).toHaveBeenCalledTimes(1);
		expect(pi.select.mock.calls[0]).toEqual([
			`Ollama isn't running at ${HOST}. Start Ollama in the menu bar (no window)? Or open the Ollama app yourself.`,
			["Start Ollama now", "Always start it automatically", "Not now", "Never ask again"],
		]);
		expect(launcher.launch).not.toHaveBeenCalled();
	});

	it("with no autostart saved, over RPC, starts nothing and says what to set", async () => {
		const server = stubServer();
		const launcher = fakeLauncher(server);
		const pi = await load({}, launcher);

		await pi.startSession({ mode: "rpc" });

		expect(launcher.launch).not.toHaveBeenCalled();
		expect(pi.select).not.toHaveBeenCalled();
		expect(pi.notices()).toEqual([
			`warning: Ollama isn't running at ${HOST}. To have pi start it, set "autostart": "always" in ${join(agentDir, "pi-ollama.json")}.`,
		]);
	});

	it('with "never" saved, starts nothing and gives the same notice as before', async () => {
		const server = stubServer();
		const launcher = fakeLauncher(server);
		const pi = await load({ autostart: "never" }, launcher);

		await pi.startSession();

		expect(launcher.launch).not.toHaveBeenCalled();
		expect(pi.select).not.toHaveBeenCalled();
		expect(pi.notices()).toHaveLength(1);
		expect(pi.notices()[0]).toMatch(/^info: Ollama isn't running at .* Auto-start is off/);
	});

	it("doesn't start a second server when the first one is there but not answering", async () => {
		const server = stubServer({ down: timedOut });
		const launcher = fakeLauncher(server);

		const pi = await load({ autostart: "always" }, launcher);
		await pi.startSession();

		expect(launcher.launch).not.toHaveBeenCalled();
		expect(pi.notices()).toEqual([]);
	});

	it("doesn't start anything for an Ollama on another machine", async () => {
		vi.stubEnv("OLLAMA_HOST", "http://192.168.20.40:11434");
		const server = stubServer();
		const launcher = fakeLauncher(server);

		const pi = await load({ autostart: "always" }, launcher);
		await pi.startSession();

		expect(launcher.launch).not.toHaveBeenCalled();
		expect(pi.notices()).toEqual([]);
	});

	it("doesn't try when there is nothing on this machine to start", async () => {
		const server = stubServer();
		const launcher = fakeLauncher(server, { startable: "" });

		await load({ autostart: "always" }, launcher);

		expect(launcher.launch).not.toHaveBeenCalled();
		expect(stderr.join("")).not.toContain("starting it");
	});
});

describe("loading with Ollama already running", () => {
	it('with "always" saved, starts nothing and says nothing about starting it', async () => {
		const server = stubServer({ up: true });
		const launcher = fakeLauncher(server);

		const pi = await load({ autostart: "always" }, launcher);
		await pi.startSession();

		expect(launcher.locate).not.toHaveBeenCalled();
		expect(launcher.launch).not.toHaveBeenCalled();
		expect(pi.notices()).toEqual([]);
		expect(stderr).toEqual([]);
	});
});
