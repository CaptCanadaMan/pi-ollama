# Model management, context, and telemetry

[← README](../README.md) · [Configuration](configuration.md) · [Troubleshooting](reliability.md)

Pi owns the agent session and its tool loop. Ollama owns inference and model memory. pi-ollama connects those two sets of expectations: the model selected in pi should have the right capabilities, a context window that is asked for on every request, and predictable loading behavior.

## Discovery and capabilities

On startup, the extension normally asks the default Ollama server for `/api/tags` and requests each model's details through `/api/show`. It registers supported chat models with pi, including reported context capacity, tool support, vision support, and thinking behavior.

- `/ollama-status` shows the current connection and registered models.
- `/ollama-info [model-id]` shows the details for one model.
- `/ollama-refresh` re-queries Ollama after a pull, upgrade, or capability change.
- An unreachable server can fall back to cached discovery results. Cached entries don't make an unreachable model runnable; refresh when the server comes back.
- Embedding-only and image-generation models aren't registered as chat models.
- If the `/api/show` lookup for a listed model fails or times out (each has five seconds), the model is still registered, but with tools, vision and thinking switched off and a 32,768-token window. If a model you know has tool support shows up without it, run `/ollama-refresh`.

A model's reported capabilities matter: sending a thinking value to a model that doesn't accept it can make the entire request fail. pi-ollama favors the server's capability metadata over name-based guesses when that metadata is available.

