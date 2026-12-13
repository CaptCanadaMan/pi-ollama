// Warming the model so the first turn doesn't wait on Ollama.
//
// Two costs make a cold first turn slow: loading the weights, and reading pi's
// system prompt and tool definitions (~7,800 tokens - 48 s on gemma4:12b). The
// warm-up pays both in the background: it sends the first turn's own prefix
// (built by the same buildTurnRequest as a real turn, so it matches exactly)
// asking for one token. Ollama keeps that prefix cached, and the first real
// turn only reads the user's message. On a pi that can't report its system
// prompt, it falls back to loading the weights alone.

import { dbg } from "./debug.js";
import { errorText } from "./errors.js";
import {
	loadModel,
	type OllamaTarget,
	runningModels,
	targetFor,
	unloadModel,
} from "./ollama-client.js";
import { buildChatRequestBody, buildTurnRequest, type PiModel, requestOptions } from "./provider.js";
import type { OllamaExtensionSettings } from "./settings.js";
import { isTerminal } from "./mode.js";
import { resolveModelSettings } from "./model-config.js";
import { setFooterStatus, type StatusContext } from "./status.js";

type WarmModel = PiModel;

interface WarmContext extends Omit<StatusContext, "ui"> {
	ui?: StatusContext["ui"] & {
		notify?: (message: string, type?: "info" | "warning" | "error") => void;
	};
	model?: WarmModel;
	/** pi's current thinking level ("off" or a level name). */
	thinkingLevel?: string;
	/** pi's effective system prompt. Absent on older pi: weights-only warm-up. */
	getSystemPrompt?: () => string;
}

interface ToolInfo {
	name: string;
	description: string;
	parameters: object;
}

/** Footer status key, separate from the tok/s one so neither clobbers the other. */
const STATUS_KEY = "ollama-warm";

// Ollama reports nothing while it reads a prompt, so in a terminal the footer
// shows what is happening and for how long, with a spinner so a long read
// doesn't look stuck.
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const TICK_MS = 250;

/**
 * Show `label` while a warm-up runs; returns the stop function. In a terminal
 * it gets a spinner and elapsed seconds, redrawn four times a second. Anywhere
 * else each update is a request to whatever drives pi (forge #14), so the
 * label is set once, no timer runs, and it is cleared once at the end.
 */
function startFooterTicker(ctx: StatusContext, label: string): () => void {
	const clear = () => setFooterStatus(ctx, STATUS_KEY, undefined);
	if (!inTerminal(ctx)) {
		setFooterStatus(ctx, STATUS_KEY, label);
		return clear;
	}
	const started = Date.now();
	let frame = 0;
	const render = () => {
		const seconds = Math.floor((Date.now() - started) / 1000);
		setFooterStatus(ctx, STATUS_KEY, `${SPINNER[frame++ % SPINNER.length]} ${label} · ${seconds}s`);
	};
	render();
	const timer = setInterval(render, TICK_MS);
	return () => {
		clearInterval(timer);
		clear();
	};
}

/** Display is best-effort: a context that can't say what mode it is in gets the quiet version. */
function inTerminal(ctx: StatusContext): boolean {
	try {
		return isTerminal(ctx);
	} catch {
		return false;
	}
}

interface Pi {
	on?: (
		event:
			| "session_start"
			| "model_select"
			| "thinking_level_select"
			| "message_end"
			| "agent_start",
		handler: (
			event: {
				model?: WarmModel;
				level?: string;
				message?: { role?: string; api?: string; model?: string };
			},
			ctx: WarmContext,
		) => void,
	) => void;
	getAllTools?: () => ToolInfo[];
	getActiveTools?: () => string[];
}

export interface WarmupDeps {
	/** Resolves once the Ollama server at this address has answered a refresh. */
	whenReady: (baseUrl: string) => Promise<void>;
	/** How long a model switch waits before warming, in case another follows. Default 2500 ms. */
	settleMs?: number;
}

// Reading pi's ~7,800-token prompt takes 17 s on an M1 Max and longer on
// smaller hardware; timing out would throw that work away.
const WARM_TIMEOUT_MS = 600_000;
const DEFAULT_SETTLE_MS = 2500;

export interface Warmup {
	/** Preload the model the user is on now, if preloading is on for it. */
	preloadNow(ctx: WarmContext): void;
}

