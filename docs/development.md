# Automation, architecture, and development

[← README](../README.md) · [Configuration](configuration.md) · [Reliability](reliability.md)

## Using pi-ollama from another program

The extension also loads when pi is started in RPC mode (`pi --mode rpc`). In this mode there's no person answering interactive prompts, so pi-ollama uses saved configuration and avoids opening terminal-only dialogs.

A few differences from a normal terminal session matter:

- **Local Ollama startup:** If the server is down, it won't offer a prompt. Save `"autostart": "always"` in `~/.pi/agent/pi-ollama.json` to allow automatic startup of a local Ollama during extension initialization. With `"never"` or an unset choice, it reports the problem and continues with whatever cached models it knows about.
- **Model resolution:** Automatic startup runs before pi needs to resolve a model specified with `--provider ollama --model <id>`; this is useful in a fresh agent directory.
- **Authentication:** An unapproved `OLLAMA_API_KEY` is never sent. Approve the specific host/key pair in an interactive pi session first, then reuse it in RPC.
- **Configuration problems:** Validation issues become notifications rather than blocking questions.
- **Warm-up:** RPC gets one start-status and one clear-status event per warm-up, without an animated terminal spinner.
- **Throughput:** RPC gets Ollama's final generation metric once per response rather than frequent estimated values; session records and `/ollama-stats` retain their usual behavior.

In pi's `print` and `json` modes, extension UI messages aren't shown. Configuration problems can go to stderr, and unapproved keys remain blocked.

Selective model discovery can cut startup work for automated workflows that only use one or two known models. See [`discover`](configuration.md#selective-discovery).

## Provider architecture

pi-ollama registers an `ollama` provider through pi's extension API, providing its own `streamSimple` handler. It doesn't patch pi's core or run a second HTTP server.

```text
pi agent and tools
       |
       | model + messages + tools + options
       v
pi-ollama streamSimple
       |-- select target and resolve model settings
       |-- convert pi context into Ollama messages / tools
       |-- build native /api/chat request
       |-- stream NDJSON, parse content and tool calls
       |-- detect incomplete or empty generations
       |-- emit pi streaming events and usage
       `-- best-effort status and session telemetry
       |
       v
Ollama local or self-hosted server
```

The request builder is centralized (`buildTurnRequest` in `src/provider.ts`). Warm-up shares that construction path instead of maintaining a separate, subtly different prompt format. The request transport and host-specific authentication logic are separate from the provider's event translation.

Pi controls the overall agent loop, context compaction, and tool execution. Ollama controls model scheduling, weights, and inference. pi-ollama stays between them rather than duplicating either product.

The main source directory is [`src/`](https://github.com/CaptCanadaMan/pi-ollama/tree/main/src). Modules are intentionally separated around discovery, request construction, model settings, startup, warm-up, commands, release behavior, telemetry, and stream diagnostics. See the short header in each source file for its responsibility.

## Local development

```bash
git clone https://github.com/CaptCanadaMan/pi-ollama.git
cd pi-ollama
npm install
npm run check
npm test
```

`npm run check` runs TypeScript type checking without emitting files; `npm test` runs the Vitest suite. There is no compiled distribution step: pi loads the TypeScript extension source.

Install your local checkout as a pi package:

```bash
pi install /absolute/path/to/pi-ollama
```

Or try it for one session without adding a persistent install:

```bash
pi --no-extensions -e /absolute/path/to/pi-ollama/src/index.ts
```

`--no-extensions` also skips any other installed extensions, so explicitly load any other extension you need for that session.

A good contribution includes a reproducible failure or use case, the smallest change that solves it, and a test where practical. The test suite uses stubbed network/process boundaries and checks compatibility with relevant pi behavior; no live Ollama server is required for the normal unit tests.

For changes that broaden configuration or add new runtime behaviors, open an [issue](https://github.com/CaptCanadaMan/pi-ollama/issues) first to align on scope.

## Updating and uninstalling

Pi manages the npm extension installation. To update to the latest release:

```bash
pi update npm:pi-ollama
```

A plain `pi update` updates pi itself, not its extensions.

To uninstall, use the fully qualified package specifier:

```bash
pi uninstall npm:pi-ollama
```

Removing only the installed directory isn't enough if `npm:pi-ollama` remains registered in `~/.pi/agent/settings.json`; pi may restore it on a later launch.

Optional cleanup after uninstalling:

```bash
rm -f ~/.pi/agent/cache/pi-ollama-models.json ~/.pi/agent/pi-ollama.json
```

That removes the model cache and your saved pi-ollama configuration (including model preferences and API-key approval fingerprints). Only do it if you no longer need those settings.

## Releases and compatibility

The package declares Node.js `>=22.19.0` and is developed and tested against current pi 1.x. Earlier versions of pi can expose a smaller extension API, so features that require UI status, session entries, or startup events may behave differently. When reporting regressions, include the exact pi and Ollama versions alongside the extension version.

For release details, use [GitHub Releases](https://github.com/CaptCanadaMan/pi-ollama/releases), not an outdated version claim copied into an issue or documentation page.