If your server has many models but pi should only see a few, use `discover` in [Configuration](configuration.md#selective-discovery).

## Context and compaction

The default requested context size is the model's reported context window **capped at 32,768 tokens**. This is a practical memory safeguard rather than a statement about what the model was trained to support. Longer contexts can need substantially more RAM or VRAM.

Use `/ollama-context` to select another size. The choice is saved and sent as `options.num_ctx` with each `/api/chat` request. The extension also registers the corresponding window with pi so its context accounting reflects the configured inference window. If Ollama reports a hard maximum smaller than your preference, the preference is capped for that model without changing the saved preference for other models.

You can also use `OLLAMA_CONTEXT_LENGTH`, but a saved value from `/ollama-context` has priority. Pi's own `modelOverrides.contextWindow` applies to provider models and can affect the final value, so keep those overrides within your Ollama model's workable context limit.

### When the conversation fills the window

By default, Ollama may truncate older messages to make an overlong prompt fit. pi-ollama sends `truncate: false` to ask Ollama to reject that overflow instead of silently forgetting earlier messages. **Ollama 0.12.5+ is needed for this behavior.** Older versions can ignore the field.

On an overflow, pi-ollama reports the error in a form pi recognizes. **Pi, not pi-ollama, decides whether to compact** the session and retry the turn. If auto-compaction is disabled, run `/compact`. If one input is larger than the entire available context, increasing the window or shortening that input may be necessary.

This also means a compaction request can fail on an extremely small context window: the extension doesn't silently trim that request just to make it succeed.

Whether a changed `num_ctx` takes effect on a model that is already loaded is up to Ollama, and it depends on which of Ollama's runners the model uses. Two things were observed on Ollama 0.40.22, one run each, so treat them as observations and not promises. A llama.cpp model (GGUF) that was loaded at one size and then asked for a larger one was loaded again at the new size, which interrupts any other session or application using it. On the MLX runner the model kept the size it reported and still read a prompt longer than that, so the reported size is not enforced there.

pi-ollama doesn't reload a model itself and doesn't change the window it registered with pi. It does two things so the difference is visible. `/ollama-status` shows the context size each loaded model is held at, and says so on that row when it differs from the size this session asks for. And when a warm-up is about to ask for a different size from the one a model is already loaded at, pi-ollama says so once, naming both sizes, before the request goes out. Nothing waits on that notice, and turns are not checked.

## Model-aware thinking

The extension uses `/api/show` to determine whether thinking is supported and, on newer Ollama versions, which values are accepted. For a model that supports switching thinking off, pi's off selection sends `think: false` explicitly. For named levels, the corresponding supported value is sent on the wire. For boolean-only models, pi's on setting is mapped to `think: true`.

Run `/ollama-think` to save a preferred **starting** level for a given model. Pi's normal thinking picker still allows changing the level for the current selection; choosing the model again reloads the saved preference. A resumed session keeps its session thinking level.

Some models don't advertise thinking values fully or expect `think` to be omitted for a particular effort level. The special `"__model_default__"` mapping is configured in **pi's** `models.json`, not in the extension's config; see [Thinking overrides](configuration.md#thinking-overrides-in-pis-modelsjson).

Per-model thinking-value discovery requires Ollama 0.34+. When the server doesn't report the accepted values, the extension falls back to the older boolean handling for thinking-capable models.

## Model loading and residency

The `/ollama-preload` menu controls three independent behaviors:

| Setting | Default | Effect |
| --- | --- | --- |
| **Preload on Select** | On | Warm selected model and process pi's prompt in the background. |
| **Idle Timeout** | Server default | How long Ollama keeps a model resident after its latest request (`keep_alive`). |
| **Unload on Swap or Exit** | Immediate | What happens when you leave a model that handled a request in this session, or exit pi. |

These settings are global by default, with optional per-model overrides in [Configuration](configuration.md#per-model-fields).

### Warm-up

The first model turn can spend time loading weights and evaluating pi's system prompt and tool definitions. Warm-up builds the beginning of an actual request through the same request-construction path used for normal turns, asks Ollama for a minimal generation, and prepares the model before you send a user message.

It runs after selecting a model and on applicable prompt/thinking changes. Warm-ups are cancelled or skipped when a model switch or a real user turn supersedes them, rather than stacking work for every briefly selected model.

If the warm-up is what loaded a model and you never sent it anything, moving on unloads it again. A model that was already in memory before the warm-up is left alone.

This improves perceived latency where model loading and prompt evaluation are expensive. It doesn't increase the model's generation speed. One local measurement reported an initial turn falling from **57 seconds to 3 seconds** after warm-up on `gemma4:12b`; that's an example from one machine, not a general performance promise.

Disable it with **Preload on Select** in `/ollama-preload`, or `OLLAMA_NATIVE_WARM=0` if no saved preference overrides the environment.

### Idle timeout versus unloading on swap

Ollama's `keep_alive` controls how long the model stays loaded **after a request**. Unload on Swap or Exit handles a different case: what to do after you stop using that model in pi.

- **Idle Timeout → server default:** don't send `keep_alive`; let Ollama's server setting decide.
- **Idle Timeout → Never sleep:** send `keep_alive: -1` so idle time alone doesn't unload it.
- **Unload on Swap or Exit → Immediate (default):** unload a model used in the session when deselected or on exit.
- **Unload on Swap or Exit → after a delay:** let Ollama manage a delayed release.
- **Unload on Swap or Exit → Never unload:** don't actively unload on deselection; the idle timeout still applies.

**Shared server warning:** unloading a model is a server-level operation, not a private operation for one pi process. Another client will need to load that model again on its next request. If the Ollama server also serves other agents or apps, consider **Never unload** and let its own idle policy manage residency. A different context size from another client can also cause a reload: on a shared server, set the same size everywhere (`/ollama-context` on the pi side).

The old `/ollama-keep-alive` and `/ollama-warm-up` commands were consolidated into `/ollama-preload`; existing saved choices are carried forward.

## Generation speed and session statistics

While streaming a generation in interactive pi, the footer can show a value such as `≈46 tok/s`. The `≈` is deliberate: Ollama doesn't report an exact generated-token count during streaming, so the extension estimates it from streamed characters and calibrates that ratio per model after completed generations.

At the end, the display switches to Ollama's actual metric, e.g. `47.3 tok/s · 612 tok`. The final rate comes from `eval_count / eval_duration`. It measures generation, not model loading or prompt evaluation.

Run `/ollama-stats` to see the last generation, weighted session average, fastest generation, generated-token total, and count by model. Each completed generation is recorded as pi session metadata that **does not go back into the model's context**. Telemetry is best-effort; it isn't allowed to fail a model turn.

Set `OLLAMA_NATIVE_THROUGHPUT=0` to turn the status, stats recording, and session telemetry off.

## Where to tune inference itself

pi-ollama doesn't try to become an Ollama model manager. Pull a model with `ollama pull`, and use Ollama's Modelfiles and server configuration for sampling defaults, GPU settings, and other backend parameters. Pi can provide `temperature` and output-token limits on a turn; the extension forwards those explicitly when present and otherwise leaves Ollama's model defaults in place.
