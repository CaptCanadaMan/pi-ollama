// Extension commands: /ollama-status, /ollama-refresh, /ollama-info,
// /ollama-context, /ollama-preload, /ollama-stats
//
// Output is delivered via ctx.ui.notify() — the TUI-aware notification API
// from pi's ExtensionCommandContext. Direct console.log to stdout corrupts
// pi's carriage-return cursor positioning, especially on the first command
// of a session. notify() routes through pi's render loop so output integrates
// cleanly with the TUI regardless of when it fires.

import { loadPersistedConfig, savePersistedConfig } from "./config.js";
import { type DiscoveredModel, sessionContextWindow } from "./discovery.js";
import { errorText } from "./errors.js";
import { loadingRows, type PreloadCommandHooks, registerPreloadCommand } from "./preload-command.js";
import { listModels, runningModels, showModel, targetFor } from "./ollama-client.js";
import type { ApiKeyStatus, OllamaExtensionSettings } from "./settings.js";
import {
	formatSessionStats,
	readGenerationRecords,
	summarizeByModel,
} from "./stats.js";
import { parseThinking, thinkingSummary } from "./thinking.js";

// Minimal structural type for the ctx.ui surface we use.
// The real type is ExtensionCommandContext from @earendil-works/pi-coding-agent.
interface CommandUIContext {
	ui: {
		notify(message: string, type?: "info" | "warning" | "error"): void;
		select(
			title: string,
			options: string[],
			opts?: { signal?: AbortSignal; timeout?: number },
		): Promise<string | undefined>;
		input(
			title: string,
			placeholder?: string,
			opts?: { signal?: AbortSignal; timeout?: number },
		): Promise<string | undefined>;
	};
	/** pi's model registry: the models as pi has them, models.json overrides applied. */
	modelRegistry?: {
		find?: (provider: string, modelId: string) => { contextWindow?: number } | undefined;
	};
	/** Read-only session access. Optional: absent on older pi versions. */
	sessionManager?: { getEntries?: () => unknown[] };
}

// Minimal structural interface for the pi ExtensionAPI — only the methods
// this module calls.
interface Pi {
	registerCommand(
		name: string,
		config: {
			description: string;
			handler: (args: string, ctx: CommandUIContext) => void | Promise<void>;
		},
	): void;
}

// What /ollama-status says about OLLAMA_API_KEY. Never the key itself; and
// nothing at all when no key is set, which is the normal local setup.
const API_KEY_STATUS_LINES: Record<ApiKeyStatus, string | undefined> = {
	none: undefined,
	approved: "API key: approved for this host (OLLAMA_API_KEY)",
	unapproved:
		"API key: set in OLLAMA_API_KEY but not approved for this host - not sent. Restart pi to approve it.",
};

/**
 * One model as a row: id, the context size this session asks for, and
 * capability flags. The model's own maximum follows when it reported one
 * larger than that.
 */
function formatModelRow(m: DiscoveredModel, asked: number): string {
	const flags = [m.tools && "tools", m.vision && "vision", m.reasoning && "reasoning"]
		.filter(Boolean)
		.join(", ");
	const max =
		m.contextWindowKnown && m.contextWindow > asked
			? ` (max ${m.contextWindow.toLocaleString()})`
			: "";
	// A model pinned to a named server says which one; the rest are on the default server.
	const server = m.baseUrl ? `  @ ${m.baseUrl}` : "";
	return `${m.id.padEnd(32)} ctx:${asked.toLocaleString()}${max}  [${flags || "basic"}]${server}`;
}