export function registerWarmup(
	pi: Pi,
	settings: OllamaExtensionSettings,
	{ whenReady, settleMs = DEFAULT_SETTLE_MS }: WarmupDeps,
): Warmup {
	// The model the user most recently landed on. A warm-up that was waiting
	// for Ollama and has since been overtaken by a switch is dropped, so
	// switching around before Ollama is up doesn't load several models.
	let latest: WarmModel | undefined;
	// Warm-up requests in flight, by their exact body.
	const inFlight = new Map<string, { modelId: string; controller: AbortController }>();
	// Models this session's warm-up brought into memory and that have had no
	// turn yet, with the server each is on. Moving to another model unloads
	// them, so browsing the model list doesn't leave a pile of loaded models.
	// A model that was already loaded, or that the user has used, is never here.
	const loadedUnused = new Map<string, OllamaTarget>();
	// Counts the runs pi has started, so a warm-up that was waiting can tell a
	// prompt went out in the meantime.
	let promptsSent = 0;
	// Counts warm-up requests, so one that was waiting can tell it was overtaken.
	let requests = 0;
	// Until when a model switch is still settling. A thinking-level change in
	// that window belongs to the switch (a per-model level, or another
	// extension's preset) and waits out the rest of it rather than warming at once.
	let settlingUntil = 0;

	/** The active tools, in pi's order - the order the first turn declares them in. */
	const activeTools = (): ToolInfo[] => {
		const all = new Map((pi.getAllTools?.() ?? []).map((t) => [t.name, t]));
		return (pi.getActiveTools?.() ?? []).flatMap((name) => all.get(name) ?? []);
	};

	/** The first turn's prefix, one token requested - or, on an older pi, just the load. */
	const warmBody = (model: WarmModel, ctx: WarmContext): object => {
		const systemPrompt = ctx.getSystemPrompt?.();
		if (systemPrompt === undefined) {
			return buildChatRequestBody({
				modelId: model.id,
				messages: [],
				options: requestOptions(model, settings),
				keepAlive: resolveModelSettings(settings.modelConfig, settings, model.id).keepAlive,
				reasoningCapable: false,
				reasoningLevel: undefined,
				thinkingLevelMap: undefined,
				tools: undefined,
			});
		}
		// pi sends no reasoning level when thinking is off.
		const reasoning = ctx.thinkingLevel === "off" ? undefined : ctx.thinkingLevel;
		const body = buildTurnRequest(
			model,
			{ systemPrompt, tools: activeTools(), messages: [] },
			{ reasoning },
			settings,
		);
		return { ...body, stream: false, options: { ...body.options, num_predict: 1 } };
	};

	/** Stop warm-ups still running for any other model: two at once fight over memory and the GPU. */
	const stopOthers = (modelId: string) => {
		for (const running of inFlight.values()) {
			if (running.modelId !== modelId) running.controller.abort();
		}
	};

	/** Unload every model this session loaded and never used, except the one now wanted. */
	const releaseOthers = (modelId: string) => {
		for (const [id, target] of loadedUnused) {
			if (id === modelId) continue;
			loadedUnused.delete(id);
			unloadModel(target, id).catch((e) =>
				dbg("unload-failed", { model: id, error: errorText(e) }),
			);
		}
	};

	// The context-size notices already shown, so each is said once a session.
	const saidSizes = new Set<string>();

	/**
	 * Ollama can hold a model at a different context size from the one a request
	 * asks for (forge #21). Seen on 0.40.22: a llama.cpp model was loaded again
	 * at the new size, taking it from whoever loaded it first; an MLX model kept
	 * its reported size and read a longer prompt anyway. Which happens is
	 * Ollama's call, so this only says the sizes differ, once, and nothing waits on it.
	 */
	const saySizeDiffers = (
		ctx: WarmContext,
		model: WarmModel,
		target: OllamaTarget,
		loadedAt: number | undefined,
		asking: number | undefined,
	) => {
		if (!loadedAt || !asking || loadedAt === asking) return;
		const key = JSON.stringify([target.baseUrl, model.id, loadedAt, asking]);
		if (saidSizes.has(key)) return;
		saidSizes.add(key);
		try {
			if (ctx.hasUI === false) return;
			ctx.ui?.notify?.(
				`${model.id} is loaded in Ollama with a context size of ${loadedAt.toLocaleString()}, and pi is about to ask for ${asking.toLocaleString()}. ` +
					"Ollama may load the model again at the new size, which interrupts anything else using it, or keep the size it has. " +
					"/ollama-context changes the size pi asks for.",
				"info",
			);
		} catch {
			// Display is best-effort.
		}
	};

	/**
	 * One look at what the server has loaded, before the warm-up loads anything.
	 * Remembers the model as ours to release, but only if we can see it wasn't
	 * loaded already; and if it was, at another context size, says so.
	 */
	const checkLoaded = async (
		model: WarmModel,
		target: OllamaTarget,
		ctx: WarmContext,
		asking: number | undefined,
	) => {
		if (loadedUnused.has(model.id)) return;
		try {
			const running = await runningModels(target);
			const loaded = running.find((m) => m.name === model.id);
			if (!loaded) loadedUnused.set(model.id, target);
			else saySizeDiffers(ctx, model, target, loaded.context_length, asking);
		} catch {
			// Can't tell: leave it alone rather than unload someone else's model.
		}
	};

	const warm = async (model: WarmModel, ctx: WarmContext, waitMs = 0) => {
		latest = model;
		const mine = ++requests;
		stopOthers(model.id);
		const promptsBefore = promptsSent;
		// The server this model is on: a pinned model waits for its own server,
		// not for the default one (forge #18).
		const target = targetFor(settings, model.baseUrl);
		await whenReady(target.baseUrl);
		if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
		// Only the most recent request goes ahead: a later one is for another
		// model, or for this model with a newer thinking level.
		if (mine !== requests || model !== latest) return;
		releaseOthers(model.id);
		// A prompt that went out while we waited is already loading the model and
		// reading the same prefix; a warm-up beside it would only compete with it.
		if (promptsSent !== promptsBefore) return;
		const body = warmBody(model, ctx);
		// Only an identical request is a duplicate: a new thinking level or tool
		// set is a different prefix and gets its own warm-up.
		const key = JSON.stringify(body);
		if (inFlight.has(key)) return;
		const controller = new AbortController();
		inFlight.set(key, { modelId: model.id, controller });
		const doing = ctx.getSystemPrompt ? "reading pi's prompt" : "loading the model";
		const stopTicker = startFooterTicker(ctx, `warming ${model.id} · ${doing}`);
		try {
			const asking = (body as { options?: { num_ctx?: number } }).options?.num_ctx;
			await checkLoaded(model, target, ctx, asking);
			await loadModel(target, body, { timeoutMs: WARM_TIMEOUT_MS, signal: controller.signal });
		} catch (e) {
			// Best-effort: the first real turn loads the model anyway, and reports
			// any real problem there. A stopped warm-up lands here too.
			dbg("warm-failed", { model: model.id, error: errorText(e) });
		} finally {
			inFlight.delete(key);
			stopTicker();
		}
	};

	// Resolved here, per request, so /ollama-preload takes effect at once. A
	// model's own `warm` in the config file wins over the global switch.
	const request = (model: WarmModel | undefined, ctx: WarmContext, waitMs = 0) => {
		if (model?.api !== "ollama-native") return;
		if (resolveModelSettings(settings.modelConfig, settings, model.id).warm) {
			void warm(model, ctx, waitMs);
		}
	};
	pi.on?.("session_start", (_event, ctx) => request(ctx.model, ctx));
	// A switch waits a moment before loading anything, so cycling through the
	// model list only warms the model the user stops on.
	pi.on?.("model_select", (event, ctx) => {
		settlingUntil = Date.now() + settleMs;
		request(event.model, ctx, settleMs);
	});
	pi.on?.("agent_start", () => {
		promptsSent++;
	});
	// A real turn makes the model the user's: from then on keep_alive decides
	// how long it stays loaded, and this session no longer unloads it.
	pi.on?.("message_end", (event, ctx) => {
		const message = event.message;
		if (message?.role !== "assistant" || message.api !== "ollama-native") return;
		const id = message.model ?? ctx.model?.id;
		if (id) loadedUnused.delete(id);
	});
	// A new thinking level can change how the prompt renders, so the cached
	// prefix no longer matches. The event carries the new level; ctx may not yet.
	pi.on?.("thinking_level_select", (event, ctx) =>
		request(
			ctx.model,
			{ ...ctx, thinkingLevel: event.level },
			Math.max(0, settlingUntil - Date.now()),
		),
	);

	return { preloadNow: (ctx) => request(ctx.model, ctx) };
}

