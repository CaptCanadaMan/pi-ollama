<p align="center">
  <img src="assets/banner.webp" alt="pi-ollama banner" width="100%">
</p>

# pi-ollama

**Local-first Ollama support for the [Pi coding agent](https://github.com/earendil-works/pi).**

pi-ollama is a native Ollama provider for Pi. It connects directly to Ollama's `/api/chat` API and handles the things that matter when running coding agents on your own hardware: streaming and tool calls, context limits, thinking controls, model loading, and performance feedback.

It runs as a Pi extension. No Pi core changes, hosted account, or separate service are required. Use Ollama on the same machine or on another machine you control.

## Why use it?

Pi can already reach Ollama through its OpenAI-compatible endpoint. That works for some setups, but the native API exposes controls and response details that the compatibility route doesn't fully carry. pi-ollama uses that native path to make Ollama models behave more predictably inside Pi.

| Area | What pi-ollama adds |
| --- | --- |
| **Agent reliability** | Native streaming and tool calls, vision content from messages and tool results, and checks for empty or incomplete Ollama responses. |
| **Context** | An explicit `num_ctx` on each request, a sensible default cap, and `truncate: false` so supported Ollama versions report overflows instead of silently dropping history. Pi handles compaction. |
| **Thinking** | Model-specific thinking levels, explicit thinking-off where supported, and per-model startup preferences. |
| **Model management** | Discovery, optional local Ollama startup, background prompt warm-up, and controls for how long models remain loaded. |
| **Self-hosted setups** | A saved default host, named servers, selective model discovery, and opt-in bearer-token use behind an authenticated proxy. |
| **Performance** | An estimated live tokens/second display, exact Ollama-reported final throughput, and session statistics. |
| **Automation** | Noninteractive startup behavior and reduced status noise when Pi is driven over RPC. |

The focus is **local and self-hosted inference**, not Ollama Cloud as a hosted-provider integration. The extension doesn't download models or configure GPU allocation for you; those remain Ollama's job.

## Quick start

You need [Pi](https://github.com/earendil-works/pi), [Ollama](https://ollama.com/), Node.js **22.19+**, and a chat model available to your Ollama server. Use a model with tool support if you intend to run Pi's coding tools.

```bash
pi install npm:pi-ollama
```

With Ollama running, start Pi:

```bash
pi
```

Inside Pi:

1. Run `/ollama-status` to check the connection and registered models.
2. Choose an Ollama model in Pi's model picker.
3. Use Pi normally. Run `/ollama-refresh` after pulling another model.

By default, the extension connects to `http://localhost:11434`. If Ollama isn't running locally, Pi can offer to start it on macOS or Linux. For a server on your network:

```bash
OLLAMA_HOST=192.168.1.20:11434 pi
```

You can save that host instead of setting the environment variable every time. See [Configuration](docs/configuration.md).

> **Shared-server note:** By default, a model *used in this Pi session* is unloaded when you switch away from it or exit Pi. Unloading affects other clients connected to the same Ollama server. If you share one server across agents or applications, set **Unload on Swap or Exit → Never unload** in `/ollama-preload` (or choose a longer delay). See [Model loading](docs/model-management.md#model-loading-and-residency).

## Everyday commands

| Command | What it does |
| --- | --- |
| `/ollama-status` | Connection details, settings, registered models, and loaded models. |
| `/ollama-refresh` | Refresh discovered models and their capabilities. |
| `/ollama-info [model-id]` | Show a model's reported capabilities; without an ID, choose from a list. |
| `/ollama-context` | Set the requested context length (`num_ctx`), saved across launches. |
| `/ollama-think` | Set a model's preferred starting thinking level. |
| `/ollama-preload` | Set preloading, idle timeout, and unload-on-swap/exit behavior. |
| `/ollama-stats` | Last, average, and fastest generation speed and token totals for the session. |

For most setups, these commands are all the configuration you'll need.

## How the settings fit together

Three systems have a say in what happens on a turn:

| Where | What belongs there |
| --- | --- |
| **Pi** | Agent sessions and tools, model selection, compaction, and general per-model overrides such as `contextWindow` / `maxTokens`. |
| **pi-ollama** | Native request conversion, context allocation, capability mapping, thinking defaults, model loading, routing, and diagnostics. |
| **Ollama** | Model weights, quantization, GPU allocation, sampling defaults and Modelfiles, and the actual inference process. |

The optional extension settings live in `~/.pi/agent/pi-ollama.json`. You can configure a default host, pin models to named servers, select only the models you want discovered, and set per-model loading behavior.

For example:

```json
{
  "host": "192.168.1.20:11434",
  "discover": ["qwen2.5-coder:7b"],
  "models": {
    "qwen2.5-coder:7b": { "warm": true, "releaseAfter": "keep" }
  }
}
```

Everything is optional; a local Ollama installation works without a config file. See [Configuration](docs/configuration.md) for precedence, named servers, environment variables, authentication, and Pi's `models.json` overrides.

## What happens under the hood?

For each turn, Pi calls the extension's `streamSimple` provider. pi-ollama converts messages and tools, builds a native Ollama request, then streams the result back to Pi as text, thinking, tool calls, usage, or an error.

A few details make that distinction worthwhile:

- **Context and compaction:** `num_ctx` is sent on the request. On Ollama 0.12.5+, `truncate: false` can turn silent loss of older messages into a detectable overflow for Pi to handle.
- **Model-aware thinking:** If Ollama reports accepted `think` values, pi-ollama maps them into Pi's thinking controls. Some models need a special override to leave the field *unset*, which is not the same as turning thinking off.
- **Warm-up:** The extension can load the selected model and have Ollama process Pi's prompt and tool definitions in the background, reusing the real request-building path. This improves perceived first-turn latency on hardware where loading and prompt evaluation are slow; it doesn't make inference itself faster.
- **Failure handling:** Incomplete streams, empty generations, and certain Ollama tool-call parsing failures are surfaced as errors rather than accepted as successful turns.
- **Telemetry:** The live tokens/second number is an estimate; the final number comes from Ollama's own `eval_count` and `eval_duration`. They are deliberately labeled differently.

The detailed behavior, trade-offs, and diagnostic tools are in [Model management](docs/model-management.md) and [Reliability and troubleshooting](docs/reliability.md).

## Compatibility and limitations

- **Pi:** The v0.4.0 release was tested against `@earendil-works/pi-coding-agent` **1.6.0**. Older Pi versions may work, but this release was not tested against them.
- **Ollama:** Requires `/api/chat`. Detectable context overflow requires **0.12.5+**; discovery of model-specific thinking values requires **0.34+**. Older versions may work with reduced behavior.
- **Node.js:** **22.19+**.
- **Platforms:** Local autostart is implemented for macOS and Linux. Remote Ollama can be used over a reachable host or proxy.
- **Ollama Cloud:** Direct hosted-cloud access isn't a tested target. A locally running Ollama can expose its own `:cloud` models after `ollama signin`.
- **Model downloads:** Pull models with Ollama itself; pi-ollama does not auto-pull.

## Documentation

- [Configuration](docs/configuration.md) — config file, environment variables, multiple servers, thinking overrides, and authentication.
- [Model management](docs/model-management.md) — discovery, context, compaction, warm-up, residency, and tokens/second.
- [Reliability and troubleshooting](docs/reliability.md) — streaming failure modes, vision, debugging, and common fixes.
- [Automation, architecture, and development](docs/development.md) — RPC behavior, request flow, tests, local development, and uninstall instructions.

## Project background

I started this because I was trying to use Pi with local Ollama models and ran into tool-calling problems. That opened a can of worms. Some of the original issues have since been fixed upstream, but the native integration kept proving useful for context handling, thinking, model loading, and day-to-day local inference.

This is a small, independently maintained project. Bugs, reproducible examples, and focused PRs are welcome. The [issues page](https://github.com/CaptCanadaMan/pi-ollama/issues) is a good place to start, especially before a large feature change.

Thanks to the people who've tested it, reported problems, and contributed ideas and code—including [@TRex22](https://github.com/TRex22) for the throughput and per-model configuration discussions ([#10](https://github.com/CaptCanadaMan/pi-ollama/pull/10), [#14](https://github.com/CaptCanadaMan/pi-ollama/pull/14)), and [@dwhacks](https://github.com/dwhacks) for the saved-host proposal ([#16](https://github.com/CaptCanadaMan/pi-ollama/pull/16)). The PR history has the details and credits for individual changes.

Related: [Pi](https://github.com/earendil-works/pi) · [Pi's local-provider discussion](https://github.com/earendil-works/pi/issues/3357) · [Ollama](https://github.com/ollama/ollama)

Other Pi/Ollama integrations take different approaches, including [@jamesjfoong/pi-ollama](https://github.com/jamesjfoong/pi-ollama), [@0xKobold/pi-ollama](https://github.com/0xKobold/pi-ollama), and [pi-ollama-cloud](https://github.com/fgrehm/pi-ollama-cloud).

## License

[MIT](LICENSE) © 2026 CaptCanadaMan
