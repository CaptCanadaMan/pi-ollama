# Reliability and troubleshooting

[← README](../README.md) · [Configuration](configuration.md) · [Model management](model-management.md)

pi-ollama uses Ollama's native streaming API, then translates the chunks into pi's normal text, thinking, tool-call, completion, and error events. Most users don't need to know how this works, but the failure modes explain why some errors look different from those in other providers.

## What the provider checks

**Ghost-token responses.** Occasionally Ollama reports that it generated tokens but sends no visible message. pi-ollama detects a ghost response at the start of a stream and retries the request, up to `OLLAMA_NATIVE_GHOST_RETRIES` times (default: 2). This retry is specific to the detected ghost case, not a general retry of every failed request.

**Incomplete streams.** If a connection closes before an Ollama `done: true` event, the extension reports an error instead of calling the partial output a success. It won't blindly replay a partially delivered turn, since that could duplicate model output or a tool action.

**Empty streams and responses.** A stream with no chunks, or a completed generation with tokens reported but no usable text, thinking, or tool calls, is reported as a failure with diagnostic context.

**Tool calls lost during parsing.** Ollama can generate what appears to be a tool call but fail to parse it into the structured `tool_calls` field. That can otherwise look like the model announced an action but never acted. pi-ollama checks certain generated-versus-streamed token patterns and raises an error rather than silently completing a turn. The heuristic backs off for batched streams, where chunk counts aren't comparable to token counts. In practice that means `:cloud` models served through a local Ollama, which arrive many tokens to a chunk, so this check doesn't cover them.

These guards make failures visible; they **cannot guarantee** that every model will produce valid tool arguments or that every upstream failure can be recovered automatically.

## Vision

When the selected model advertises vision support, user images and supported image content in tool results are forwarded through Ollama's native `images` arrays. A model without vision support doesn't receive image payloads. Actual results still depend on the model's capabilities and the content shape returned by tools.

## Common problems

| Symptom | Check / next action |
| --- | --- |
| No Ollama models in pi | Run `/ollama-status`. Confirm the server is running and has a pulled *chat* model. Then `/ollama-refresh`. |
| Local Ollama isn't running | Start Ollama manually or accept pi's macOS/Linux startup offer. The offer is only for a local, connection-refused address. |
| Remote host can't be reached | Verify `OLLAMA_HOST` or saved `host`, network route, proxy path, and port. A cached model list does not mean the server is online. |
| Model is missing after `ollama pull` | Run `/ollama-refresh`; if `discover` is configured, add the exact model ID to that list. |
| A model shows no tool, vision or thinking support that it should have | Its `/api/show` lookup probably failed or timed out at startup. Run `/ollama-refresh`. |
| Model fails to load / out of memory | Lower `/ollama-context`, use a smaller model or quantization, and inspect Ollama's server log. A very large context may trigger an Ollama reload. |
| Context overflow | With Ollama 0.12.5+, pi should be able to compact as appropriate. If auto-compaction is off, use `/compact`. If a single message is too large, reduce it or raise context within hardware limits. |
| Pi announces a tool call but nothing happens | Check the error and Ollama server log for `tool call parsing failed`. Models can invent unsupported arguments or fail with loose object schemas. |
| Thinking toggle doesn't behave as expected | Run `/ollama-info`, then `/ollama-refresh` after an Ollama update. For unusual models, use pi's `thinkingLevelMap` / `"__model_default__"` override. |
| First turn is unexpectedly slow | Check whether warm-up is enabled and finished; model loading and prompt evaluation cost time. The live tok/s number excludes much of that delay. |
| Other apps suddenly reload a model | `/ollama-preload` defaults to unloading used models when you switch away or exit. Change **Unload on Swap or Exit** on shared servers. |
| Another app's model gets reloaded when pi starts | pi may be asking for a different context size from the one the model was loaded at. `/ollama-status` shows both sizes when they differ. Set the same size on both sides, with `/ollama-context` in pi. See [When the conversation fills the window](model-management.md#when-the-conversation-fills-the-window). |
| Saved configuration seems ignored | Check for a parse/validation notification, restart pi after manual edits, and check the precedence rules in [Configuration](configuration.md#which-setting-wins). |
| Remote bearer token is rejected | Check that your proxy enforces bearer tokens, that the key was approved for the **default** host, and that the configured target matches the approval. |

### Ollama server logs

On macOS, look for Ollama's server log under `~/.ollama/logs/server.log`. On a Linux systemd installation, `journalctl -u ollama` is a useful starting point. Your actual log location depends on how Ollama was installed and launched.

An error mentioning a tool-call parsing failure is often a model/tool-schema compatibility problem, not a transient network problem. Repeating an identical request may reproduce it every time.

## Debugging and request dumps

For per-chunk logging without disrupting pi's terminal UI:

```bash
OLLAMA_NATIVE_DEBUG=1 pi
```

The default log file is:

```text
~/.pi/agent/cache/pi-ollama-debug.log
```

Watch it from another terminal:

```bash
tail -f ~/.pi/agent/cache/pi-ollama-debug.log
```

Set `OLLAMA_NATIVE_DEBUG_LOG=/path/to/file.log` to change the destination. Use `OLLAMA_NATIVE_DUMP_DIR=/path/to/dumps` to capture paired `req-*.json` and `res-*.ndjson` request/response artifacts for reproducing protocol problems.

**Treat these files as sensitive.** They can contain prompts, source code, tool results, screenshots, private data, and other material from your agent session. Review and sanitize them before attaching them to public issues. Avoid putting API keys or identifying host information into reports.

## Reporting a useful issue

The fastest way to investigate a failure is to include:

- Pi version, pi-ollama version, Ollama version, OS, and model ID/quantization.
- Whether Ollama is local, remote, or behind a proxy; avoid sharing credentials.
- The relevant command or minimal reproduction, expected behavior, and actual behavior.
- Whether the issue occurs with tools, thinking, images, a particular context length, or model switching.
- A sanitized error message or short log excerpt, if available.

Use the repository's [Issues](https://github.com/CaptCanadaMan/pi-ollama/issues) page. For a change that creates a new configuration surface or affects multiple modules, it helps to discuss the approach before submitting a large PR.

## Known boundaries

- pi-ollama cannot fix invalid tool syntax produced by a model or every Ollama-side parser bug.
- It doesn't rewrite what a model says. With thinking off, some models occasionally put a stray `</think>` in the reply text, with a second draft or a leftover fragment after it. pi-ollama passes that text on as Ollama sent it; guessing which part is the real reply would risk dropping the wrong one. A program that reads replies aloud or shows them elsewhere should filter on its own side.
- It doesn't auto-pull models.
- It doesn't provide a secure public API by itself. If you expose Ollama remotely, enforce network and authentication controls outside the extension.
- Direct Ollama Cloud is not a tested target. The focus is local and self-hosted Ollama.
- Thinking behavior is model- and Ollama-version-dependent; not every reasoning-capable model accepts the same values.
