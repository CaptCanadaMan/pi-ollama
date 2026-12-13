# Configuration

[← README](../README.md) · [Model management](model-management.md) · [Troubleshooting](reliability.md)

You can use pi-ollama without creating any configuration file. It connects to a local Ollama server, discovers chat models, and uses the current pi model selection. The slash commands are the easiest way to change everyday settings.

For a remote server, several model profiles, or a headless pi process, edit:

```text
~/.pi/agent/pi-ollama.json
```

The file is JSON. Add fields to the existing file if you've already used `/ollama-context`, `/ollama-preload`, or `/ollama-think`: those commands save to the same place. Restart pi after manual edits. If you set `PI_CODING_AGENT_DIR`, the config file, discovery cache and default debug log follow that directory.

Older installations using `~/.pi/agent/cache/pi-ollama-config.json` are migrated automatically. The durable file is **not** in `cache/` anymore.

## A complete example

```json
{
  "host": "192.168.1.20:11434",
  "autostart": "never",
  "discover": ["qwen2.5-coder:7b", "gemma4:12b"],
  "warm": true,
  "releaseAfter": "keep",
  "servers": {
    "workstation": { "host": "10.0.0.5:11434" }
  },
  "models": {
    "qwen2.5-coder:7b": { "warm": true, "keepAlive": "30m" },
    "gemma4:12b": {
      "server": "workstation",
      "warm": false,
      "releaseAfter": 0,
      "thinkingLevel": "off"
    }
  }
}
```

These are illustrative model IDs and addresses. Only use exact model names returned by your own Ollama server. Don't copy the full example blindly; start with the one setting you need.

## Which setting wins?

| Setting | Order of precedence |
| --- | --- |
| Default Ollama address | `OLLAMA_HOST` → saved `host` → `http://localhost:11434` |
| Context size | Saved `/ollama-context` preference → `OLLAMA_CONTEXT_LENGTH` → model's reported limit capped at 32,768 |
| Preload on select | Per-model `warm` → saved global `warm` → `OLLAMA_NATIVE_WARM` → on |
| Idle timeout (`keep_alive`) | Per-model `keepAlive` → saved global value → `OLLAMA_KEEP_ALIVE` → Ollama server default |
| Unload on swap/exit | Per-model `releaseAfter` → saved global `releaseAfter` → immediate (`0`) |
| Startup thinking level | Per-model `thinkingLevel` if supported; otherwise pi's selection |

The global loading values can be changed from `/ollama-preload`. When a per-model override exists, it takes precedence over that global choice.

