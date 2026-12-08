// Asking before OLLAMA_API_KEY is sent to a server.
//
// The key is only ever sent to the host it was approved for (see
// settings.resolveApiKey). When the key is set but not approved for the
// configured host - first use, a new OLLAMA_HOST, or a new key - pi asks once
// at startup. The approval stores the host and a fingerprint of the key,
// never the key itself.
//
// It asks only in a terminal. Driven over RPC, an unapproved key is not sent
// and one notice says how to approve it; with no UI at all it is just not sent.

import { loadPersistedConfig, savePersistedConfig } from "./config.js";
import type { DiscoveredModel } from "./discovery.js";
import { errorText } from "./errors.js";
import { isTerminal } from "./mode.js";
import type { SessionStartPi } from "./session-start.js";
import { keyFingerprint, type OllamaExtensionSettings } from "./settings.js";

const APPROVE = "Yes, send it to this server";
const DECLINE = "No, not this session";

export function registerApiKeyApproval(
	pi: SessionStartPi,
	settings: OllamaExtensionSettings,
	refresh: () => Promise<DiscoveredModel[]>,
	envKey: string | undefined,
): void {
	pi.on?.("session_start", async (event, ctx) => {
		const key = envKey?.trim();
		const shouldAsk =
			key && settings.apiKeyStatus === "unapproved" && ctx.hasUI && event.reason === "startup";
		if (!shouldAsk) return;
		// Over RPC the question would go to the driving program, which has
		// nobody at a terminal to answer it (forge #16). The key stays unsent;
		// say so, and how to approve it.
		if (!isTerminal(ctx)) {
			ctx.ui.notify(
				`OLLAMA_API_KEY is set but not approved for ${settings.baseUrl}, so it was not sent. ` +
					`Run pi once in a terminal with the same OLLAMA_HOST and key to approve it.`,
				"warning",
			);
			return;
		}

		const answer = await ctx.ui.select(
			`OLLAMA_API_KEY is set. Send it to ${settings.baseUrl}?`,
			[APPROVE, DECLINE],
		);
		if (answer !== APPROVE) return;

		const config = loadPersistedConfig();
		config.apiKeyApproval = { host: settings.baseUrl, fingerprint: keyFingerprint(key) };
		const unsaved = savePersistedConfig(config);
		// Approved for this session either way; unsaved means pi asks again next time.
		if (unsaved) ctx.ui.notify(`The approval wasn't saved: ${unsaved}`, "warning");

		settings.apiKey = key;
		settings.apiKeyStatus = "approved";
		try {
			await refresh();
		} catch (e) {
			ctx.ui.notify(`Approved the key, but re-discovering models failed: ${errorText(e)}`, "error");
		}
	});
}