/** "This has answered": waiters are released once it is marked, and it stays marked. */
export function createReadySignal(): { markReady(): void; whenReady(): Promise<void> } {
	let markReady!: () => void;
	const ready = new Promise<void>((resolve) => {
		markReady = resolve;
	});
	return { markReady: () => markReady(), whenReady: () => ready };
}

/**
 * "The Ollama server at this address has answered", one signal per server
 * (forge #18). Every refresh marks the servers it reached (startup, after
 * autostart launches the default one, /ollama-refresh). A warm-up waits on
 * the server its model is on, so it never races a server that isn't up yet,
 * and a server that is down doesn't hold back a model on another one.
 */
export function createServerReadiness(): {
	markReady(baseUrl: string): void;
	whenReady(baseUrl: string): Promise<void>;
} {
	const servers = new Map<string, ReturnType<typeof createReadySignal>>();
	const signalFor = (baseUrl: string) => {
		// The same address with and without a trailing slash is one server.
		const key = baseUrl.replace(/\/+$/, "");
		let signal = servers.get(key);
		if (!signal) {
			signal = createReadySignal();
			servers.set(key, signal);
		}
		return signal;
	};
	return {
		markReady: (baseUrl) => signalFor(baseUrl).markReady(),
		whenReady: (baseUrl) => signalFor(baseUrl).whenReady(),
	};
}