A requested context length larger than the **reported** maximum for a model is capped for that model; the saved preference itself is not overwritten. See [Context and compaction](model-management.md#context-and-compaction).

## Key fields

| Field | Type / example | Meaning |
| --- | --- | --- |
| `host` | `"192.168.1.20:11434"` | Default Ollama host when `OLLAMA_HOST` is unset. |
| `autostart` | `"always"` or `"never"` | Remember whether to automatically launch an unavailable *local* Ollama. Leaving it out allows the interactive question. |
| `discover` | `["model:tag"]` | Restrict discovery on the default server to these exact model IDs. |
| `warm` | `true`, `false` | Global Preload on Select setting. |
| `keepAlive` | `"30m"`, `-1` | Global idle timeout; omitted means defer to environment/server. Usually set with `/ollama-preload`. |
| `releaseAfter` | `0`, `"10m"`, `"keep"` | Global model-unloading behavior after leaving a used model or exiting pi. |
| `servers` | `{ "name": {"host":"..."} }` | Named Ollama hosts for specific models. |
| `models` | `{ "model:tag": {...} }` | Per-model settings listed below. |
| `contextLength` | positive integer | Saved context preference; ordinarily managed by `/ollama-context`. |

Other fields may be written by pi commands, including the API-key approval fingerprint. Don't put the actual secret in this file.

### Per-model fields

| Field | Supported values | Purpose |
| --- | --- | --- |
| `keepAlive` | Duration such as `"10m"`, or whole seconds; `-1` means never idle-unload | Ollama `keep_alive` for that model. |
| `warm` | `true` / `false` | Whether to preload on selection. |
| `releaseAfter` | `0`, duration, whole seconds, or `"keep"` | Unload immediately, after a delay, or not on deselection. |
| `server` | Name from `servers` | Route the model to that Ollama instance. |
| `thinkingLevel` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` | Preferred thinking level when selecting the model, subject to what the model supports. |

Model IDs must match what `/ollama-status` reports. Keys beginning with `_` are ignored, so you can leave short notes in a model entry. Invalid settings are reported at startup rather than silently treated as valid.

If the JSON file is malformed, the extension can continue with defaults, **but slash commands won't overwrite the broken file**. Fix the JSON before changing saved settings.

## Multiple self-hosted servers

```json
{
  "servers": {
    "gpu-box": { "host": "10.0.0.5:11434" }
  },
  "models": {
    "gemma4:12b": { "server": "gpu-box" }
  }
}
```

Only pinned models are discovered on a named server; the extension doesn't enumerate that server's entire catalogue. If the same model ID appears on both servers, the pinned entry takes precedence. A cached description may be used when a server isn't reachable at startup.

A host can be a bare hostname, `host:port`, or an HTTP(S) URL, including a reverse-proxy path. Bare hosts use port 11434. Addresses containing embedded username/password, query strings, or URL fragments are refused for saved and named servers.

`OLLAMA_API_KEY` **does not go to named servers**. It is associated with the approved default server only.

## Selective discovery

```json
{ "discover": ["qwen2.5-coder:7b", "gemma4:12b"] }
```

Normally, pi-ollama calls `/api/tags` and then `/api/show` for each model. With `discover`, it skips the full listing and looks up only the exact named models on the default server. This can make startup less noisy on a server holding many models, or help an RPC process expose just one known model.

Pinned named-server models are still discovered without being repeated in `discover`. `/ollama-refresh` respects the same list. An invalid or empty list is ignored, and full discovery is used instead.

A name the server doesn't have, or one that isn't a chat model, is reported when pi starts and isn't registered. Nothing is guessed for it.

## Thinking overrides in pi's models.json

The `/ollama-think` command and `thinkingLevel` preference select a *starting level*. Which values are available comes from Ollama's model capability data, unless you override them in **pi's** `models.json`.

Some models accept their maximum native thinking behavior only when `think` is **omitted**, rather than when a named value is sent. Use the exact sentinel `"__model_default__"` in pi's `thinkingLevelMap`:

```json
{
  "providers": {
    "ollama": {
      "modelOverrides": {
        "your-model:tag": {
          "thinkingLevelMap": {
            "xhigh": "__model_default__"
          }
        }
      }
    }
  }
}
```

That maps pi's `xhigh` selection to an omitted `think` field. **It is not the same as `"off"`**, which requests `think: false` on models that support it. For a model whose Ollama `/api/show` reports no thinking capability at all, add `"reasoning": true` to the model override so pi offers thinking controls.

Use pi's `modelOverrides` for per-model `contextWindow` and `maxTokens` too. Keep context overrides consistent with the memory you can actually allocate on Ollama: pi applies its overrides to the provider model, so very large overrides can change what the provider sends as `num_ctx`.

Sampling and GPU settings belong in an [Ollama Modelfile](https://github.com/ollama/ollama/blob/main/docs/modelfile.mdx) using `PARAMETER`, not in `pi-ollama.json`.

## Environment variables

| Variable | Default | Notes |
| --- | --- | --- |
| `OLLAMA_HOST` | Saved `host` or `localhost:11434` | Overrides the saved default host. |
| `OLLAMA_CONTEXT_LENGTH` | Unset | Requested context length; a saved `/ollama-context` choice wins. |
| `OLLAMA_KEEP_ALIVE` | Unset | Ollama-compatible duration or integer; a saved/per-model choice wins. When unset, the request omits `keep_alive` unless a model profile supplies it. |
| `OLLAMA_API_KEY` | Unset | Bearer token for the approved default host only. |
| `OLLAMA_NATIVE_WARM` | On | Set to `0`, `false`, `off`, or `no` to disable preloading unless saved settings override it. |
| `OLLAMA_NATIVE_THROUGHPUT` | On | Set to `0` to disable token-rate telemetry and session records. |
| `OLLAMA_NATIVE_GHOST_RETRIES` | `2` | Maximum retries for the detected ghost-token response case. |
| `OLLAMA_NATIVE_DEBUG` | Off | `1` enables file-based debug logging. |
| `OLLAMA_NATIVE_DEBUG_LOG` | Agent cache path | Custom debug log location. |
| `OLLAMA_NATIVE_DUMP_DIR` | Unset | Write request/response diagnostic files. Treat their contents as sensitive. |

For debugging details, see [Reliability and troubleshooting](reliability.md#debugging-and-request-dumps).

## Remote authentication

A standard local Ollama server doesn't require an API key. `OLLAMA_API_KEY` is intended for a **self-hosted Ollama behind a proxy that actually checks bearer tokens**:

```bash
OLLAMA_HOST=https://ollama.example.net OLLAMA_API_KEY=your-token pi
```

On the first interactive start with a new host/key combination, pi asks for approval. The extension saves the host and a fingerprint of the key, **not the key**. In unattended modes an unapproved key is never sent; approve it once in a terminal first. `/ollama-status` reports approval status without printing the secret.

To stop sending a key, unset `OLLAMA_API_KEY`. To revoke the saved approval, remove `apiKeyApproval` from `pi-ollama.json`.

**Security:** pi-ollama does not add authentication to an unprotected Ollama server. Secure the server itself with network restrictions, a VPN/tailnet, or an authenticated reverse proxy. Prefer HTTPS when sending tokens across networks you don't fully control.

## Local Ollama startup

If the local address refuses a connection, pi can offer to launch Ollama on macOS or Linux. The choices are **Start now**, **Always**, **Not now**, and **Never ask again**. Always/Never are stored as `autostart`. The prompt is not shown for remote servers or for an unresponsive server that's already listening.

On macOS, the Ollama app is launched in the background. On Linux, a background `ollama serve` is started with a stop hint. In RPC/print/JSON modes, no question is asked; only `"autostart": "always"` enables starting it automatically.