// Called from index.ts to register all commands.
// The callbacks give commands access to the current model list and the one
// refresh path (discover, cache, register) without a circular dependency.
export function registerCommands(
	pi: Pi,
	settings: OllamaExtensionSettings,
	getModels: () => DiscoveredModel[],
	refresh: () => Promise<DiscoveredModel[]>,
	reregisterProvider: (models: DiscoveredModel[]) => void,
	hooks: PreloadCommandHooks = {},
): void {
	/**
	 * The context size this session asks for with a model, which is what goes
	 * out as num_ctx: the window pi has for it (models.json can change it), else
	 * the one registered.
	 */
	const askedContext = (m: DiscoveredModel, ctx: CommandUIContext): number => {
		let asPiHasIt: { contextWindow?: number } | undefined;
		try {
			asPiHasIt = ctx.modelRegistry?.find?.("ollama", m.id);
		} catch {
			// A context pi has already retired throws on use; the registered size stands.
		}
		return asPiHasIt?.contextWindow ?? sessionContextWindow(m, settings);
	};

	/** The same, for a model loaded on the default server. Undefined if it isn't ours, or is on another server. */
	const askedOfLoaded = (loadedName: string, ctx: CommandUIContext): number | undefined => {
		const ours = getModels().find((m) => m.id === loadedName);
		if (!ours || targetFor(settings, ours.baseUrl) !== settings) return undefined;
		return askedContext(ours, ctx);
	};

	pi.registerCommand("ollama-status", {
		description: "Show Ollama connection status and currently loaded models",
		handler: async (_args, ctx) => {
			const baseUrl = settings.baseUrl;
			const lines: string[] = [];
			const from =
				settings.hostSource === "env"
					? " (OLLAMA_HOST)"
					: settings.hostSource === "config"
						? " (host in pi-ollama.json)"
						: "";
			lines.push(`Ollama base URL: ${baseUrl}${from}`);
			lines.push("Model loading (/ollama-preload to change):");
			for (const row of loadingRows(settings)) lines.push(`  ${row}`);
			const keyLine = API_KEY_STATUS_LINES[settings.apiKeyStatus];
			if (keyLine) lines.push(keyLine);
			if (settings.startedOllamaStopHint) {
				lines.push(`Started by pi at startup. ${settings.startedOllamaStopHint}`);
			}

			// Listing models confirms Ollama is reachable and answering.
			try {
				await listModels(settings);
				const registered = getModels();
				// With `discover` set the server may well have more than is listed here.
				const limited = settings.modelConfig?.discover
					? " (only the ones named by discover in pi-ollama.json)"
					: "";
				lines.push(
					`✓ Ollama reachable — ${registered.length} model(s) registered${limited}`,
				);
				for (const m of registered) lines.push(`  ${formatModelRow(m, askedContext(m, ctx))}`);
			} catch (e) {
				ctx.ui.notify(`Ollama check failed at ${baseUrl}: ${errorText(e)}`, "error");
				return;
			}

			// Show currently loaded models via /api/ps (optional).
			try {
				const running = await runningModels(settings);
				if (running.length > 0) {
					lines.push(``, `Currently loaded in memory:`);
					for (const m of running) {
						// Only said when the sizes differ: which one holds is up to
						// Ollama (forge #21), so this states both and judges neither.
						const asked = m.context_length ? askedOfLoaded(m.name, ctx) : undefined;
						const differs =
							asked !== undefined && asked !== m.context_length
								? ` - this session asks for ${asked.toLocaleString()}`
								: "";
						const details = [
							m.size_vram && `${(m.size_vram / 1e9).toFixed(1)} GB VRAM`,
							m.context_length && `context ${m.context_length.toLocaleString()}${differs}`,
						].filter(Boolean);
						lines.push(`  ${m.name}${details.length ? ` (${details.join(", ")})` : ""}`);
					}
				} else {
					lines.push(``, `No models currently loaded in memory`);
				}
			} catch {
				// /api/ps is optional — older Ollama versions may not have it.
			}

			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	pi.registerCommand("ollama-refresh", {
		description:
			"Re-discover models from Ollama and re-register the provider",
		handler: async (_args, ctx) => {
			try {
				const models = await refresh();
				ctx.ui.notify(
					`Refreshed model list from ${settings.baseUrl} — ${models.length} model(s) registered`,
					"info",
				);
			} catch (e) {
				ctx.ui.notify(`Refresh failed: ${errorText(e)}`, "error");
			}
		},
	});

	pi.registerCommand("ollama-info", {
		description:
			"Show capability details for an Ollama model. Usage: /ollama-info [model-id] (omit to pick from list)",
		handler: async (args, ctx) => {
			const typed = args.trim();
			let chosen: string | undefined;

			if (typed) {
				chosen = typed;
			} else {
				const registered = getModels();
				if (registered.length === 0) {
					ctx.ui.notify(
						"No Ollama models registered. Run /ollama-refresh first.",
						"warning",
					);
					return;
				}
				// Build enriched labels matching /ollama-status's row format,
				// with a label→id map so the picker returns a clean model id.
				const labelToId = new Map<string, string>();
				const options: string[] = [];
				for (const m of registered) {
					const label = formatModelRow(m, askedContext(m, ctx));
					labelToId.set(label, m.id);
					options.push(label);
				}
				const selected = await ctx.ui.select(
					"Select a model to inspect",
					options,
				);
				if (!selected) {
					// User cancelled the picker — quiet exit, no notify.
					return;
				}
				chosen = labelToId.get(selected) ?? selected;
			}

			try {
				const show = await showModel(settings, chosen);
				// Which pi thinking levels this model gets, and anything it
				// accepts that pi has no level name for (gh#13).
				const thinking = parseThinking(show.thinking);
				const summary =
					thinking || show.capabilities?.includes("thinking")
						? `${thinkingSummary(thinking)}\n\n`
						: "";
				ctx.ui.notify(
					`${chosen}\n\n${summary}${JSON.stringify(show, null, 2)}`,
					"info",
				);
			} catch (e) {
				ctx.ui.notify(`Couldn't show ${chosen}: ${errorText(e)}`, "error");
			}
		},
	});

	pi.registerCommand("ollama-context", {
		description:
			"Set the num_ctx value pi-ollama sends to /api/chat. Persistent across restarts.",
		handler: async (_args, ctx) => {
			const PRESETS: Array<{ label: string; value: number }> = [
				{ label: "4,096 tokens (low memory)", value: 4096 },
				{ label: "8,192 tokens", value: 8192 },
				{ label: "16,384 tokens", value: 16384 },
				{ label: "32,768 tokens (current default cap)", value: 32768 },
				{ label: "65,536 tokens", value: 65536 },
				{ label: "131,072 tokens", value: 131072 },
			];
			const USE_DEFAULT = "Use system default (model maximum, capped at 32,768)";
			const CUSTOM = "Custom value…";

			const current = settings.contextLength;
			const currentNote =
				current !== undefined
					? `Current override: ${current.toLocaleString()} tokens`
					: "Current: system default (no override)";

			const options = [
				...PRESETS.map((p) => p.label),
				USE_DEFAULT,
				CUSTOM,
			];

			const selected = await ctx.ui.select(
				`Context length for /api/chat — ${currentNote}`,
				options,
			);
			if (!selected) {
				// User cancelled — quiet exit.
				return;
			}

			let newValue: number | undefined;

			if (selected === USE_DEFAULT) {
				newValue = undefined;
			} else if (selected === CUSTOM) {
				const raw = await ctx.ui.input(
					"Enter context length in tokens",
					"e.g., 16384",
				);
				if (!raw) {
					// User cancelled the input — quiet exit.
					return;
				}
				const n = parseInt(raw.trim(), 10);
				if (!Number.isFinite(n) || n <= 0) {
					ctx.ui.notify(
						"Invalid context length. Must be a positive integer.",
						"error",
					);
					return;
				}
				newValue = n;
			} else {
				const matched = PRESETS.find((p) => p.label === selected);
				if (!matched) {
					ctx.ui.notify("Unrecognized selection.", "error");
					return;
				}
				newValue = matched.value;
			}

			// Persist to disk AND mutate the shared settings object so the
			// next /api/chat request picks up the new value without a relaunch.
			const persisted = loadPersistedConfig();
			if (newValue === undefined) {
				delete persisted.contextLength;
			} else {
				persisted.contextLength = newValue;
			}
			const unsaved = savePersistedConfig(persisted);
			if (unsaved) {
				ctx.ui.notify(`Not changed: ${unsaved}`, "error");
				return;
			}
			settings.contextLength = newValue;

			// Re-register the provider so pi's model registry (and the UI
			// context-usage counter) reflects the new effective contextWindow.
			// Without this the wire request would carry the new num_ctx but the
			// UI would keep showing the discovered max — a misleading mismatch.
			reregisterProvider(getModels());

			if (newValue === undefined) {
				ctx.ui.notify(
					"Context length override cleared. Using system default (model maximum, capped at 32,768 tokens).",
					"info",
				);
			} else {
				ctx.ui.notify(
					`Context length set to ${newValue.toLocaleString()} tokens. Applies to the next /api/chat request and persists across pi launches.`,
					"info",
				);
			}
		},
	});

	registerPreloadCommand(pi, settings, hooks);

	pi.registerCommand("ollama-stats", {
		description: "Show tok/s throughput for this session's Ollama generations",
		handler: (_args, ctx) => {
			if (!settings.throughput) {
				ctx.ui.notify(
					"Throughput telemetry is switched off (OLLAMA_NATIVE_THROUGHPUT=0). Unset it and relaunch pi to record generations.",
					"info",
				);
				return;
			}
			// All entries, not just the current branch: throughput describes the
			// machine and the model, whichever branch the work happened on.
			const entries = ctx.sessionManager?.getEntries?.() ?? [];
			ctx.ui.notify(
				formatSessionStats(summarizeByModel(readGenerationRecords(entries))),
				"info",
			);
		},
	});
}
