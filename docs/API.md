# @broberg/ai-sdk — API & Architecture

> The public guide to what the SDK is, how to bundle it into an app, and the
> abstractions it's built from. Companion to the short [README](../README.md).

---

## 1. Why this exists

Across the portfolio (cms, trail, buddy, sanneandersen, xrt81, …) every repo had
re-invented its own LLM plumbing: a different provider SDK, a hand-rolled
fallback chain, ad-hoc cost tracking (or none). An earlier attempt to wrap the
Vercel AI SDK failed because repos kept speaking the *underlying* SDK's dialect —
the wrapper leaked.

`@broberg/ai-sdk` is a **facade with its own contract**. The design principles:

1. **Provider-agnostic surface.** Your code calls `ai.vision()`, `ai.chat()` —
   never `new Anthropic()` or `fetch("api.openai.com/…")`. Swap providers by
   changing a *tier*, not your call-sites.
2. **Cost is first-class.** Every call returns a `Usage` (tokens, **cost in USD**,
   latency, transport) and can fan that out to any sink. Cost is never an
   afterthought you bolt on later.
3. **One SDK, all repos.** The same facade everywhere means one place to add a
   provider, fix pricing, or change the cost pipeline — it trickles down.
4. **Lean + typed.** Bun + TypeScript, ESM-only, Zod on every public boundary,
   plain `fetch` adapters (no heavyweight provider SDKs bundled).

Proven in production: a real xrt81 image-upload runs
`ai.vision()` → `upmetricsSink` → upmetrics `agent_runs` with metered cost.

---

## 2. Install & bundle into an app

```bash
bun add @broberg/ai-sdk     # or: npm i @broberg/ai-sdk / pnpm add
```

- **ESM-only.** Your app must be `"type": "module"` (or import dynamically).
- **Runs on Node and Bun.** `bun:sqlite` (used only by `sqliteSink` /
  `sqliteBudgetStore`) is loaded lazily, so importing the package never breaks a
  Node consumer. **Those two are Bun-only, though**, and since v0.48.0 they
  say so where you construct them rather than failing quietly later — on Node use
  `upmetricsSink`. See §5.
- **No keys in code.** Each adapter reads its key from the environment at call
  time. Set what you use:

  | Env var | Used by |
  |---|---|
  | `ANTHROPIC_API_KEY` | Anthropic (http). Subprocess uses the local `claude` CLI, no key |
  | `OPENAI_API_KEY` | OpenAI chat/vision/embedding + Whisper |
  | `GOOGLE_API_KEY` (or `GEMINI_API_KEY`) | Google Gemini |
  | `DEEPINFRA_API_KEY` | DeepInfra |
  | `OPENROUTER_API_KEY` | OpenRouter (incl. MiniMax) |
  | `REQUESTY_API_KEY` | Requesty (OpenRouter-alternative gateway, EU endpoint) |
  | `FAL_KEY` | fal.ai images |

### The one-time wiring in your app

Create the client **once** (e.g. a module singleton) and reuse it:

```ts
// lib/ai.ts
import { createAI, upmetricsSink } from "@broberg/ai-sdk";

export const ai = createAI({
  // Optional: report every call's cost somewhere.
  costSink: upmetricsSink({
    baseUrl: process.env.UPMETRICS_BASE_URL ?? "https://upmetrics.org",
    apiKey: process.env.UPMETRICS_API_KEY!, // your project's X-Upmetrics-Key
    agentName: "my-app",                    // how dashboards group runs
  }),
  // Optional: pre-flight spend guard.
  budget: { perCallUsd: 0.05, rollingUsd: 5 },
});
```

Then everywhere else: `import { ai } from "./lib/ai"` and call capabilities.

### Migrating an existing call-site

Replace a direct provider call with the matching capability. Example — xrt81's
vision call went from a hand-rolled `fetch("api.anthropic.com/v1/messages")` to:

```ts
const { text, usage } = await ai.vision({ image: bytes, mimeType: "image/jpeg", prompt });
// text → your existing JSON-parsing; usage → already reported to the sink
```

> **Built-in failover:** pass `fallback: [<tier|spec>, …]` and the SDK tries the
> primary route, then each fallback in order if a call errors — so you no longer
> need to hand-roll a try/catch chain (§4).

---

## 3. The abstractions (the layer cake)

![@broberg/ai-sdk architecture — the layer cake](./assets/sdk-layer-cake.svg)

### 3.1 Facade — `createAI()` → `AiClient`
The single entry point. `createAI(config?)` returns an `AiClient` with the
capability methods. It owns *orchestration*: resolve the tier, pick the provider,
run a pre-flight budget check, time the call, stamp call-context onto `Usage`,
and report to the sink. Adapters never see budgets or sinks — that's the
facade's job.

**Every client needs an agent name** (owner order 2026-10-15: every AI call says who
made it). `createAI({ agentName: "<your repo>" })`, or env `UPMETRICS_AGENT_NAME` —
otherwise `createAI()` throws. Not needed with an explicit `costSink` or `costSink: null`.

### 3.2 Routing — Tiers
A **Tier** is a named intent, not a model. The built-ins, **pinned to dated model ids**
(F077, v0.56+):

| Tier | Default route (pinned) | is | $/1M in/out | Use for |
|---|---|---|---|---|
| `fast` | mistral `mistral-small-2603` | Small 4 | 0.15 / 0.60 | quick, cheap text |
| `smart` | mistral `mistral-large-2512` | Large 3 | 0.50 / 1.50 | the default for `chat` |
| `powerful` | mistral `mistral-large-2512` | Large 3 | 0.50 / 1.50 | hardest reasoning |
| `cheap` | mistral `mistral-small-2603` | Small 4 | 0.15 / 0.60 | volume |
| `vision` | mistral `mistral-medium-2604` | Medium 3.5 | 1.50 / 7.50 | image understanding |
| `video` | gemini `gemini-2.5-flash-lite` (US) | | | video analysis |
| `embedding` | openai `text-embedding-3-small` (US) | | 0.02 | vectors |

**No tier floats on a `-latest` alias (F077, owner rule 2026-10-08).** Mistral moves its
`-latest` names on its own schedule (three moved on 8 October alone) and echoes the alias
back, so the move is invisible in `usage.model`. Had `mistral-large-latest` moved to
Large 4, every `smart` call would have cost ~2.7x (~40x with thinking) with nobody
deciding it. A tier's model now changes only in a release of ours, with a changelog line
and the price difference.

```ts
import { describeTier } from "@broberg/ai-sdk";          // also from "@broberg/ai-sdk/registry"
describeTier("smart");
// → { tier:"smart", provider:"mistral", model:"mistral-large-2512", pinned:true,
//     inputPer1M:0.5, outputPer1M:1.5, cacheReadPer1M:0.05 }
```

**A `-latest` id of your own** (override, fallback, `defaults`) still works, but warns
once per id and marks `usage.floating: true`. Pass `allowFloating: true` on the call when
you mean it; `createAI({ strictPinning: true })` refuses floating ids outright.

`resolveTier(tier, override?, configMap?)` merges **per-call override > client
config > built-in defaults**. So you can rename what `smart` means globally
(`createAI({ defaults: { smart: { provider:"openrouter", model:"…", transport:"http" } } })`)
or override one call (`ai.chat({ prompt, override:{ provider:"openrouter", model:"minimax/minimax-m2.7", transport:"http" } })`).
`DEFAULT_TIER_MAP` is exported if you want to read the defaults.

**Aggregator upstreams (one key → many models).** `openrouter` and `requesty`
(F028) are interchangeable OpenAI-compatible gateways — use either wherever you'd
mint a key per provider. Both return ground-truth `usage.cost`, so cost is exact.
`requestyAdapter({ eu:true })` hits Requesty's EU endpoint (`router.eu.requesty.ai`).
**EU caveat:** the EU endpoint only keeps Requesty's *gateway* in the EU — end-to-end
EU residency still needs an EU-region **model** slug (e.g. `mistral/…`, a Bedrock
`@eu-central-1` / Azure `@swedencentral` model); a global slug routes inference
outside the EU despite the EU endpoint. Neither is a default tier — opt in per app.

### 3.3 Providers — `ProviderAdapter`
A thin contract every provider implements (`chat?`, `vision?`, `image?`,
`embedding?`, `transcribe?` — all optional; an adapter implements only what it
supports). The **registry** maps a provider name → adapter. `createAI()` uses
`defaultProviders` (the real adapters, keys from env); pass `providers` to
override, or use the exported `stubProviders` for deterministic tests. Tool /
function-calling is normalized across providers via `toProviderTools` /
`fromProviderToolCall`. Built-in adapters: `anthropicAdapter` (http +
`claude -p`), `openaiAdapter`, `geminiAdapter`, `deepinfraAdapter`,
`openrouterAdapter`, `requestyAdapter`, `falAdapter`.

#### Customer keys (BYOK) — `byok: true` + `byokAdapter` (F069.1)

When a customer brings their own key, build the client like this:

```ts
import { createAI, byokAdapter, openaiAdapter } from "@broberg/ai-sdk";

const ai = createAI({
  byok: true,
  providers: { openai: byokAdapter(openaiAdapter, { apiKey: customer.openaiKey }) },
  defaults: { smart: { provider: "openai", model: "gpt-4o-mini", transport: "http" } },
});
await ai.chat({ prompt, tier: "smart" });   // the app's call does not change shape
```

**Why the two halves.** Every adapter resolves its key as `apiKey ?? process.env.<X>_API_KEY`.
Measured 2026-10-05: `openaiAdapter({ apiKey: undefined })` with `OPENAI_API_KEY` in
env sent the **fleet's** key. A customer whose key is missing from your store would
run silently on our account, and nothing would fail.

- `byokAdapter(factory, config)` throws at construction when the key is missing or
  blank (`""` and `"   "` are not keys).
- `createAI({ byok: true })` throws at setup when `providers` is absent or any provider
  was not built with `byokAdapter`, so an adapter that could read env cannot slip in.
  Nothing is sent when either throws.
- A tier the customer did not map, and any capability whose provider is not in
  `providers`, fails closed: «no provider adapter registered for "mistral"». There is no
  implicit fallback to the fleet's providers. The only fallback is one you pass in
  `fallback:` yourself — keep it empty or customer-only.

**Check a pasted key before you save it — `verifyKey(adapter)` (F114).** One call, no model
to pick: the provider's cheapest authenticated GET. Never throws.

```ts
import { verifyKey, byokAdapter, mistralAdapter } from "@broberg/ai-sdk";
const r = await verifyKey(byokAdapter(mistralAdapter, { apiKey: pasted }));
// { ok: true, provider } | { ok: false, provider, status, code, message }
```

- Built for mistral, deepinfra, openrouter, openai, anthropic and gemini. Measured live
  2026-12-15 with a good and a bogus key on each: good → `ok:true`; bogus → 401 (gemini 400
  `INVALID_ARGUMENT`) with the provider's own message.
- Calls: `GET /models` (mistral, deepinfra, openai, gemini), `GET /v1/models` (anthropic),
  `GET /key` (openrouter — its `/models` answers 200 to ANY key, measured the same day).
- **The key never comes back.** It is sent only in a header (gemini too, not `?key=`), and
  `message` is redacted: the key, any masked echo (OpenAI answers «Incorrect API key
  provided: sk-…****abcd»), and any token carrying its first or last 6 characters.
- Any other adapter answers `{ ok:false, code:"unsupported" }`; a network error or a
  10 s timeout is `status: 0`, `code: "network" | "timeout"`.

**What `byok` does NOT cover.** Non-secret settings still read env when you omit them:
Azure's region (`AZURE_SPEECH_REGION`), Vertex's project/region. Those decide where data
is processed, so pass them explicitly on a customer adapter.

**Mark the cost rows (F069.2).** `createAI({ byok: true, labels: { byok: "true", tenantId } , … })`
stamps those labels on every call's `usage` and every cost-sink row, so the spend shows as
the customer's, not ours. A call's own `labels` win on the same key.

### 3.4 Transport — http vs subprocess
The transport decides *how bytes travel*, never *what they contain*.
`httpTransport` is a provider-agnostic `fetch` wrapper; `subprocessTransport`
spawns the local `claude -p` CLI (Max plan, `costUsd 0`, flagged
`subprocess: true`). A `TierSpec`'s `transport` field selects it.

The CLI runs locked down (0.88.1): no built-in tools, no MCP, no machine settings
or skills, `--restricted` in a fresh empty directory, and an allowlisted
environment. `ANTHROPIC_API_KEY` is not passed on, so the machine must be logged
in to Claude (or set `CLAUDE_CODE_OAUTH_TOKEN`). A CLI that does not know these
flags makes the call fail.

### 3.5 Cost engine
- **`Usage`** — returned on every call: `{ provider, model, tier?, transport,
  inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens, costUsd,
  latencyMs, capability, purpose?, ts, subprocess? }`. Its fields mirror the
  upmetrics `agent_runs` schema 1:1.
- **`computeCost` + pricing** — versioned per-`(provider, model)` table
  (`getPrice`). Unknown model → 0 (the call still completes).
- **`BudgetGuard`** — pre-flight estimate; throws `BudgetExceededError`
  (`{ kind, limit, spent, requested }`) *before* the request fires. Backed by a
  pluggable `BudgetStore` (default in-memory; `sqliteBudgetStore` for persistent).
  Up to 0.88.0 `createAI({ budget: { store } })` ignored `store`; use 0.88.1+. If
  the store cannot save a completed call's cost, the call throws `BudgetStoreError`
  (a stream yields an `error` event) and is never retried or sent to a fallback.
- **`CostSink`** — `record(usage)`. A sink that fails *during* a call never
  crashes that call. A sink that can never work in this runtime is a different
  thing and says so at construction: `sqliteSink` and `getCostSummary` throw on
  Node (Bun-only — `bun:sqlite`). Up to v0.47 they returned a healthy-looking
  sink whose every write was swallowed, so cost tracking went silently dead.
  Built-ins: **`upmetricsSink`** (canonical — forwards to upmetrics
  `/api/agent`), `discordSink`, `sqliteSink` (+ `getCostSummary`), `multiSink`
  (fan-out, error-isolated), `noopSink`.
- **`upmetricsSink` retries transient failures in the background (F061).** Up to
  0.48 a failed POST was one attempt and gone — the only trace an optional
  `onError`. Now: one attempt immediately (the AI call never waits longer than it
  did), and on a network error, **408, 429** or 5xx the record is queued and
  retried with backoff (up to 5 attempts, queue capped at 30 — the oldest is
  dropped on overflow). Other 4xx are refused permanently and not retried.
  Every payload carries `tags.idempotencyKey`, identical across retries of one
  record, so a retry the server already stored collapses into one row.
  - **Retry is only safe if your receiver dedupes on `tags.idempotencyKey`.**
    upmetrics does (since 2026-09-08). If you point `baseUrl` elsewhere and it
    does not, a retry becomes a double count — pass `retry: false`.
  - **`onError` now fires when a record is actually LOST or REFUSED** — not on a
    transient failure that later succeeds. A warn-on-every-blip hook gets
    quieter; that is the point.
  - **`stats()`** → `{ sent, retried, dropped, rejected, queued }`. In-process: it
    resets on deploy, so a zero is a claim about uptime, not history.
  - **Short-lived process (script, serverless)? `await sink.flush()` before
    exit.** The retry timer is `unref`'d so it never holds your process open —
    which also means it will not finish on its own before you exit.

### 3.6 Schema boundary
Zod schemas are the single source of truth for the public input shapes — the
TypeScript types are `z.infer`-derived, and every client method `.parse()`s its
input, throwing `ZodError` on a bad shape before any provider work happens.

---

## 4. Capabilities reference

| Method | Input (key fields) | Returns | Default tier |
|---|---|---|---|
| `ai.chat` | `{ prompt? \| messages?, system?, tools?, maxTokens?, temperature?, reasoningEffort?, responseFormat? }` | `{ text, toolCalls?, usage }` | `smart` |
| `ai.chatStream` | same input as `ai.chat` | `AsyncIterable<ChatStreamEvent>` | `smart` |
| `ai.vision` | `{ image: string\|Uint8Array, prompt, mimeType?, system? }` | `{ text, usage }` | `vision` |
| `ai.video` | `{ video: string\|Uint8Array, prompt, mimeType?, system? }` | `{ text, usage }` | `video` (gemini-2.5-flash-lite) |
| `ai.translate` | `{ text, to, from? }` | `{ text, usage }` | `fast` (chat prompt-contract, free-form `to`/`from` e.g. "Danish"); or **DeepL EU** dedicated MT via `override:{provider:"deepl"}` (F032) — `to`/`from` must be DeepL codes ("DA", not "Danish") |
| `ai.image` | `{ prompt, width?, height?, loras?, lora?, finetune?, finetuneStrength?, referenceImages?, seed?, outputFormat?, safetyTolerance?, retryOnBlack? }` | `{ url, usage }` | fal.ai (flux/schnell; flux-lora when loras given); **BFL EU** when `referenceImages` (flux-2-max) or `finetune` given |
| `ai.animate` | `{ image?: string\|Uint8Array, prompt?, durationSec?, resolution? }` | `{ url, bytes?, mimeType?, usage }` | **Default since v0.75 (F092): BFL FLUX 3 Video, EU** — image→video AND text→video (no `image`), with sound, $0.15/s at hd (live 2026-11-18: 5 s clip $0.75, `usage.region:"eu"`). fal (Kling, US) via override; **Vertex EU** Veo via `override:{provider:"vertex"}` (F031, needs Veo access on the GCP project — **measured 2026-12-01 (F068.1): Veo is NOT published in any EU Vertex region** — asked Google's model catalogue directly (`GET <region>-aiplatform.googleapis.com/v1/publishers/google/models/<id>`) in europe-west1/2/3/4/6/8/9, europe-north1, europe-southwest1 and us-central1: `veo-3.1-generate-001`, `veo-3.1-fast-generate-001` and `veo-3.1-lite-generate-001` answer 200 ONLY in us-central1; `veo-3.0-generate-001`, `veo-3.0-fast-generate-001` and `veo-2.0-generate-001` answer 404 everywhere. A call from our project in europe-west1/4 also 404s («Publisher model … was not found or your project does not have access to it») — so this is regional availability, not an API we could enable; the project's own enablement was not the cause. Veo is reachable only from us-central1 (US, not EU); use the BFL default for EU video). The old default, Gemini-API Veo, was **shut down by Google 2026-10-22** |
| `ai.transcribeStream` | `{ audio: AsyncIterable<Uint8Array> (PCM s16le), sampleRate?, language?, delayMs?, phrases?, timeoutMs?, signal?, override? }` | `AsyncIterable<{type:"delta",text} \| {type:"done",text,usage,language?} \| {type:"error",message,code?}>` | **Mistral Voxtral Realtime 3, EU** (`voxtral-mini-transcribe-realtime-3-0`, WebSocket, $0.008/min) — F086.1 |
| `ai.trainStyle` | `{ images: string\|string[], isStyle?, triggerWord?, steps? }` | `{ loraUrl, configUrl, usage }` | fal flux-lora-fast-training (~$2) |
| `ai.embedding` | `{ text: string \| string[] }` | `{ vectors, usage, model, dimensions }` | `embedding` |
| `ai.transcribe` | `{ audio: string\|Uint8Array, language?, durationSec? }` | `{ text, usage }` | openai whisper-1; EU: Voxtral (mistral, auto-detect) or **Azure da-DK** via `override:{provider:"azure"}` (F029) |
| `ai.ocr` | `{ document: string\|Uint8Array, mimeType? }` | `{ pages: {index,markdown}[], usage }` | mistral-ocr (per-page) |
| `ai.moderate` | `{ input: string \| string[] }` | `{ results: {flagged,categories,categoryScores}[], usage }` | mistral-moderation (per-token) |
| `ai.batch.submit/status/results` | `{ requests: {customId, prompt}[] }` / `jobId` | `{ jobId, status }` / `BatchResultItem[] ({customId, text, usage?})` | Mistral batch (async, **50 %** of the live rate) |
| `ai.podcast` | `{ script: {speaker,text}[], voices: {speaker→voiceId} }` | `{ audio, mimeType, usage }` | elevenlabs eleven_v3 (per-char) |
| `ai.tts` | `{ text, voice, lang?, format? }` | `{ audio, mimeType, usage }` | elevenlabs eleven_multilingual_v2 (per-char); or Azure neural EU via `override:{provider:"azure"}` (F026); or **Google Chirp 3 HD EU** via `override:{provider:"google",model:"chirp3-hd"}` (F106) |

**`ai.transcribeStream` — live speech-to-text (F086.1, v0.79.0).** Feed PCM (signed 16-bit little-endian, mono, default 16 kHz) as it is recorded, read text as it is spoken:

```ts
for await (const ev of ai.transcribeStream({ audio: micChunks, language: "da" })) {
  if (ev.type === "delta") ui.append(ev.text);          // append-only, never corrected
  if (ev.type === "done")  save(ev.text, ev.usage);     // whole text + billed usage (region "eu")
  if (ev.type === "error") show(ev.message);            // ends the stream — never a silent hang
}
```

- **Measured 2026-11-30** against `voxtral-mini-transcribe-realtime-3-0` (Mistral's docs page for the wire format is marked deprecated, so the format was measured, not read): `session.created` → `transcription.text.delta`* → `transcription.done {text, usage.prompt_audio_seconds}`; auth is a Bearer header on the upgrade request.
- **English: works.** 5.5 s clip, 20 deltas, final text matched what was said. **Danish: works on the clip tested, with `language:"da"` and with auto-detect** — but that clip was synthetic macOS speech (voice Sara), not a human recording; do not read it as a word-error rate. Say so before promising Danish quality to a customer.
- **Cost:** `usage.costUsd` = Mistral's reported `prompt_audio_seconds` ÷ 60 × $0.008 (`costBasis:"computed"`); if Mistral reports none, the seconds actually sent (`"estimated"`). Measured: a 5.54 s clip was billed as 5 s (cost $0.000667).
- `usage.region` is `"eu"` (api.mistral.ai). No fallback route: the audio iterator is consumed as it is sent and cannot be replayed on another provider.
- Failure always ends as an `error` event: server error, closed/reset connection, audio source that throws, no server message within `timeoutMs` (default 30 s) at connect or after the audio ended, caller `signal` abort.
- Needs a runtime with a global `WebSocket` that accepts request headers (Bun — measured; Node 25 has one, **not measured here**). Browser-direct connections would need short-lived tokens and are not built.

**`ai.image` on OpenAI gpt-image-1 (F033.3, v0.78.14)** — `ai.image({ prompt, width?, height?, outputFormat?, override:{ provider:"openai", model:"gpt-image-1" } })` → `{ url, usage }` (`url` is a `data:` URL; the model returns base64 only). Strong at prompt-following and in-image text. Cost: OpenAI's reported tokens priced per modality (text in $5 / image in $10 / image out $40 per 1M → `costBasis:"computed"`); without a usage block the $0.042 medium-1024 estimate (`"estimated"`). Rates are from OpenAI's price list, **not live-measured**. **GDPR: US-hosted — brand visuals only, never personal data, faces or likeness** (BFL EU for those). Needs `OPENAI_API_KEY`.

> **Override with only a provider (F083.4, v0.70.1).** On `ai.tts` / `ai.transcribe`, `override:{provider}` without a model no longer inherits the default route's model: Azure is booked as `neural` (tts) / `fast-transcription` (stt), Mistral TTS as `voxtral-mini-tts-3-0`. Mistral **transcribe** refuses without a model — pick the Voxtral model yourself (e.g. `voxtral-small-transcribe-3-0` for Danish). Up to 0.70.0 Azure calls were booked as `eleven_multilingual_v2` / `whisper-1`, and a Mistral transcribe without model POSTed `whisper-1`.

All accept `CallOptions`: `{ tier?, override?, fallback?, purpose?, labels? }`.

**Attribution labels** — `labels?: Record<string,string>` rides each call into the
cost sink for per-tenant/per-customer cost breakdown (one upmetrics project, many
tenants). The `upmetricsSink` merges them into the agent-run `tags` (SDK-owned keys
`capability`/`transport`/`sdk` always win), so a multi-tenant engine attributes spend
without one account per tenant:

```ts
await ai.chat({ prompt, labels: { tenantId: "sanne", kbId: "kb_42" } });
// → agent_runs.tags = { capability, transport, sdk, tenantId, kbId }
```

**Failover** — `fallback` is an ordered list of routes (a `Tier` or a full
`{provider, model, transport}`) tried if the primary call errors:

```ts
await ai.vision({
  image, prompt,
  override: { provider: "anthropic", model: "claude-sonnet-4-6", transport: "http" },
  fallback: [{ provider: "openrouter", model: "anthropic/claude-sonnet-4-6", transport: "http" }],
});
```

### Video Vision — `ai.video` (F019)

Analyze a video natively (e.g. "what's in the first 30 seconds?"). Same shape as
`ai.vision` but with a `video` payload (URL, data-URL, or raw bytes). Default tier
`video` → `gemini-2.5-flash-lite`.

```ts
const { text, usage } = await ai.video({
  video: bytes,                 // Uint8Array | URL | data-URL
  mimeType: "video/mp4",
  prompt: "Describe what happens in this video.",
  // gemma-4 is a cheap, reliable option via OpenRouter:
  override: { provider: "openrouter", model: "google/gemma-4-26b-a4b-it", transport: "http" },
});
```

Live-verified on a real ~15s clip: `gemini-2.5-flash-lite` (~$0.0005), `gemma-4`
(~$0.0003), `nvidia/nemotron-nano-12b-v2-vl:free` ($0). Gemini sends the clip inline
as base64 — **clips over ~20MB need the Gemini Files API** (not yet handled); compress
or route via an OpenRouter video model. `ai.video` reuses the provider `vision` path,
so any video-capable provider works via `override`.

A **budget breach is not a fallback trigger** — it throws immediately (you asked
not to spend, so the SDK won't quietly retry on a pricier route).

### Style LoRA training — `ai.trainStyle` + `ai.image` loras (F021)

Train a reusable **brand/style LoRA** from a set of images, then generate new images
that hit that style every time (instead of prompt-steered output that varies run-to-run).
Backed by fal `fal-ai/flux-lora-fast-training` (train) + `fal-ai/flux-lora` (inference).

```ts
// 1) Train once. Pass image URLs (SDK zips them in-memory) OR a hosted archive URL.
const { loraUrl, usage } = await ai.trainStyle({
  images: ["https://.../a.png", "https://.../b.png", /* ... */],  // or "https://.../styleset.zip"
  isStyle: true,            // default — style LoRA (no captioning/masks)
  triggerWord: "SANNESTYLE",
  steps: 1000,
});
// usage.costUsd ≈ $2 (flat). Takes a few minutes (fal queue). Keep loraUrl.

// 2) Generate in that style — forever.
const { url } = await ai.image({ prompt: "a treatment illustration of a back massage", lora: loraUrl });
//   shorthand `lora` == `loras: [{ path: loraUrl, scale: 1 }]`; use `loras` for multiple / custom scale.
```

- **Reusable** — any repo with a set of brand images gets a consistent house style.
- **Zip gotcha handled** — fal needs the training images as an archive on a fetchable URL;
  `images: string[]` is fetched + zipped in-memory (node:zlib, no deps) and sent as a `data:` URI.
  For very large sets, pre-host a zip and pass its URL as `images` (passthrough).
- **Key** — fal reads `FAL_KEY` (or `FAL_API_KEY`).
- **Black-image guard** — `ai.image({ …, retryOnBlack: true })` re-rolls once with a fresh
  seed if fal's NSFW safety-checker false-positives and blanks the image
  (`has_nsfw_concepts`). The re-roll is a second billed generation.

### Person / portrait generation — EU-resident via BFL (F023 / F023.5)

GDPR-safe, **EU-resident** photorealistic portraits of a person, via **Black Forest
Labs** pinned to `api.eu.bfl.ai`. A face is biometric personal data, so the adapter
**hard-pins the EU endpoint** (never the global `api.bfl.ai`, which can failover to
the US) and polls the EU `get_result` directly. Two modes:

**A) `referenceImages` — FLUX 2 multi-reference, NO training step (F023.5, recommended).**
Pass 1–8 reference photos straight into the generate call; get a likeness back. Zero
setup, one API call, fully automated.

```ts
import { readFileSync } from "node:fs";
const { url, usage } = await ai.image({
  prompt: "relaxed founder portrait, natural office light, casual sweater, photorealistic",
  referenceImages: [readFileSync("a.jpg"), readFileSync("b.jpg") /* …up to 8, bytes or URLs */],
  // default model flux-2-max ($0.25/img); easy cheap switch:
  override: { model: "flux-2-pro" },   // ~half price ($0.12/img), near-identical likeness
  seed: 7, outputFormat: "jpeg", safetyTolerance: 2,   // all optional
});
// usage.costUsd is the REAL billed cost (BFL returns it: credits × $0.01), not an estimate.
```

- **Pass bytes, not URLs, for EU-purity** — a `Uint8Array` is base64-inlined into the EU
  call; a URL forces BFL to *fetch* it (may be blocked or cross-region). Both work; bytes are cleaner.
- **Up to 8 references** (`input_image` … `input_image_8`). More varied angles/lighting = more robust likeness.
- **Framing matters** — a relaxed, slightly-distant portrait flatters far more than a tight headshot crop.

**B) `finetune` — a subject trained once in the BFL dashboard (F023).**
Stronger/cheaper for high volume of one person, but needs the manual one-time train.

**Credits + cost (F023.6).** `bflCredits()` checks the remaining BFL account balance for budget-gating; cost per call is read live from BFL's response.

```ts
import { bflCredits } from "@broberg/ai-sdk";
const { credits, usd } = await bflCredits();   // EU-pinned GET /v1/credits; 1 credit = $0.01
if (usd < 1) throw new Error("top up BFL credits");
```

- **No pre-flight price endpoint** — the authoritative cost is the `cost` BFL returns on submit (already in `usage.costUsd`), but submitting bills. Published base rates (per-MP): FLUX.2 **max from $0.07**, **pro from $0.03**, flex $0.05, klein ~$0.014.
- **Reference images dominate cost** — 6 refs at ~1MP add ~$0.18 on max (more than the output). For exact pre-calc use BFL's own calculator; for budgeting, gate on `bflCredits()` + read `usage.costUsd`.

> **Governance — consent only.** Generate a person's likeness ONLY with their explicit
> consent (a customer who *wants* their own portrait). Never a deepfake of anyone
> without sign-off. "Do good, do no evil."

**Delt flow** (BFL retired finetune-create from its public API — verified): train the
subject **once, manually**, in `dashboard.bfl.ai` (1–20 photos, `mode = character`,
pick the EU region), copy the `finetune_id`; the SDK then generates EU-resident:

```ts
const { url, usage } = await ai.image({
  prompt: "<trigger_word> as a professional studio headshot",
  finetune: "<finetune_id>",   // ← routes to the BFL EU adapter automatically
  finetuneStrength: 1.2,        // ~0–2; higher = stronger likeness
});
// usage.costUsd ≈ $0.06/image (flux-pro-1.1-ultra-finetuned estimate; override via adapter config).
```

- **Key** — `BFL_API_KEY` (gitignored `.env`). Ship-dark: inert until set.
- **Sizing** — `width`/`height` derive a gcd-reduced `aspect_ratio` (ultra takes a ratio, not px).
- **Training is NOT API-automated** — the public BFL API has no finetune-create endpoint;
  it's the one-time dashboard step above. `ai.trainStyle` (fal) is unrelated — that's *style*, US.

### Image-to-video — `ai.animate` (F024)

Turn a still (e.g. an F023 portrait) — or a prompt alone — into a short video.
**Default route since v0.75.0 (F092, owner 2026-11-18): Black Forest Labs FLUX 3 Video,
hard-pinned to `api.eu.bfl.ai`** — the video stays in the EU, `BFL_API_KEY`, $0.15/s at
hd. BFL serves only "latest", so the default floats: one warning per process unless you
pass `allowFloating: true`; `strictPinning` refuses it.

> **Up to v0.74 the default was Veo 3.1 via the Gemini API — Google shut it down on
> 2026-10-22, so every `ai.animate` without an override failed from that date
> (measured 2026-11-17: 404).** Take v0.75+. Veo is still reachable on Vertex.

> The example below is the **Veo-on-Vertex override** (`override:{ provider:"vertex" }`) — its `durationSec` and cost
> are Veo's. The **default BFL route needs no override**, takes `durationSec` **5–20** (anything else throws before the
> upload, `src/providers/bfl.ts`), and costs $0.15/s at hd.

```ts
import { readFileSync } from "node:fs";
const { url, bytes, mimeType, usage } = await ai.animate({
  image: readFileSync("portrait.jpg"),        // URL or bytes
  prompt: "the subject pours coffee and smiles warmly, gentle natural movement, cinematic",
  durationSec: 8,                              // Veo (override): 4 | 6 | 8 — BFL default: 5–20
  resolution: "1080p",                         // 720p | 1080p (same price) | 4k
});
// On the Veo route: it returns an auth-gated file URI → the SDK downloads the bytes for you (in `bytes`);
// `url` is the Google file URI. usage.costUsd = real per-second rate ($0.40/s standard).
```

- **Cost** — Veo 3.1 Standard **$0.40/s** (720p/1080p), Fast **$0.10/s**, Lite **$0.05/s** (official). 8s standard ≈ $3.20. Switch tier via `override:{ model:"veo-3.1-fast-generate-preview" }`.
- **fal aggregator** for other models (Kling, Seedance) or fal-hosted Veo: `override:{ provider:"fal", model:"fal-ai/veo3.1/image-to-video" }`. fal returns a public URL (no `bytes`).
- **Governance (F024)** — the default route (BFL FLUX 3 Video) is EU-hosted (`api.eu.bfl.ai`). The US/CN routes (fal, Veo via Gemini) are consent-gated: generate a person's likeness only with their sign-off; other figures in the clip are fictional.
- **Audio default** — every prompt sent to an **audio-capable route** (Veo, fal-hosted Veo, FLUX 3 Video) is appended with a directive: **no generated speech** (it's the weak link, esp. non-English), but **ambient sounds matched to the scene** (Veo 3.1 generates audio by default; this steers it to environment sound, not dialogue). Just describe the scene; the SDK adds the audio guidance. **Silent routes (Kling, Seedance, Wan) get no directive** (`routeHasAudio`, `src/client.ts`).
- **Verified live** — bytesBase64Encoded image field + numeric `durationSeconds` (Google's own docs were wrong on both; the live smoke caught them).

### EU video, from text or an image — FLUX 3 Video on BFL (F079, v0.64+)

**Measured 2026-10-20:** the one route in this SDK that makes video **in the EU**, and
the only one that makes it **from text alone**. Black Forest Labs' EU endpoint
(`api.eu.bfl.ai`, the same `BFL_API_KEY` as the EU image route). Opt-in via override —
the `animate` default is unchanged.

```ts
// text → video (no image)
const t = await ai.animate({
  prompt: "a physiotherapist rolls out an exercise mat in morning light, slow dolly shot",
  durationSec: 5,          // 5–20 s
  resolution: "hd",        // hd | fhd | qhd | uhd  (also 720p / 1080p / 1440p / 2160p / 4k)
  allowFloating: true,     // BFL serves only "latest" — see below
  override: { provider: "bfl", model: "flux-3-video" },
});
// image → video (the image becomes the first frame)
const i = await ai.animate({ image: readFileSync("still.jpg"), prompt: "she nods and smiles",
  override: { provider: "bfl", model: "flux-3-video" } });
// t.bytes = the mp4 (downloaded for you), t.usage.region === "eu"
```

- **Prompting** — BFL's guide (docs.bfl.ai/guides/prompting_video_overview) names five
  parts: subject + action, camera direction (static, slow push-in, handheld follow…),
  scene + atmosphere, motion quality (pace/feel), and what must stay stable. For
  image→video the image is the first frame, so describe the MOTION, not the picture.
  Text→video (docs.bfl.ai/guides/prompting_video_text_to_video): one sentence as
  `[camera] shot of [subject] [action] in [environment]. [details]`, style and light
  last; two or three beats per 5 s; timed phases (`0.0–1.5s — …`) when timing matters;
  concrete nouns and verbs over adjectives; don't over-stuff.
- **Sound in the prompt** — BFL's audio guide: name the sound sources you WANT
  (footsteps, rain, traffic) rather than asking for silence; their own exclusions read
  "no other speech, no voiceover, no music, no on-screen text". The SDK's no-speech
  directive is in that form.
- **Cost** — BFL reports the settled price and the SDK books it (`costBasis: "reported"`).
  Measured: a 5 s `hd` clip = 75 credits = **$0.75** ($0.15/s), both text→video and
  image→video. Higher resolutions cost more and are **not measured yet**.
- **Time** — 50–95 s for a 5 s `hd` clip (measured, three clips).
- **Sound** — clips come WITH an audio track by default. The SDK's animate rule (ambient
  sound, no speech) is added to the prompt as on every audio-capable route.
- **No sound at all** — `audio: false` (v0.64.1+, F079.6) sends `generate_audio:false` and
  drops the sound directive: the mp4 has NO audio stream (ffprobe-measured 2026-10-20).
  Only this route can switch sound off; gemini/vertex/fal-Veo refuse `audio:false` rather
  than ship a clip with sound, and known-silent routes (Kling) accept it.
- **Floating** — BFL publishes only a moving `latest` version (no dated tag yet), so the
  call gets `usage.floating = true` and one warning; `allowFloating: true` silences it and
  `strictPinning` refuses it. This will change when BFL publishes dated versions.
- **Residency** — every API call goes to `api.eu.bfl.ai`; the result is fetched only from
  an `eu<n>.bfl.ai` host and refused otherwise. Do not add a non-EU fallback on a PII path.
- **Without an image on another route** — gemini (the default), fal and vertex refuse up
  front and name this route.

### Podcast & speech — `ai.podcast` / `ai.tts` (F020)

`ai.podcast` turns a finished multi-speaker manuscript into **one** cohesive
multi-voice MP3 in a single ElevenLabs Text-to-Dialogue call (`eleven_v3`) —
auto speaker-transitions, emotion, inline audio tags (`[laughs]`, `[whispers]`).
Your app owns the script; the SDK does the transcript→audio half. Danish-capable.

```ts
const { audio, mimeType, usage } = await ai.podcast({
  script: [
    { speaker: "host",  text: "Velkommen til podcasten! [laughs]" },
    { speaker: "guest", text: "Tak — dejligt at være her." },
  ],
  voices: { host: "noam", guest: "camilla" },   // friendly names OR raw voiceIds
});
// audio: Uint8Array (audio/mpeg), usage.costUsd per-character non-zero
```

`ai.tts` is the single-voice cousin (ElevenLabs `eleven_multilingual_v2`) — better
Danish than Voxtral:

```ts
const { audio } = await ai.tts({ text: "Hej, det her er en test.", voice: "soren" });
```

**Named Danish voices** (`ELEVENLABS_DANISH_VOICES`, also exported) resolve friendly
names → voiceIds, so apps never hardcode raw IDs: `soren`, `jesper`, `mads`, `noam`,
`camilla`. Pass a name anywhere a `voice` / `voices` value is expected, or a raw
ElevenLabs voiceId to use any other voice. **Library (named) voices require a paid
ElevenLabs plan** — the free tier 402s on them; the 25 default voices speak Danish too.

**EU-resident neural Danish — Azure (F026).** For GDPR-clean, natural Danish
narration (e.g. plan read-aloud) route `ai.tts` to the Azure Speech adapter — a
direct SSML call region-pinned to an EU region (~10× cheaper than ElevenLabs).
Azure is NOT reachable via OpenRouter; it needs an `AZURE_SPEECH_KEY` +
`AZURE_SPEECH_REGION` (ship-dark until set).

```ts
const { audio } = await ai.tts({
  text: "Hej, det her er planen.",
  voice: "christel",                       // or "jeppe", or a raw da-DK-*Neural voice
  lang: "da-DK",                           // optional; derived from the voice otherwise
  override: { provider: "azure", model: "neural" },
});
```

**Voice roster + picker.** `listAzureDanishVoices()` returns the curated da-DK roster
for a UI picker — 3 female + 3 male: `christel`/`jeppe` are **native** da-DK (most
natural); `seraphina`/`ava` (F) and `florian`/`andrew` (M) are multilingual voices
that also speak Danish (Azure has only 2 native da-DK voices). Each entry is
`{ name, voiceId, gender, display, native, defaultRate? }`. Pass a friendly `name`
as `voice`, or a raw Azure voice name.

**Speaking rate.** `ai.tts({ …, rate })` controls pace via SSML prosody — `1` = normal,
`0.9` = 10% slower, `1.1` = faster. Each voice can carry its own `defaultRate` (e.g.
**Christel defaults to `0.85`** since she reads a touch fast; Jeppe is normal) — applied
when a call passes no explicit `rate`; an explicit `rate` always wins. Cost is
per-character and tracked like every other call.

**Streaming speech-to-text on Azure da-DK — `ai.transcribeStream({ override:{ provider:"azure" } })` (F105.1, v0.82.0).**
Continuous recognition over Azure's Speech WebSocket (EU), same iterator as the Voxtral route plus one event:

```ts
for await (const ev of ai.transcribeStream({ audio: pcmChunks, language: "da", override: { provider: "azure" } })) {
  if (ev.type === "partial") ui.showLive(ev.text);        // the speaker is mid-phrase: REPLACES the previous partial
  if (ev.type === "delta")   ui.commit(ev.text);          // a finished phrase: APPEND (space-joined), with punctuation
  if (ev.type === "done")    save(ev.text, ev.usage);     // whole text; usage.region "eu", booked per audio second
  if (ev.type === "error")   handle(ev.message);          // ends the stream — never a silent hang
}
```

- Input: PCM s16le mono **16 kHz only** (other rates are refused, not guessed). `language` `"da"` → `da-DK`; pass a
  BCP-47 locale (`"en-US"`) for others. `phrases` and `delayMs` **throw** (Azure's phrase list measured no effect on
  da-DK; `delayMs` is a Voxtral setting). The default `transcribeStream` route is still Voxtral.
- **Measured 2026-11-30 on the owner's real voice** (7 short pieces, 2.4–5.9 s, iPhone/AirPods audio, run under Node 24
  on M1, real-time pacing, read in place): all seven came back as **Danish**; **5 of 7 identical** to Azure *batch* after
  case/punctuation, the other two differ by a word («skulle»/«vil», «Kristian»/«Christian»). First `partial` 1.3–2.4 s after the
  first chunk, finals arrive when the phrase ends (at the end of these single-phrase clips). With Voxtral on the same audio
  the phrase list (`phrases`) made it answer in English; Azure had no such failure. Same code also run under Bun.
- Cost: Azure's "S1 Speech To Text" **$1.00 per audio hour** (Azure Retail Prices API, Sweden Central, read 2026-11-30)
  = $0.0167/min, booked at `done` (`costBasis:"computed"` from the seconds sent).
- Silence only → `done` with an empty text (Azure answers `InitialSilenceTimeout`); pauses give several `delta`s.
  A refused upgrade (wrong key, region or locale) is an `error` event (the socket API hides the HTTP status).
- Wire format (measured, because Microsoft's own docs are hard to read): binary client frames with a 2-byte header length,
  WAV header on the first frame, an empty frame to end; **server frames are text with `Path:` headers WITHOUT a space after
  the colon** followed by JSON — see the comment in `src/providers/azure.ts`.

**Embla 1.1, local — `ai.chat` via `override:{ provider:"embla", model:"Embla1-1-4bit" }` (F110.1, v0.87.0).** Sevren's
Danish model (Copenhagen, MIT) running on YOUR machine under embla-metal: OpenAI-compatible `/v1` on `127.0.0.1:8080`
(override with env `EMBLA_URL`), no key, no Authorization header, `usage.costUsd` 0 (`costBasis:"computed"`). Override
only — never a tier default, never a fallback; an unreachable server is an error naming the address.

```ts
const r = await ai.chat({ prompt, maxTokens: 1024, override: { provider: "embla", model: "Embla1-1-4bit" } });
r.text;       // the answer
r.reasoning;  // its thinking (English), returned SEPARATELY — never mixed into text
```

- **It thinks before it answers**, 3–4× the answer's tokens, and the thinking counts in `maxTokens`. Too low a budget
  used to give an empty answer; now it THROWS «spent its whole output budget thinking» instead of an empty success.
  `reasoningEffort` is not supported here (refused).
- **Measured 2026-12-07 through `ai.chat` (cb-2 → ssh tunnel → embla-metal on the M1):** «Hvad hedder Danmarks
  hovedstad?» → «Danmarks hovedstad er København.» in 4.3 s, 136 output tokens incl. 498 characters of thinking;
  `maxTokens: 60` → the thinking error after 1.0 s. The server reports `context_length` 32 768 (buzzalert measured
  ~40–60 tok/s and a weak external reasoning score, 31/100).
- **Residency (v0.87.1):** on a loopback host (`127.0.0.1`/`localhost`, the default) `usage.region` is `"eu"` — the call
  never leaves the machine the SDK runs on, and every fleet machine is EU-bound (owner 2026-12-07: «maskinen står her hos
  mig … EU/DK»; D-2287db). A remote `EMBLA_URL` is NOT given that claim (host-derived, normally `"unknown"`). 0.87.0
  reported `"unknown"` for loopback too. embla-metal has NO auth: keep it on 127.0.0.1 (its README warns against
  exposing it).

**Live speech-to-speech — `ai.live` (F107.1, v0.84.0).** One bidirectional session to a native-audio model: PCM in,
PCM out, transcripts of both sides, tool calls, interruption. **Gemini Live 2.5 on Vertex EU by default**
(`gemini-live-2.5-flash-native-audio`, europe-west4; also europe-west1/north1). `region:"us"` is an **explicit, per-call
opt-in** to the US-only `gemini-3.8-live` (us-central1) for comparison — never a default, never a fallback, and
`usage.region` then says `"us"`. Not for personal data (D-dfbb93) unless the owner made that call.

```ts
const s = await ai.live({
  system: "Du er Airina …", voice: "Kore", hints: ["Airina", "cardmem", "Decision Board"],
  tools: [{ name: "get_weather", description: "…", parameters: { type: "OBJECT", properties: { city: { type: "STRING" } } } }],
  turnDetection: "manual",          // or "auto" (Google's own detection) — see the measurement below
  outputSampleRate: 16000,          // or 24000 (native); 16000 is resampled in the SDK
  // region: "us",                  // explicit opt-in to gemini-3.8-live in us-central1
  purpose: "talk-live",
});
s.startTurn(); s.sendAudio(pcm16k); s.endTurn();      // PCM s16le mono 16 kHz in
for await (const ev of s.events) {
  // audio {chunk, sampleRate} | inputTranscript | outputTranscript | toolCall {id,name,args} | interrupted | turnComplete | error | done {usage}
  if (ev.type === "toolCall") s.sendToolResult(ev.id, await run(ev.name, ev.args), ev.name);
}
s.close();                                              // → done with usage (tokens + cost, region)
```

- `language` defaults to `"da-DK"`. **Measured: without it the EU model heard Danish as English and did not answer.**
  From v0.85.1 it also pins the **input transcription** (`inputAudioTranscription.languageCodes`). Before that only the
  output voice had it, and Vertex guessed per utterance — the owner's short Danish turns came back as Korean/Hindi/English.
  **Measured 2026-12-04 on five short synthetic words:** «Mange tak» and «Ja tak» transcribed correctly with it (wrong
  without: «montag», «Ya check»); «Godt» was still wrong («to, to»), and a bare «Ja» / «Nej» came back EMPTY both ways —
  very short turns remain unreliable to transcribe.
- `hints` go into the system text — the Live API has no phrase-boost. Measured anyway: «Airina» was heard as «Irene»,
  «Irine», «Ir 1», «Alina» across runs, on both models.
- **Turn detection:** with `"auto"` a pause after «Hej Airina.» ended the user's turn early in our runs; `"manual"`
  (`startTurn`/`endTurn`, Google's detection off) carried the whole question every time. A `startTurn` while the model
  speaks is a barge-in.
- Credentials (first hit): adapter `credentials` → `GOOGLE_LIVE_CREDENTIALS` → `GOOGLE_TTS_CREDENTIALS` →
  `GOOGLE_VERTEX_CREDENTIALS`. One service account for speech (TTS + Live) can therefore sit in `GOOGLE_TTS_CREDENTIALS`.
- Cost: Vertex bills every token in the session's context window per turn (it grows turn by turn); `usage.costUsd` is
  the sum of the per-turn usage. Rates per 1M tokens (Google's pricing page, read 2026-12-03): 2.5 Live audio in $3,
  audio out $12, text in $0.50, text out $2; 3.8 Live audio in $3, audio out $12, text in $0.75, text out $4.50.
- **Measured 2026-12-03 through `ai.live`, manual turns, 16 kHz out, synthetic Danish questions:**

  | | EU 2.5 (europe-west4) | US 3.8 (us-central1) |
  |---|---|---|
  | tool call after end of speech | 365 ms | 640 ms |
  | first audio after end of speech | 1008–1027 ms | 933–1409 ms |
  | barge-in → `interrupted` | 65 ms | 152 ms |
  | spoke the tool result | yes, Danish | yes, Danish |
  | «Stop, stop. Vent lige.» heard as | «Stop Stop. Bentley» | «Stop, stop. Vent lige.» |
  | 2 short turns + barge-in, cost | $0.0078 | $0.0063 |

  One run per model per row — a direction, not a benchmark. An earlier raw-protocol run (auto turns, 24 kHz) had first
  audio after 625 ms on EU 2.5. One `interrupted` also arrives when a new user turn starts with nothing playing.
- Failures (server error, server close, `idleTimeoutMs` without a message — default 60 s) end the iterator with `error`.
- **Late text and non-blocking tools (F107.3, v0.85.0).** `s.sendText(text)` injects a complete user text turn into a
  running session — measured 2026-12-03: a «late fleet answer» sent 3 s after a turn ended was spoken by both models
  (EU 2.5 / US 3.8). `tools:[{ …, nonBlocking:true }]` declares Gemini's `behavior:"NON_BLOCKING"`, and
  `s.sendToolResult(id, result, name, { scheduling: "when_idle" | "interrupt" | "silent" })` sets the response scheduling.
  **Measured with a tool result delayed 8 s:** both models ACCEPTED the declaration and the scheduling and spoke the result
  when it came — but neither kept talking WHILE the tool ran: EU 2.5 was silent for the whole 8 s; US 3.8 said one holding
  sentence («Jeg undersøger status på projektet Talk nu.») before the tool call, then silence. So non-blocking does NOT
  fill the silence by itself; fill it in the app (a short spoken «det undersøger jeg») or keep tools fast. EU 2.5 also heard
  the project name «Talk» as «Thor» (twice).


**Google Cloud Text-to-Speech — `ai.tts` via `override:{ provider:"google" }` (F106.1, v0.83.0).** Chirp 3 HD da-DK, EU
endpoint (`eu-texttospeech.googleapis.com`, pinned; there is **no fallback to the global host** and a call pointed at it
reports `usage.region` ≠ `"eu"`). Auth (inline service-account JSON), first hit wins: `googleTtsAdapter({ credentials })` → env `GOOGLE_TTS_CREDENTIALS` (a service account with only the role Text-to-Speech needs) → env `GOOGLE_VERTEX_CREDENTIALS` (the shared Vertex account). Per client, not per call: `createAI({ providers: { ...defaultProviders, google: googleTtsAdapter({ credentials }) } })`.

```ts
const { audio, mimeType, usage } = await ai.tts({
  text, voice: "aoede", format: "raw-16khz-16bit-mono-pcm",   // or "mp3" (default)
  override: { provider: "google", model: "chirp3-hd" },       // provider AND model, like every route override
});
```

- **Voices** (curated names; genders are Google's `ssmlGender`): female `aoede kore leda zephyr despina sulafat`, male
  `puck charon fenrir orus`, plus `neural2-f` and `wavenet-f`. The other 20 Chirp 3 HD da-DK voices work by full id
  (`da-DK-Chirp3-HD-Achernar`). All 12 curated voices synthesized live on the EU host 2026-12-03 (`listVoices({provider:"google"})`).
- **Formats:** `mp3`, or the Azure-style raw names `raw-8khz|16khz|24khz|48khz-16bit-mono-pcm` → **headerless s16le**
  (Google wraps LINEAR16 in a WAV; we strip the header), `mimeType` `audio/L16;rate=16000`. Anything else is refused with the list.
- **Refused, never ignored:** `wordTimings` (Azure only), pronunciations with `ipa`/`lang` (plain text route — `alias` is applied),
  input over 5000 bytes (split into sentences). Chirp 3 HD also refuses pitch (not exposed). `rate` → `speakingRate`.
- **Cost:** per character sent, by voice class — Chirp 3 HD **$30**/1M, Neural2 $16, WaveNet $4, Standard $4 (read from
  cloud.google.com/text-to-speech/pricing itself 2026-12-03; the free tiers are not netted off).
- **Measured 2026-12-03 (EU host, 23–45 character sentences):** Chirp 3 HD whole response median **467 ms** (374–729),
  Neural2 median 117 ms. For comparison, Azure `ttsStream` first chunk median 268 ms, whole sentence 365 ms. **Streaming
  for Chirp 3 HD exists only as gRPC bidirectional (`StreamingSynthesize`) — there is no REST streaming, so `ai.ttsStream`
  does not support Google (F106.2: not built; per-sentence REST is the route).**
- **Residency caveat:** `usage.region:"eu"` comes from the host. Google's endpoints page says data at rest and in use stays in
  the European boundary on a regional endpoint (read 2026-12-03; that page itself is old) — we cannot measure where the audio
  is processed. The EU boundary excludes the UK and Switzerland.
- **Google region names:** `europe-west2` (London) and `europe-west6` (Zurich) report `"unknown"`. Up to 0.88.2 they
  reported `"eu"`. EU regions are matched by name (list read 2026-12-31), so a new Google region is `"unknown"` until added.

**Streaming speech — `ai.ttsStream` (F104.1, v0.81.0).** Audio chunks while Azure is still sending, so a live
conversation can start playing before the sentence is complete. **Azure da-DK (EU) by default** — not the
ElevenLabs default of `ai.tts`; ElevenLabs/Mistral throw `does not support ttsStream`.

```ts
for await (const ev of ai.ttsStream({ text, voice: "christel", format: "raw-16khz-16bit-mono-pcm" })) {
  if (ev.type === "audio") socket.send(ev.chunk);                 // raw PCM s16le 16 kHz mono — no decode
  if (ev.type === "done")  log(ev.mimeType, ev.bytes, ev.usage);  // usage.region "eu", cost per character like ai.tts
  if (ev.type === "error") handle(ev.message);                    // ends the stream — never a silent hang
}
```

- `format`: `raw-16khz-16bit-mono-pcm` (live wire), `raw-24khz-…`, `raw-48khz-…`, `riff-16khz-16bit-mono-pcm`
  (WAV), or an Azure mp3 format (default `audio-24khz-48kbitrate-mono-mp3`). Anything else is refused with the list.
  `mimeType` on `done` tells the truth per format (`audio/L16;rate=16000`, `audio/mpeg`, `audio/wav`) — `ai.tts` still
  labels every answer `audio/mpeg`, even for a raw format.
- Same voices, `pronunciations` (incl. `lang`), `rate` and SSML as `ai.tts` — one builder, so the streamed sentence is
  byte-for-byte the sentence `ai.tts` would have returned whole. No word timings (batch route only).
- **Measured 2026-11-30 (Azure, Sweden Central, christel + jeppe, raw 16 kHz PCM):** first chunk after **218–714 ms**,
  whole sentence after **271–766 ms** (7–23 chunks) for 38 and 184 characters; the PCM is exactly as long as an independent
  WAV of the same text (0 bytes difference). **Read this before expecting a big win:** Azure synthesises faster than real
  time (a 13 s sentence is complete after 0.64 s), so streaming saves only the tail (about 0.05–0.3 s). The lever for a live
  conversation is to start the next sentence immediately and play the chunks as they come, with your own pacing.
- Failures (HTTP error, body dying midway, empty audio, throwing fetch, `signal` abort) end as an `error` event; chunks
  already yielded are kept. One route, no fallback.

**Pronunciation dictionary — `pronunciations` on `ai.tts` / `ai.podcast` (F051).** Each entry
says how ONE word is read; the text on screen is never rewritten. One instruction per entry:

| field | what it does | Azure | ElevenLabs / Mistral |
|---|---|---|---|
| `{ word, alias }` | say it differently ("A I") | `<sub alias>` | plain substitution |
| `{ word, ipa }` | say it in phonemes | `<phoneme>` | **throws** |
| `{ word, lang: "en-US" }` (F051.2) | read the whole word with another language's voice | `<lang xml:lang>` | **throws** |

`lang` is a BCP-47 tag, validated and XML-escaped; anything else is refused with the word named.
`alias` + `ipa`, `lang` + either, or none of the three on one entry is refused.

**When `lang` helps — measured by ear 2026-11-30 (Christian, da-DK voices, English words in Danish
text; two voices on one date, not a property of Azure):**

| word | plain text | `lang: "en-US"` |
|---|---|---|
| *stylet*, *stylede* | wrong on both voices | right on **christel**; not right on **jeppe** |
| *loopet*, *browseren* | right on both | right on jeppe, **wrong on christel** |
| *styling*, *compacting* | right on both | right on both |

So choose it **per word and per voice**, and leave a word out when plain text already sounds right.
There is no stem/ending split (`<lang>style</lang>t`): it was not right for either voice.

### FLUX 3 Image + Klein in the EU — `ai.image` via BFL (F079.3, v0.73+)

```ts
await ai.image({ prompt, width: 1024, height: 1024, allowFloating: true,
  override: { provider: "bfl", model: "flux-3-image" } });        // $0.048 at 1k
await ai.image({ prompt, override: { provider: "bfl", model: "flux-3-image-klein" }, allowFloating: true }); // $0.009 at 1k
// F109 (v0.86.0): FLUX 3.1 — ready, but measured 2026-12-07 NOT deployed in BFL's EU region yet (503 «unavailable in this
// region»); it works only on BFL's global host (US, 1.5 credits = $0.015 at 1 MP). We do not route it outside the EU; the
// call below starts working the day BFL deploys 3.1 in the EU. Takes outputFormat jpeg | png (not webp), no seed.
await ai.image({ prompt, override: { provider: "bfl", model: "flux-3.1-image" }, allowFloating: true });
```

Prompt alone is enough; `referenceImages` go to BFL's `images` field (style/subject
reference). Pinned to `api.eu.bfl.ai`, `usage.region: "eu"`, cost is BFL's own billed
credits (`costBasis: "reported"`). Measured 2026-11-12 at 1024×1024: FLUX 3 Image 4.8
credits ($0.048, ~49 s), Klein 0.9 credits ($0.009, ~29 s); the `/v1/credits` balance fell
by exactly the reported sum. **BFL serves only `latest`** — no dated version exists — so the
route counts as floating: pass `allowFloating: true`, and `strictPinning` refuses it.
Klein alone takes `seed` and `outputFormat`. No finetunes on FLUX 3.

### DeepInfra — booked with DeepInfra's own price (F091, v0.74.1)

`ai.chat({ override:{ provider:"deepinfra", model:"<any DeepInfra model>" } })` — key
`DEEPINFRA_API_KEY`. We price none of DeepInfra's ~177 models; instead the SDK books the
`usage.estimated_cost` DeepInfra sends in every answer (chat and stream), with
`costBasis: "reported"`. Measured live 2026-11-17 (Llama 3.1 8B: $0.0000005 a call).
**US-hosted (`usage.region: "us"`) — not for personal data.** OpenRouter's own
`usage.cost` is now labelled `costBasis: "reported"` too (it was "unpriced" for models
outside our table, though the number was already right).

### Cutting a call off — `timeoutMs` and `signal` on `ai.chat` / `ai.chatStream` (F090, v0.74+)

```ts
await ai.chat({ prompt, tier: "smart", timeoutMs: 120_000 }); // → AiTimeoutError after 2 min
const c = new AbortController();
await ai.chat({ prompt, signal: c.signal });                   // c.abort() → AiAbortError
```

Both abort the **fetch itself** — the connection to the provider is closed, not merely
abandoned, so a late answer is not billed. The error is named (`AiTimeoutError` with
`timeoutMs`, `AiAbortError`; both exported), a failure row goes to the cost sink
(`errorCode: "timeout"` / `"aborted"`), and the call is **never retried on a fallback
route** — your deadline is your decision, not an outage. No default timeout: without the
options nothing changes. Reported by mailworker 2026-11-12 (a weekly job hung 36+ min on
one Mistral call).

### Second opinion from five frontier models — `ai.secondOpinion` (F088, v0.71+)

Send a plan, an SDK design or a spec to five frontier models from five providers at
once, with the same instruction (an impartial, qualitative, constructive review with
improvements). Blind: no model is told who wrote it or sees the others' answers.

```ts
const r = await ai.secondOpinion({
  content: planMarkdown,
  title: "F006 v9.3",
  focus: "security and cost",        // optional steering
  confirmNoPersonalData: true,       // REQUIRED — see below
});
r.opinions   // [{ label, provider, model, text?, error?, usage? }] — the FULL answers, always
r.cost       // { usd, dkk, usdToDkk, rateSource: "ecb"|"given"|"fallback", rateDate }
r.markdown   // a report: price table + every review in full
```

Panel (`SECOND_OPINION_PANEL`, measured reachable 2026-11-05): Opus 5.5 (anthropic),
GPT-6.1 Sol (via openrouter), Gemini 4 Argon (gemini), Mistral Large 4 (mistral, EU),
DeepSeek V4.1 Flash 1017 (via openrouter). Override with `panel: [{ label, provider, model }]`.

- **The full reviews are the product.** No summary by default — the asking agent forms
  its own view. `synthesize: true` adds a summary by Mistral Large 4 ON TOP of them.
- **Price is always returned**, in USD and DKK (ECB reference rate; a fixed rate labelled
  `fallback` if the fetch fails). Measured: a ~7,000-word plan cost $0.39 ≈ 2.59 kr., 101 s.
- **Four of five models are US/CN-hosted.** `confirmNoPersonalData: true` is required, or
  nothing is sent. Plans are fine; personal, customer or health data is not.
- **Material containing a credential is refused** (private key, sk-/AKIA/ghp_/AIza/xox
  shapes) — the error names the kind, never the value.
- One failing model does not stop the others; its row carries `error`.
- Per-model time limit `timeoutMs` (default 5 min, v0.71.1): a model that has not answered
  gets an error row and the rest are delivered. The late request is not cancelled and may still bill.
- Answers in Danish by default; `language: "English"` changes it.
- Script: `bun run scripts/second-opinion.ts <file> [--focus …] [--synth] [--out …]`.

### Always the newest — LATEST families (F096, v0.77+)

Name a FAMILY; ai-sdk picks the newest model it has researched and pinned to a dated id.
Choosing a version is never the consumer's job (owner, 2026-11-26).

```ts
const { text, usage } = await ai.chat({ prompt, override: { model: "claude-sonnet-latest" } });
usage.model;   // "anthropic/claude-sonnet-5.6" — the dated model that actually answered
import { listLatest } from "@broberg/ai-sdk";   // also from "@broberg/ai-sdk/registry" for a picker
```

| alias | provider | pinned model (checked 2026-12-26) |
|---|---|---|
| `claude-haiku-latest` | openrouter (EU) | `anthropic/claude-haiku-5.5` |
| `claude-sonnet-latest` | openrouter (EU) | `anthropic/claude-sonnet-5.6` |
| `claude-opus-latest` | openrouter (EU) | `anthropic/claude-opus-5.6` |
| `mistral-large-latest` | mistral (direct, EU) | `mistral-large-4-0` |
| `deepseek-flash-latest` | openrouter (EU) | `deepseek/deepseek-v4.1-flash-1214` (CN-origin model on an EU endpoint; moved from 1017 on 2026-12-26) |

**Since 0.78 (F097) every OpenRouter call goes to `https://eu.openrouter.ai/api/v1`**
(owner, 2026-11-26; account on Business): `usage.region` = `"eu"`. Mistral is called
direct. Any OpenRouter id written WITHOUT a provider — `override: { model: "moonshotai/kimi-k2.6" }`
(prefixes anthropic/ openai/ google/ deepseek/ moonshotai/ z-ai/ amazon/) — routes there
too. **One deliberate exception: `recraft/*` images go to the global host** (Recraft has no
EU endpoint). Not in the EU (measured 2026-11-26): Recraft, embeddings via OpenRouter,
deepseek-v4-pro, minimax-m2.7 — those fail visibly. (deepseek-v4.1-flash-1017 reached the EU host by 2026-11-28.)

- **Model only, no provider.** With a provider, the override is the provider's own id as before
  (`{provider:"mistral", model:"mistral-large-latest"}` is still Mistral's floating alias).
- **Pinned, not floating** (D-385d97): a family moves only in an ai-sdk release; the
  model-research run every 14 days checks each family.
- An unknown `*-latest` without a provider throws and lists the families.

### Local embeddings at $0 — provider `local` (F095, v0.76+)

Embeddings on one of our own machines (Ollama; llama.cpp server and LM Studio speak the
same `/v1/embeddings`), so a batch job pays no metered API. Owner's model choice
2026-11-24: **`bge-m3`** (BAAI, 1024 dims, Danish + English).

```ts
const ai = createAI();   // LOCAL_EMBEDDING_URL=http://cb-ubuntu:11434/v1 (default http://127.0.0.1:11434/v1)
const { vectors, model, dimensions, usage } = await ai.embedding({
  text: ["Kan du flytte kortet til Review?", "Please move the card to Review."],
  override: { provider: "local", model: "bge-m3" },
});
// model "bge-m3", dimensions 1024, usage.costUsd 0, usage.costBasis "computed"
```

- **Store `model` (and `dimensions`) next to every vector.** Two models' vectors cannot be
  compared; a model change means re-indexing. Every embedding route returns both since 0.76.
- **Ship dark, no fallback.** No server → an error naming the address; a missing model →
  «`ollama pull <model>`». Nothing is ever sent to a paid provider instead.
- **Not a default.** The `embedding` tier is unchanged; `local` is chosen per call.
- `usage.region` is `"unknown"` for a local/LAN address: the SDK cannot know where the
  machine stands. The data does not leave it.
- **Measured 2026-11-24 on cb-ubuntu** (i7-6600U, 2 cores, no GPU): **1.5 snippets/s**
  (100 conversation-length snippets in 65 s); Danish↔English same meaning cosine 0.85,
  unrelated 0.28–0.35. Fine for a nightly batch, too slow for live search on that box.

### Raster → SVG — `ai.vectorize` (Recraft, F070, v0.70+)

```ts
const { svg, usage } = await ai.vectorize({ image: pngBytes });   // or a URL / data-URL
```

- Recraft's vectorize endpoint; the SVG is **downloaded for you** (Recraft's own URL
  expires after ~24 h). Input PNG/JPG/WEBP, < 20 MB, sides 256–4096 px.
- $0.01 per call (Recraft's list price), booked `costBasis: "estimated"`.
- Key `RECRAFT_API_TOKEN`; ships dark without it.
- **`usage.region` is `"unknown"`** — Recraft does not say where it processes. Do not
  send personal images (faces, documents) through it.
- Measured live 2026-11-01: a 512 px PNG → 22,9 KB SVG in 5,3 s.

### Images via Mistral — `ai.image` on the Mistral key you already have (F084, v0.69+)

For an org that pays with its own Mistral key (BYOK) instead of a BFL key. Mistral's
`image_generation` tool, called through the Conversations API — Black Forest Labs
renders it behind Mistral. Measured live 27 October 2026: ~7 s, JPEG 1152×896,
`usage.region: "eu"`.

```ts
const { url, usage } = await ai.image({
  prompt: "A friendly illustration of a team brainstorming around a whiteboard",
  override: { provider: "mistral", model: "mistral-small-2603" },  // cheapest that works; large/medium also do
});
```

- **`url` expires after 1 hour** (a signed Azure blob link, `mistralaiblackforestprod`).
  Download it if you keep it. The blob host resolves to Azure Sweden Central [Likely —
  from the datacenter code, not documented by Mistral]. `store:false`: nothing is kept
  in Mistral's conversation history.
- **Price: $0.10 per image + tokens, booked `costBasis: "estimated"`.** Mistral's
  pricing page says only "tool APIs are priced per call"; the figure is from third-party
  guides. Tokens (~200 in / ~100 out) are exact. For comparison BFL `flux-2-pro` is $0.12
  and `flux-2-max` $0.25 per image (BFL reports the real billed cost) — Mistral's
  estimated $0.10 is not more expensive, if the estimate holds.
- **Only the prompt is honoured.** `width/height`, `referenceImages`, `finetune`, `loras`,
  `seed`, `outputFormat` THROW with a hint to route to bfl — never silently dropped.
  The style is the model's interpretation; "flat illustration" came back photographic.
- **BYOK:** `createAI({ byok: true, providers: { mistral: byokAdapter(mistralAdapter, { apiKey }) } })`.

### One retry on «too many requests» (HTTP 429) — `retryOn429` (F089, v0.78.8)

A 429 is a short burst against a quota; one retry a moment later usually succeeds. Up to 0.78.7 the
SDK gave up on the first 429 — measured by upmetrics 5/11 2026: trail lost 28 of ~1,250 calls to
mistral-large-2512 in 17 minutes that way. Now:

- On a 429 the SDK waits the provider's `Retry-After` (seconds or an HTTP date; **2 s** if it states
  none) and tries the **same route once more** — same provider, model and region, so an EU call stays EU.
- A `Retry-After` over **10 s**, or a second 429, goes on exactly as before: your `fallback`, else the error.
- Only 429. A 5xx or 4xx is not retried here (blips stay visible). Non-streaming calls only.
- Both attempts are reported to the cost sink, so Upmetrics sees the failed one too.
- Off: `retryOn429: false` per call, or `createAI({ retryOn429: false })`.
- **Where it applies:** the OpenAI-compatible adapters, which carry the status and `Retry-After` on the
  error — `mistral`, `openrouter`, `openai`, `deepseek`, `deepinfra`. Other adapters do not retry yet.

### Brand names in speech-to-text — `corrections` (F102, v0.78.7)

Azure mishears names and `phrases` does not change that (measured 2026-11-29, see F029.3). So fix what
the provider wrote **after** it answers, with a list you own:

```ts
const { text, correctionsApplied } = await ai.transcribe({
  audio, language: "da", override: { provider: "azure" },
  corrections: [
    { from: ["umetrix", "upmetrix"], to: "Upmetrics" },
    { from: "broberg iid", to: "Broberg ID" },
  ],
});
// "Vi bruger umetrix og broberg iid …" → "Vi bruger Upmetrics og Broberg ID …"
// correctionsApplied: [{ to: "Upmetrics", count: 1 }, { to: "Broberg ID", count: 1 }]
```

- **Whole words, any case.** A letter or digit next to the match (æøå included) means it is another
  word. A hyphen is a boundary, so `cardamom-agenter` is caught.
- **One pass, longest `from` first, no chains** (A→B and B→C gives B for A). `from` is literal text,
  never a pattern. The first entry wins on a repeated spelling.
- Applied to `text`, `segments[].text` and `words[].word`; works on **every** provider (it runs in the client).
- `correctionsApplied` is on the result **only when something changed**, so an edited transcript can be read back.
- **You own the list, and a wrong entry rewrites real words.** Measured: Azure wrote «kaffen» for «cardmem»;
  mapping «kaffen» → «cardmem» fixes that clip and would also rewrite a sentence about coffee. Prefer spellings
  that are not words.

### Reasoning models on OpenRouter — `reasoningEffort` and the empty answer (F101, v0.78.6)

A reasoning model's thinking is charged to `maxTokens`. On a small budget it can spend all of it
thinking and never start the answer — up to v0.78.5 that came back as a **successful, empty** reply.

- `reasoningEffort` now reaches OpenRouter as `reasoning: { effort }` (`"none"` → `{ enabled: false }`);
  it no longer throws "a Mistral option". Mistral keeps its flat `reasoning_effort`.
- **DeepSeek V4 flash defaults to thinking OFF.** Measured 2026-11-29 on `deepseek-v4-flash-0731`
  (EU, `maxTokens` 900, 10 calls per setting): default 2/10 empty · `"medium"` 5/10 · `"low"` 7/10 ·
  off 0/10. Ask for thoughts with `reasoningEffort` and a budget to match. Pro is unmeasured and unchanged.
- **Never a silent empty success.** `chatStream` that saw only thoughts ends with finish `"length"`;
  `chat` throws an error that names the budget. A normal answer is untouched.

### Batch — `ai.batch.*` (Mistral, F016.1)

Async chat at half price: submit a list of prompts, poll, read the results. Each result carries
its own `usage`, priced at **50 % of the live rate** and flagged `usage.batch: true`
(`region: "eu"`, `costBasis: "computed"`).

```ts
const job = await ai.batch.submit({ requests: [{ customId: "a", prompt: "…" }] });
// …poll until status is SUCCESS…
const results = await ai.batch.results(job.jobId); // [{ customId, text, usage }]
```

A result line with no token counts has **no `usage`** — the cost is unknown, never a faked `$0`.
Only Mistral implements batch; other providers throw a clear "does not support batch".

### EU speech via Mistral — Voxtral 3 (`ai.tts` + `ai.transcribe`, F083)

**Text-to-speech in the EU, on the Mistral key you already have** (v0.67+). Measured
live 25 October 2026: a sentence → MP3 in 1.2–2.6 s, `usage.region: "eu"`.

```ts
const { audio, mimeType, usage } = await ai.tts({
  text: "Hi Linda, what do you say we have an online meeting tomorrow?",
  voice: "voice_3150",                // James (en_us) — the owner's pick for English, 26/10
  override: { provider: "mistral" },  // model defaults to voxtral-mini-tts-3-0
});
```

- **NOT FOR DANISH — owner's verdict 26 October 2026.** Mistral has no Danish-labelled
  voice among its 66. On 25/10 Danish text through `voice_481` (Heidi, German) and
  `voice_3134` (Lars, Norwegian) came back word for word through speech-to-text and the
  owner approved both on a first listen — but hearing Heidi read Danish in a real
  surface (ARS) the next day he said: «Hun talte på tysk det dur ikke.» **A
  speech-to-text round-trip proves the words are intelligible, not that the accent is
  Danish.** For Danish speech use Azure `da-DK` (e.g. `da-DK-ChristelNeural`, what ARS
  switched to) — also EU.
- `voice` is a **slug or UUID**, never a display name (`"Heidi"` is a 404).
- `format`: `mp3` (default), `wav`, `pcm`, `flac`, `opus`. Price $13 per million
  characters, booked per call.
- **Not available here, and it throws rather than being ignored:** `ipa`
  pronunciations (use `alias`, or azure), `wordTimings` (azure). `rate` is not
  supported by Voxtral and is not sent.
- The DEFAULT `ai.tts` route is unchanged (ElevenLabs, US). Upgrading does not move you.

**Danish speech-to-text — a second EU route beside Azure da-DK.** The new
`voxtral-small-transcribe-3-0` takes `language: "da"` (measured 25 October 2026,
word for word; the older `voxtral-mini` refuses `da`). $0.004 per minute.

```ts
const { text } = await ai.transcribe({
  audio, language: "da",
  override: { provider: "mistral", model: "voxtral-small-transcribe-3-0" },
});
```

### Streaming — `ai.chatStream`

For streaming chat UIs (live token deltas + agentic tool-loops), `ai.chatStream`
takes the **same input** as `ai.chat` and returns an `AsyncIterable<ChatStreamEvent>`:

```ts
for await (const ev of ai.chatStream({ messages, tools, fallback: […] })) {
  switch (ev.type) {
    case "text":      process.stdout.write(ev.delta); break;       // live deltas
    case "tool_call": run(ev.name, ev.args); break;                // id, name, args — emitted COMPLETE
    case "usage":     log(ev.costUsd, ev.model); break;            // ev.usage is the full Usage
    case "finish":    break;                                        // "end_turn" | "tool_calls" | "length" | "stop"
    case "error":     warn(ev.message, ev.status); break;
  }
}
```

- **Per-turn engine, not an agent runtime.** You own the tool-loop: when a turn
  finishes with `tool_calls`, execute them, append the `assistant`(with `toolCalls`)
  + `tool`(result, `toolCallId`) messages, and call `chatStream` again.
- **All chat providers stream.** OpenAI/DeepInfra/OpenRouter (OpenAI-compatible),
  Anthropic-direct (`/v1/messages` SSE), and Gemini-direct (`streamGenerateContent`).
- **Pre-stream fallback.** The `fallback` chain re-routes on an eligible error
  (429/5xx/network) **before the first token**; once deltas have started, an error
  surfaces as an `{type:"error"}` event (deltas can't be un-emitted).
- **`usage` is reported to the cost sink** like any other call (it carries the
  full `Usage`, cost included).

### JSON mode — `responseFormat`

`ai.chat`/`ai.chatStream` accept `responseFormat: "json"` to request a JSON object
from OpenAI-compatible providers (OpenRouter/OpenAI/DeepInfra) — no more
markdown-fence stripping at the call-site:

```ts
const { text } = await ai.chat({ prompt: "…return JSON…", responseFormat: "json" });
const data = JSON.parse(text);
```

### Mistral 5 Flash and Nano — PREVIEW (F117, 2026-12-17)

Mistral's new open-weight models, callable today by override (EU, Mistral's own API). **Preview** — Mistral says
«more improvement coming soon»; no tier uses them. Measured 2026-12-17 through the SDK: Danish answers,
`usage.region:"eu"`, parallel tool calls.

| model id (alias) | size | context | price in / cached / out per 1M | |
|---|---|---|---|---|
| `mistral-5-flash` (`mistral-5-0-flash`) | 422B MoE, 24B active | 1,048,576 | $0.21 / $0.025 / $0.60 | tools, vision, reasoning |
| `mistral-5-nano` (`mistral-5-0-nano`) | 95B MoE, 7B active | 1,048,576 | $0.105 / $0.0125 / $0.30 | tools, vision, reasoning |

```ts
ai.chat({ prompt, override: { provider: "mistral", model: "mistral-5-flash" } })                          // reasoning "low" (default)
ai.chat({ prompt, override: { provider: "mistral", model: "mistral-5-nano" }, reasoningEffort: "high" }) // thinks harder
```

- **They always reason.** ai-sdk sends `reasoning_effort: "low"` unless you pass one (like Large 4). Measured on a
  one-sentence Danish task: Flash 181 → 79 output tokens, 0.9 → 0.5 s; Nano 215 → 108, 1.3 → 0.5 s. `"none"` is
  refused by Mistral (400 «supported values: low, high, max»); `"max"` is not exposed by the SDK yet.
- Prices are Mistral's published preview prices (mistral.ai/news/mistral-5). Their cached rate is NOT the usual 10%.
- **No `temperature`.** Mistral 5 refuses any value but 1.0 (400 «temperature is controlled by reasoning_effort for this
  model», code 3051, measured 2026-12-17) — leave it out. So answers are not deterministic.
- Measured on the fleet's 62-task pack (F118): Flash 56 / Nano 52 / Large 3 45 passed — but Flash cost ~27% MORE than
  Large 3 on those short tasks (5x the output tokens from reasoning); Nano ~19% less.
- Quality vs Large 3/4 on our own tasks is **not measured**; Mistral's page gives no comparison with Large 4.

### Thinking before answering — `reasoningEffort` (F074.3, Mistral)

**Mistral Large 4 (`mistral-large-4`) thinks before it answers unless told not to.**
Measured 2026-10-08 on six everyday tasks (JSON extraction, classification, a Danish
SMS, arithmetic): same answers as Large 3, but ~27x the output tokens, ~10x the
latency and ~40x the price per call. So the SDK sends the LOWEST effort Mistral
accepts for Large 4 by default — **`"low"` since 0.69.3 (F085.5)**. Up to 0.69.2 it sent
`"none"`, which Mistral's 2026-10-29 Large 4 release refuses ("supported values: high,
low, medium", measured 2026-10-31): **every Large 4 call through 0.69.0–0.69.2 failed
with a 400.** Take 0.69.3+. Ask for more thinking explicitly when the task needs it:

```ts
ai.chat({ prompt, override: { provider: "mistral", model: "mistral-large-4-0" } })                          // low (default)
ai.chat({ prompt, override: { provider: "mistral", model: "mistral-large-4-0" }, reasoningEffort: "high" }) // thinks hard
ai.vision({ image, prompt, override: { provider: "mistral", model: "mistral-large-4-0" }, reasoningEffort: "medium" }) // vision too (0.69.3+)
```

- Values accepted by the SDK: `"none" | "low" | "medium" | "high"`. Large 4 itself takes
  `low`/`medium`/`high` today (measured 2026-10-31: 47 / 40 / 84 output tokens on a
  trivial question). The 2026-10-08 note that Large 4 refused `"low"` is no longer true.
- **Mistral only.** An OpenAI-compatible provider without the option REFUSES it rather
  than dropping it silently. Large 3 (`mistral-large-latest` as of 2026-10-08) rejects
  the field, so the default is applied only to the exact Large 4 ids.
- **The tiers still point at Large 3.** If Mistral moves `mistral-large-latest` onto
  Large 4, the default does NOT follow automatically — that alias must be added in a
  release. Catching that move is F071.3.

### Web search — `search()` (F078, SEARCH-PLAN)

**No app talks to a search provider directly.** One function, one result shape:

```ts
import { search } from "@broberg/ai-sdk";
const { items, meta } = await search({ query: "fysioterapi Aalborg holdtræning", lang: "da", country: "DK", limit: 10, provider: "brave" });
// items: [{ title, url, description, provider, lang?, publishedAt? }]
// meta:  { provider, latencyMs, cached, costUsd, requestId? }
```

| provider | via | $ / search | ZDR | notes (measured 2026-10-09) |
|---|---|---|---|---|
| `cloudflare:ceramic` | Cloudflare AI Gateway | 0.00025 | yes | English only; max 10 results, 1–1024 chars, no filters |
| `cloudflare:linkup` | Cloudflare AI Gateway | 0.005 | yes | multilingual |
| `cloudflare:exa` | Cloudflare AI Gateway | 0.007 | **no** | opt-in only, never for customer data |
| `brave` | direct | 0.005 | 90-day logs (standard account) | the only one with language/country filters and a date |
| `tavily` | direct | 0.0075 | not ZDR | **CMS-legacy only** (0.61+): explicit `provider: "tavily"`, never routed to; key `TAVILY_API_KEY` / `credentials.tavilyApiKey` |

Keys from env (`BRAVE_API_KEY`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` with *Workers AI Read* + *AI Gateway Read*, optional `CLOUDFLARE_GATEWAY_ID`, default `"default"`) or per call via `{ credentials }` (BYOK). A missing key throws `SearchKeyMissingError` naming the variable, before any request.

**Routing (0.58+, F078.2).** Leave `provider` out and the router picks a chain from
`lang`, `purpose` and `fresh` (rules are data: `DEFAULT_SEARCH_ROUTES`):

| request | chain |
|---|---|
| `fresh: true` or a `country` | brave → linkup |
| English + `purpose` agent/grounding | ceramic → linkup → brave |
| English, other purpose | linkup → ceramic → brave |
| any other language | linkup → brave |

- Ceramic is English-only and never gets a non-English query. **Exa is never chosen by the router** (no ZDR) — only `provider: "cloudflare:exa"` reaches it.
- `zdr: true` (customer data in the query) keeps only Ceramic and Linkup. Combined with an explicit non-ZDR `provider` (`brave`, `cloudflare:exa`) it throws (0.58.1+) — up to 0.58.0 the explicit provider won and the query went out anyway.
- A failing provider (HTTP error, missing key) hands over to the next; `meta.provider` says who answered.
- **A dead key or empty credit is skipped for 10 minutes (0.62.1+, F078.7; a cached answer from it is still served from 0.62.2).** After a 401, 402 or 403, that provider is left out for that key for 10 minutes: no request, no failure row. Then one call tries it again. Measured 14 Oct 2026: Brave's prepaid credit was empty for 12.5 hours and every call still tried Brave first — 2,029 failure rows. 429 and 5xx are not skipped (they pass). The cooldown is per key, so one BYOK tenant's empty credit never reroutes another tenant or the house. The last provider in a chain is always tried, so an explicit `provider` still throws its real error.
- **Cache:** the same normalized query + provider + language is served from memory at $0 for the purpose's lifetime (monitor 5 min, agent/grounding 1 h, discovery 7 days). `cache: false` opts out.
- **Cost:** use `ai.search(...)` to book every call on the client's cost sink (capability `search`, with your labels, e.g. `{ tenantId }`), failed attempts included. Standalone `search()` takes `{ costSink }`.

**Cloudflare needs 0.61.1+.** Measured live 2026-10-09: Cloudflare requires `options.gateway.id` in the request; up to 0.61.0 we left it out and every Ceramic/Linkup/Exa call answered 400. The account must also have web-search billing enabled — without it the answer is `402 web_search_payment_required`.

**Tenant keys + daily cap (0.59+, F078.3).**
- `byok: true` — keys come ONLY from `credentials`; env is never read, so a tenant whose key is missing gets `SearchKeyMissingError` instead of running on our account. A client made with `createAI({ byok: true })` searches in this mode automatically.
- `dailyCapUsd` — hard ceiling per tenant (`labels.tenantId`) per calendar day in **Danish time** (Europe/Copenhagen). The call that would cross it throws `SearchBudgetExceededError` before any request and does not fall through to the next provider. Cache hits are free and always allowed; failed calls cost nothing.
- `capStore` — where the day's spend lives (`{ reserve(key, usd, cap), release(key, usd), getSpent(key) }`, async allowed). `reserve` must check and add in ONE atomic step (e.g. `UPDATE … SET spent = spent + ? WHERE spent + ? <= cap`) — otherwise parallel calls can all pass the same headroom. Measured: 10 parallel calls against a 2-call cap send exactly 2 (0.59.1+; 0.59.0 checked then added, and let them through). Default is in-process memory: it resets on restart and is not shared between machines — pass your own store (e.g. a DB table) when that matters.

**A `web_search` tool for agents (0.60+, F078.4).** Hand `webSearchTool` to a model in
`tools`, and run its calls with `runWebSearch(args, ctx)`. The model chooses only
`query`, `lang`, `limit`, `purpose`, `fresh`; everything else comes from `ctx`, which the
APP sets — keys (`credentials`, `byok`), `dailyCapUsd`, `costSink`, `labels` (tenant) and
`zdr`. A `provider`, `zdr` or `labels` the model puts in its arguments is dropped, so a
prompt cannot route customer data to a provider that keeps it. Bad arguments throw
before any request. Returns `{ provider, results: [{ title, url, snippet }] }`.

```ts
import { webSearchTool, runWebSearch } from "@broberg/ai-sdk";
const res = await ai.chat({ messages, tools: [webSearchTool] });
for (const call of res.toolCalls ?? []) {
  if (call.name === "web_search") {
    const out = await runWebSearch(call.arguments, { zdr: true, labels: { tenantId }, byok: true, credentials, dailyCapUsd: 1 });
    // → feed JSON.stringify(out) back as the tool result
  }
}
```

### Prompt contracts — `ai.contracts.*`
Structured calls layered on chat/vision (so budget + cost apply uniformly):

| Contract | Purpose |
|---|---|
| `mockup({ description, constraints? })` | description → HTML/Tailwind mockup |
| `design({ screenshot, instructions })` | vision-based design iteration → HTML |
| `extract({ text, schema })` | text → JSON validated against a **Zod schema** (retries once) |
| `classify({ text, labels, onUnparseable? })` | zero-shot → `{ label, rawLabel?, confidence, outcome }` |
| `rerank({ query, items })` | relevance → `{ ranked: [{item, score}] }` |

**`classify` may now answer "none of these" — and will, far more often than before
(F060, 23 September 2026).** Its prompt used to say only *"Choose exactly one label"*,
so the model was never allowed to refuse. Measured by trail on 444 golden examples
(mistral-small-latest): of 38 inputs the model refused when it was allowed to, the old
prompt turned **34 into a confident wrong label** and let none through. No aggregate
score showed it — overall accuracy even ticked up, because other examples reshuffled.
The prompt now carries one sentence: *"If none of the labels fit, return
{"label": null}."* **Expect `label: null` / `outcome: "out-of-set"` routinely.** How
often is NOT yet measured for this prompt: trail's ~1 in 12 was measured on *their*
prompt, which differs from ours in the JSON line that follows the sentence. Our own
rate is pending a re-run on the same 444 examples (F060.2) — read it as "common, not
rare", not as a number. If you route anything automatic off `label`, route `null` to
a human: a refusal is the model being honest, and the old behaviour was a guess
dressed as an answer.

**`classify` tells you WHICH of three things happened** — `outcome` is
`"answered" | "out-of-set" | "unparseable"`, and `answered` ⟺ `label !== null`.
`label` is `null` when the model named something outside `labels`; `rawLabel`
then carries what it actually said. `confidence` is `null` when the model
reported none — `0` is a real confidence and stays `0`.

```ts
const r = await ai.contracts.classify({ text, labels: ["approved", "denied"] });
if (r.outcome !== "answered") log.warn("not a classification", r.rawLabel);
```

**A reply with no JSON THROWS by default, and that is deliberate** — a refusal
or an outage is not a classification. **When you are MEASURING, pass
`onUnparseable: "value"`** and you get `outcome: "unparseable"` instead of an
exception (F059, landed 22 September 2026 — `main` may be ahead of npm). Asked for by trail with the measurement behind it: over
444 golden examples in one batch, a throw at example 212 is not informative, it is
destructive — the 232 that never ran afterwards look like they did not exist. The
default is unchanged, so this only reaches a caller who asked for it.

```ts
import { z } from "zod";
const { data } = await ai.contracts.extract({
  text: "Sanne is 40 in Blokhus",
  schema: z.object({ name: z.string(), age: z.number(), city: z.string() }),
});
```

**`schema` is anything with `parse(data): T` (v0.66+, F082).** The SDK itself moved
to zod 4 (GHSA-mrhx-c7xc-m3w5: every zod 3 and zod <4.6.6 validates each element of an
array that is already over its `.max()` — buddy measured 200k elements → 46 MB, 1.4 s
on zod 3.25.76, 24 October 2026). Your own schema may still be zod 3 or zod 4: we
only call `.parse`, and the parameter is typed for exactly that. Your OWN zod is still
yours to upgrade — this release fixes the copy the SDK pulls in, not the one you
validate your request bodies with.

**One thing that DID change for a caller on zod 3: the error the SDK throws on bad
input.** It is now a zod 4 `ZodError`. So `err instanceof ZodError` with `ZodError`
imported from YOUR zod 3 is `false`, and zod 3's `err.errors` does not exist on it.
Read `err.issues` (present in both majors) or check `err.name === "ZodError"`.

**Every array input has an upper bound (v0.66.1+, F082.2).** zod 4.6.7 only stops at
the first issue when an array HAS a `.max()`; without one, 200k bad chat messages
still produced 400,000 issues in 11 s (measured on our own schema, 24 October 2026).
The bounds are exported as `INPUT_LIMITS` and set far above real use — 10,000 chat
messages, 1,000 content parts per message, 1,000 tools, 10,000 embedding / moderation
texts, 32 fallback routes. One over the limit throws a `ZodError` naming the field.
This bounds what the SDK spends on validation; your own request-body limit is still
your app's job.

### Decisions with calibrated probabilities — `ai.judge` (Jev, F066)

**Jev (TypeSafe) is not a chat model.** It does not write text; it answers typed
questions about a piece of content, and every answer carries a probability you can
act on. Three question types, and you send several in ONE call — TypeSafe measured
13 questions batched at 12.2× cheaper and 10× faster than one at a time.

```ts
const { answers, usage } = await ai.judge({
  state: "Two of the items arrived broken. I want my money back.",
  questions: {
    team:   { type: "choice", instructions: "Which team should handle this",
              criteria: { billing: "Refunds or payment", shipping: "Delivery or damage" } },
    angry:  { type: "noul",   instructions: "The customer is angry" },
    sev:    { type: "score",  instructions: "How severe", criteria: ["Minor", "Moderate", "Severe"] },
  },
});
answers.team.choice;       // "billing"
answers.team.confidence;   // 0.48 — measured on exactly this text: Jev is TELLING you not to trust it
answers.angry.noul;        // probability of "yes"
answers.sev.score;         // may fall BETWEEN levels (0.91)
```

| type | asks | returns |
|---|---|---|
| `noul` | yes/no | `noul` — probability 0–1 of yes |
| `choice` | one of a closed set (≥2) | `choice`, `probabilities` per option, `confidence` |
| `score` | ordered described levels (2–10) | `score`, `probabilities` per level, `legend`, `confidence` |

- **`confidence` is not the winning probability.** It says how peaked the distribution
  is. The pattern TypeSafe recommends — and the reason to use Jev at all — is to act
  on the answer only above a confidence you choose, and route the rest to a human.
- **A `choice` is ALWAYS one of your options.** Jev cannot say "none of these"; low
  `confidence` is how it says "I don't know". (Contrast `contracts.classify`, which
  returns `label: null` — F060.)
- **Price: $0.042 per million INPUT tokens; output is free** (docs.typesafe.ai/models,
  read 2026-10-01). Less than half the `cheap` tier.
- **Models:** default `jev-latest`, a MOVING alias (jev-1.13.0 as of 2026-10-01). Pin
  `override:{ provider:"typesafe", model:"jev-1.13.0" }` once you have tuned a
  threshold on `confidence` — a new version can move it. Cost is booked on the model
  that ANSWERED; a version not yet in our price table is booked `unpriced`.
- **A `noul`'s `criteria` is an OBJECT** — `{ true: "what yes means", false: "what no
  means" }`. Measured live: a plain string is a 422 from TypeSafe.
- **Everything descriptive may be structured.** `instructions`, choice option
  descriptions, score levels and noul `true`/`false` accept text OR JSON (object, array,
  null). TypeSafe's taxonomy-walk and JSON-rubric patterns depend on it.
- **Limits:** 64k tokens per call (state + all questions); text only.
- **Key:** `TYPESAFE_API_KEY` — Global Vault, "Typesafe AI". One shared, prepaid trial key
  with a small balance, by the owner's choice (2026-10-01) — one runaway loop can empty
  it for everyone, and there is no balance API to warn you first. Without it, `createAI()` still works and only
  `judge` fails.

> **US-HOSTED. NOT FOR PERSONAL, CUSTOMER OR HEALTH DATA.** TypeSafe's privacy policy:
> *"The Services are hosted in the United States."* Zero data retention is for
> enterprise customers only, so on our key the input IS retained ("as long as
> necessary" — no number given). They do commit not to train on input. `usage.region`
> reports `"us"`. **Measured trap:** the live endpoint answered through Cloudflare's
> COPENHAGEN edge — that is where the connection ended, not where your data is
> processed. Do not read residency off a CDN.

---

## 5. Cost & budget in practice

```ts
import { createAI, multiSink, upmetricsSink, sqliteSink, BudgetExceededError } from "@broberg/ai-sdk";

const ai = createAI({
  budget: { perCallUsd: 0.05, rollingUsd: 5 },
  costSink: multiSink([
    upmetricsSink({ baseUrl: "https://upmetrics.org", apiKey: KEY, agentName: "my-app" }),
    sqliteSink({ dbPath: "./ai-cost.db" }), // Bun only — throws on Node, see §1
  ]),
});

try {
  const { text, usage } = await ai.chat({ prompt: "…", purpose: "summarize-ticket" });
  console.log(usage.costUsd, usage.inputTokens, usage.outputTokens);
} catch (e) {
  if (e instanceof BudgetExceededError) console.warn(`over budget: ${e.requested} > ${e.limit}`);
}
```

`purpose` is a free-text label that rides into the sink (`agent_runs.purpose`)
for per-feature cost attribution.

### The EU judge — Microsoft-Decision-1.1 (`ai.judge`, F081 / F103; default since v0.80.1)

> **F103 (v0.80.1, owner order 2026-11-30): the default EU judge is now Decision-1.1**
> (`microsoft-decision-1-1-v1`, our deployment `decision-1-1-eu`, Sweden Central, Data Zone
> Standard, version 1 pinned). Reason: Azure retires Decision-1 on **2027-02-04**. Measured
> 2026-11-30 on the same 34 known-answer cases (report: ai-sdk Assets → Reports,
> `F103-judge-compare-decision-1-vs-1-1.md`): **Decision-1 32/34, Decision-1.1 31/34, Jev 29/34**;
> Brier on the yes/no cases **0.012 vs 0.022** (1.1 is less sure on a few easy ones); median
> latency 135 ms vs 187 ms; cost per 1,000 decisions $0.0026 vs $0.0022 (Azure retail: $0.05 vs
> $0.042 per 1M tokens). **Microsoft's claim that 1.1 is more accurate and better calibrated was
> NOT reproduced on our set** — 34 cases cannot settle small differences, so read it as "no worse
> in practice, not provably better". If you tuned confidence thresholds on Decision-1, re-check them.
> Decision-1 stays callable with `override:{provider:"microsoft-decision", model:"microsoft-decision-1-v1"}`
> until Azure retires it. Each model id now reaches ITS deployment, and the call fails if the
> deployment answers as a different model (`AZURE_DECISION_1_1_DEPLOYMENT` for 1.1; the old
> `AZURE_DECISION_DEPLOYMENT` only applies to Decision-1).
> **Images (F103.3, v0.81.0): `ai.judge({ state, images: [url], questions })`** — Decision-1.1 LOOKS at the
> pictures next to the text. **Only https URLs** that Azure fetches: measured 2026-11-30 that base64/`data:`
> URLs are read as text (answer wrong, no error). For a private image use a short-lived signed URL
> (e.g. R2 EU presigned). Measured: PNG and JPEG, with and without text in the picture, all answered
> correctly (red/green squares p=1.00; the word on a picture read correctly); an image costs ~85 input
> tokens whatever its size (4000×3000 = 127 tokens in total); two images in one call work; max 8 here.
> **A dead or non-image URL is NOT an error at Azure** — it answers anyway, without the picture, with low
> confidence. So the SDK first checks each URL with a 1 KB ranged GET (must be 200/206 and `image/*`) and
> refuses otherwise, never printing the signature; `verifyImages: false` skips that check. Decision-1 and
> Jev **throw** on images instead of judging without them. `state` as a list or record becomes the text part
> (one line per item / its JSON). `usage.provider/model/region` come back as on text calls and image tokens
> are priced from the reported usage. Not verified: images above Azure's own size limit (a 4000×3000 test
> image passed), animated or exotic formats.

#### Decision-1 (the earlier default, v0.68–0.79)

> **The DEFAULT since v0.72.0 (F081.6, owner 2026-11-05).** `ai.judge` without an
> override or `AI_JUDGE_PROVIDER` now goes to Decision-1. Measured 2026-11-05 on 34
> known-answer cases: Decision-1 32/34 at $0.0022 per 1,000 decisions, Jev 29/34 at
> $0.0134, Mistral Small via `contracts.classify` 27/34 at $0.0224 (report: ai-sdk Assets
> → Reports). **Upgrading needs `AZURE_DECISION_ENDPOINT` + `AZURE_DECISION_API_KEY`**;
> to stay on Jev set `AI_JUDGE_PROVIDER=typesafe`. Azure retires this version 2027-02-04.

**Same questions, same answer shape as Jev — processed in the EU.** Our deployment
`decision-1-eu` runs in Microsoft Foundry, Sweden Central, **Data Zone Standard** (the
EU data zone: EU + Norway + Switzerland). Measured live 26 October 2026: ~0.5 s,
`usage.region: "eu"`, $0.042 per million tokens (Azure retail price list).

```ts
// per call
await ai.judge({ state, questions, override: { provider: "microsoft-decision", model: "microsoft-decision-1-v1" } });
// or app-wide, no code change: AI_JUDGE_PROVIDER=microsoft-decision
await ai.judge({ state, questions });
```

- Env: `AZURE_DECISION_ENDPOINT`, `AZURE_DECISION_API_KEY`, `AZURE_DECISION_DEPLOYMENT`
  (default `decision-1-eu`). Ships dark without them.
- `AI_JUDGE_PROVIDER` takes `microsoft-decision` (default since v0.72) or `typesafe` (Jev); anything
  else **throws at `createAI()`** — a typo must not leave data on the US route.
- **`usage.region` is measured per call** from Azure's `x-ms-region` response header.
  No header → `"unknown"`, never an assumed `"eu"`.
- **BYOK (a customer's own Azure resource):**
  `createAI({ byok: true, providers: { "microsoft-decision": byokAdapter(microsoftDecisionAdapter, { endpoint, apiKey, deployment }) } })`.
  An explicit key WITHOUT its own endpoint is refused — a key only works on its own resource.
- **Version 1 is retired by Azure on 2027-02-04** (inference stops; read in Azure's catalogue). Its successor is Decision-1.1, the default since v0.80.1. Microsoft has said the model will move from Qwen3.5-9B to its own
  MAI/OpenAI models, so answers can change between versions — the version is pinned.
- **Jev vs Decision-1:** personal/customer/health data → Decision-1 (EU). Jev stays the
  default for content without personal data. Microsoft's own figures claim slightly
  higher accuracy and ~2.8× lower latency than Jev, with Jev better calibrated; there
  are no independent numbers yet — our own comparison is F081.4.

### A model picker — `listModels()` (0.62+, F022.6)

Build a "choose a model per provider" dropdown on the registry, not on a local list.
Each row says what it is and which one to pre-select:

```ts
import { listModels } from "@broberg/ai-sdk/registry"; // browser-safe subpath
const chat = listModels({ provider: "openai" }).filter((m) => m.kind === "chat" && m.available);
const preselect = chat.find((m) => m.default);          // exactly one per anthropic / openai / mistral
```

| field | meaning |
|---|---|
| `kind` | `"chat"` \| `"embedding"` \| `"judge"` — show only `chat` in a chat dropdown |
| `default` | `true` on ONE row per provider (anthropic, openai, mistral): always a pinned, priced id |
| `grade` | `"cheap"` \| `"standard"` \| `"strong"` on the provider's three picks (Mistral has cheap + standard only — Large 3 is its strongest default, measured by trail F317) |
| `floating` | `true` on `-latest` aliases — the provider can swap the model behind them. Never a default (D-385d97); hide or label them |

Defaults as of 0.62.0 (measured 2026-10-11): anthropic `claude-sonnet-5-5`, openai
`gpt-5.4-mini-2026-03-17`, mistral = whatever the `smart` tier calls (`mistral-large-2512`;
a test keeps them identical).

**OpenAI's newest models (`gpt-6-*`, `gpt-5.6-*`) are listed but never the default:**
on 2026-10-11 OpenAI published no dated snapshot for them, so we cannot show the id
will keep meaning the same model. Their `note` says so. Every Anthropic/OpenAI chat
row is priced — a test fails if one is not, because an unpriced model bills `$0` and
slips past every budget.

### Failed calls and the model that answered — Model Watch signals (F071)

From 0.53.0 the upmetrics sink also receives **failed** call attempts, so a provider
that revokes a key, pulls a model or goes down overnight shows up in upmetrics instead
of only in your app's logs (measured 2026-10-07: until then only successful calls were
sent, with status hardcoded to `"success"`). One row per attempt: a primary that fails
and a fallback that works give two rows.

| field | value |
|---|---|
| `status` | `"success"` or `"error"` (always sent) |
| `model` | the model you asked for |
| `tags.served_model` | the model the provider says answered — omitted when it does not say |
| `tags.error_code` | `"401"`, `"429"`, `"503"` … or `"timeout"` / `"network"` / `"unknown"` |
| `tags.error_kind` | `auth` · `not_found` · `rate_limit` · `server` · `timeout` · `network` · `other` |

`CostSink.recordFailure` is optional: your own sinks (sqlite, budget) never receive
failure rows unless they implement it. **Measured limit:** Mistral returns the alias
you asked for (`mistral-large-latest`) as the answering model, so `served_model` cannot
show an alias move there; that is caught from Mistral's model list instead (F071.3).

### Nightly price check — `checkPriceDrift()` (F072, Model Watch phase 2)

```ts
import { checkPriceDrift } from "@broberg/ai-sdk";
const r = await checkPriceDrift();
// { ok: true, measuredAt, source: "openrouter", checked: 458, coverage, drift: [
//   { key, provider, model, ours: {inputPer1M, outputPer1M}, upstream: {…},
//     inputChangePct, outputChangePct } ] }
// or { ok: false, measuredAt, error } — an outage is never an empty list.
```

Compares ai-sdk's price table with OpenRouter's public catalogue (no key). upmetrics'
nightly worker calls it as a plain script — no LLM — and alerts only for models the
fleet actually called. **Coverage is OpenRouter prices only**: direct-provider prices
have no API and speech/image/video/OCR are hand-checked (F050); `coverage` says so on
every result. First live run 2026-10-07: 458 prices checked, 1 drift
(`openrouter:deepseek/deepseek-v4-flash` output +2186 %).

### Cost delivery — Upmetrics is method #1 (F025)

Cost telemetry can fan out to several **sinks**, but they are not peers:

- **`upmetricsSink` is the canonical method.** Upmetrics already *aggregates* —
  its cost read-API (`upmetrics/docs/COST-API.md`) rolls up `agent_runs` into
  totals, `by_provider/model/tier/capability`, per-tenant `groupBy`, time-series
  and a fleet-wide digest, in integer micro-USD (rounded once, so sub-cent calls
  survive). Write each run to it and you get the roll-up for free — don't
  re-aggregate locally.
- **`discordSink`, `sqliteSink`, `multiSink`, `noopSink` are extra methods** — a
  Discord ping, a local DB for offline/air-gapped use, fan-out, or a no-op.
  Reach for them *in addition to* (or, for dev, instead of) upmetrics — not as the
  primary cost system.

**Read your cost back** from the canonical source with `upmetricsCostClient`
(the read companion to the write sink — browser-clean, pure `fetch`):

```ts
import { upmetricsCostClient, usdFromMicro } from "@broberg/ai-sdk";

const cost = upmetricsCostClient({
  baseUrl: "https://upmetrics.org",
  apiKey: process.env.UPMETRICS_API_KEY!, // same per-project uk_… key as the sink
});

const month = await cost.summary({ window: "month" });
console.log(usdFromMicro(month.total_micro_usd));          // $ this month
const perTenant = await cost.summary({ groupBy: "tenantId" }); // by customer
const series = await cost.timeseries({ bucket: "day", window: "month" });
```

A `401 invalid_api_key` or an unreachable host throws a typed `UpmetricsCostError`
(never a silent empty). Money is integer micro-USD (`$1 = 1_000_000`) — divide for
USD; don't do currency conversion here (USD is the source of truth).

### Pricing API — `@broberg/ai-sdk/pricing` (F027)

Exact prices for **all ~346 inventory models**, callable from the installed package —
no network, no `fs`, browser/edge-clean (bundles in a Vite/Worker build, like
`./registry`). The bundled data is a trimmed projection of `inventory.json`; the
curated routed-provider numbers (`src/cost/pricing.ts`) are overlaid as authoritative.

```ts
import { getModelPrice, findModelPrices, priceCall, pricingGeneratedAt } from "@broberg/ai-sdk/pricing";

getModelPrice("deepseek/deepseek-v4-flash");
// → { provider, model, name?, inputPer1M, outputPer1M, unit, region:"cn", source:"curated" }
getModelPrice("anthropic:claude-sonnet-4-6");        // id accepts "/" , ":" , or a bare basename
findModelPrices({ region: "eu", maxInputPer1M: 1 }); // cheap EU models
priceCall("anthropic:claude-sonnet-4-6", 1_000_000, 1_000_000); // → 18 (USD)
pricingGeneratedAt();                                 // inventory snapshot ISO ts → flag staleness
```

`source` is `"curated"` (authoritative hand-maintained) or `"inventory"` (from the
monthly inventory refresh). Prices are as-of `pricingGeneratedAt()` — if it's stale
(>~35 days), surface that in your UI. `listModelPrices()` returns the whole set.

---

## 6. Cost precision & budget persistence

- **Token-based calls are metered exactly** from the pricing table.
- **OpenRouter cost is ground-truth.** The openrouter adapter sends
  `usage:{include:true}` and uses OpenRouter's returned `usage.cost` (USD) as
  `costUsd`, falling back to the pricing table only if absent — so openrouter
  routes (primary *or* fallback) never log `$0` for an unpriced model.
- **fal.ai images** use a per-image USD **estimate** per model
  (`config.pricePerImage` overrides) since fal returns no price.
- **Gemini images** — `ai.image({ override:{ provider:"gemini", model:"gemini-3-pro-image-preview", transport:"http" } })`
  returns the inline image as a `data:<mime>;base64,…` URL (Gemini sends bytes, not
  a hosted URL); priced per image ($0.039 for nano-banana models, `pricePerImage` overrides).
  **Use it for series consistency and editing** (F033.2): `gemini-2.5-flash-image` keeps a character or style
  steady across a set of images and edits an image from a prompt — the route contentpush uses for that.
  Live-checked 2026-11-29: a PNG data URL back, $0.039 booked, `usage.region` `"us"` (brand visuals only).
- **Recraft V4.1 via OpenRouter** (F033.1) — `ai.image({ override:{ provider:"openrouter", model:"recraft/recraft-v4.1", transport:"http" } })`
  for brand illustrations, or `model:"recraft/recraft-v4.1-vector"` for scalable
  **SVG logo** output. **Vector takes only five sizes** (measured 2026-10-21): `1024x1024`, `1344x768`,
  `768x1344`, `1152x896`, `896x1152` — there is **no 21:9**; any other `width`×`height` is refused before
  the call with that list (F033.4). The raster model's sizes are not measured and are not checked. OpenRouter's unified Image API (`POST /images`, distinct from
  `/chat/completions`) returns base64 image data (`data[].b64_json`, `data[].media_type`
  for SVG) plus ground-truth `usage.cost` (raster $0.035/img, vector $0.08/img,
  falls back to a local estimate if the response omits it). **US-hosted — brand
  visuals only**, no personal data/faces (those stay on the BFL EU-portrait path,
  §above). No new secret: reuses `OPENROUTER_API_KEY`.
- **Whisper** is per-minute: pass `durationSec` to `ai.transcribe` and it prices
  `(durationSec/60) × $0.006`. Omit it → `costUsd 0` (the API returns no duration).
- **EU speech-to-text (GDPR).** Two EU-resident options behind `ai.transcribe`:
  **Voxtral** (mistral, auto-detect — it rejects forced `language:'da'`) and **Azure
  da-DK** (F029, `override:{provider:"azure"}`) — Azure forces `da-DK` via fast
  transcription on a regional EU host (`{region}.api.cognitive.microsoft.com`),
  reusing `AZURE_SPEECH_KEY` + `AZURE_SPEECH_REGION`; cost is per audio-minute from
  the response's real duration. Azure transcribes Danish prose cleanly; brand/jargon
  terms can be passed as `phrases` (sent as Azure's `phraseList`, F029.3) — **but measured 2026-11-29 it did not
  change the transcript**: "cardmem" stayed "carteen" (da-DK, biasing weight 1.5/5/10/20) and "cardamom" (en-US, weight 5),
  identical to the run without phrases. The field is accepted and sent; treat it as best-effort, not a guarantee.
- **Persistent / shared budget.** By default `BudgetGuard`'s rolling total is
  in-memory (per `createAI` instance). For a budget that survives restarts and is
  shared across processes/instances, pass a persistent store:

  ```ts
  import { createAI, sqliteBudgetStore } from "@broberg/ai-sdk";
  const ai = createAI({
    budget: { rollingUsd: 20, store: sqliteBudgetStore({ dbPath: "./ai-budget.db", key: "2026-06-02" }) },
  });
  ```

  `sqliteBudgetStore` needs Bun (like `sqliteSink`). On Node, implement the
  `BudgetStore` interface (`getSpent` / `addSpent`) yourself to back it with
  redis, Postgres, or any shared store.

*(Resolved across v0.1.2 → v0.2.0: `CallOptions.fallback` executes a real failover
chain (§4); fal per-image cost; Whisper per-minute cost; pluggable persistent
budget store. v0.3.0: `ai.chatStream` streaming (all chat providers) + tool-loop
threading (F008); `responseFormat:"json"` (F009); OpenRouter ground-truth cost (F010).
v0.3.1: anthropic tool_use/tool_result threading. v0.4.0: per-call attribution
`labels` for multi-tenant cost (F011). v0.4.1: dated model-id pricing (F012).
v0.5.0: Gemini image generation (F013). v0.5.1: gemini-direct $0-cost fix (F012-class).
v0.6.0: `ai.video` native video vision (F019) + official Mistral provider + prices (F015).
v0.7.0: `ai.ocr` (per-page) + `ai.moderate` (per-token) via Mistral (F016.2 + F016.4).
v0.8.0: `ai.podcast` (multi-voice episode) + `ai.tts` (single voice) via ElevenLabs, named Danish voices (F020).
v0.9.0: Mistral embeddings + Voxtral transcribe + `ai.batch.*` (50% async); monthly model-research GHA + inventory enrichment (F016/F014/F017).
v0.9.1: DeepSeek V4 pricing via OpenRouter — `deepseek/deepseek-v4-pro` ($0.435/$0.87) + `deepseek-v4-flash` ($0.098/$0.197), official permanent prices. CN-hosted (non-GDPR); cheap fleet-background route.
v0.10.0: `ai.trainStyle` (fal LoRA style-training) + `ai.image` loras/lora — train a reusable brand-style LoRA, generate in that style every time (F021).
v0.10.1: `ai.trainStyle` robustness (F021) — defensive trained-file extraction (any field/wrapper, *.safetensors fallback), non-OK queue-result errors surfaced, and the raw fal response included in a shape-mismatch error so a failed run is never wasted.
v0.10.2: `ai.trainStyle` LIVE-VERIFIED (F021) — fal rejects data: URIs ("URL too long"), so the SDK now uploads the zip to fal storage and passes the file_url. Full pipeline proven on a real run: train → loraUrl, then ai.image({lora}) → image.
v0.10.3: `ai.image({ retryOnBlack:true })` (F021.4) — re-roll once when fal's NSFW checker false-positives and returns a black image (has_nsfw_concepts). Raised by the sa pilot.
v0.10.4: FIX — a top-level `system` was silently dropped when `messages` was also supplied (it now prepends, unless the caller already leads with a system message). Affected every consumer passing both. Caught by cms.
v0.10.5: FIX — chat coerces array/non-string `message.content` (reasoning/multimodal models) to a string (no more `text.replace is not a function`); `ai.vision` + `ai.video` gain a `system?` field for strong instruction-following (a JSON critic, etc.). Caught by cms.
v0.11.0: Model Availability Harness (F022) — a runtime safety-net so a suspended/removed model never reaches a user as a raw provider error (triggered by Anthropic's 2026-06-12 global Fable 5 / Mythos 5 suspension). `resolveModel(requested, { fallback?, throwIfUnavailable? })` → `{ ok, model, requested, fellBack, status, reason }` (synchronous, zero-I/O — safe on a per-spawn hot path), `listModels({ provider? })` → `[{ id, alias?, provider, available, status, note?, source }]` (shared status read for UI pickers to grey out dead tiers), `refreshAvailability()` (async, TTL-cached Anthropic `GET /v1/models` to catch overnight changes), and `ModelUnavailableError`. One curated registry (offline-safe defaults, Fable/Mythos seeded suspended) feeds both consumers. Opt-in client wiring: `availability:{ autoResolve, fallback }` transparently swaps a suspended primary before dispatch (default off → byte-identical).
v0.12.0: Browser-clean subpath `@broberg/ai-sdk/registry` (F022.5) — `import { listModels, resolveModel, ModelUnavailableError } from "@broberg/ai-sdk/registry"`. The root entry transitively pulls `bun:sqlite` + `node:zlib`, so importing the availability read from the root barrel hard-fails in a Vite/Rollup browser build. This subpath carries ONLY the synchronous zero-I/O read+resolve (no native deps) so UI pickers can import it directly (true zero-fetch). Same registry as the root → no drift; `refreshAvailability` stays root-only (server-side). Caught by cardmem (build-verified).
v0.13.0: Policy — `cheap` tier no longer routes through `claude -p` (retired fleet-wide); it now defaults to **mistral-small-latest** over HTTP (cheapest-that's-good-enough, EU/Paris-hosted → GDPR-safe even for personal data by default). The `claude -p` subprocess transport still exists for explicit `override:{ transport:"subprocess" }` but is no longer a default route. Reflects Christian's policy: Anthropic/Claude is what we build/code with (Claude Code), not the reflexive API default; for cost-sensitive cloud-API workloads, start with the cheapest model that's good enough. Quality tiers (`smart`/`powerful`) still resolve to Claude. Other tiers unchanged.
v0.13.1: Gemini image-gen pricing — added **gemini-3.1-flash-image** ($0.067/image at 1K, official Google pricing) + GA **gemini-3-pro-image** ($0.134/image). FIX: `gemini-3-pro-image-preview` was priced at $0.039 (the flash price) — corrected to $0.134; consumers using the Gemini *pro* image model were under-reporting its cost ~3.4×. Per-image prices are the standard-tier 1K/1024px figure (Google charges more at 2K/4K). Not affected: ai-sdk never used the deprecated Imagen 4 endpoints (discontinued 2026-08-17) — our image path uses generateContent, the model family Google migrates toward.)*
v0.14.0: `ai.image({ finetune })` — **EU-resident** person/portrait generation via Black Forest Labs (F023), consent-only. New `bflAdapter` hard-pinned to `api.eu.bfl.ai` (a face = biometric personal data → GDPR strictest; never the global `api.bfl.ai` US-failover). Set `finetune` (a `finetune_id`) and `finetuneStrength?` on `ai.image` → routes to BFL's `flux-pro-1.1-ultra-finetuned`, polls the EU `get_result`, returns an image URL + per-image cost. **Delt flow:** BFL retired finetune-CREATE from its public API (live-verified: `POST /v1/finetune` → 404 on every region while inference paths 422; legacy eu1/us1 hosts TCP-dead), so a subject is trained **once, manually, in `dashboard.bfl.ai`** (`mode=character`, EU region); the SDK automates only the EU generation. fal `ai.trainStyle`/`lora` (style, US) is unchanged. Ship-dark (inert without `BFL_API_KEY`).
v0.17.1: `ai.animate` audio default (F024) — every prompt is appended with a directive for **no generated speech, but ambient sounds matched to the scene** (Christian's preference: generated dialogue is the weak link, esp. non-English; environment sound is wanted). Applies to both the Veo + fal routes; just describe the scene.
v0.17.0: `ai.animate({ image, prompt? })` (F024) — **image-to-video**: turn a still into a short clip. Default route **Veo 3.1 DIRECT via the Gemini API** (`veo-3.1-generate-preview`, same `GEMINI_API_KEY`, no aggregator markup, the path to EU via Vertex later) — submit `:predictLongRunning` → poll the operation → download the bytes (Veo's result URI is auth-gated, so the SDK returns the downloaded `bytes` + `mimeType` alongside `url`). Real per-second cost (Veo 3.1 Standard $0.40/s; Fast $0.10; Lite $0.05). fal stays a pluggable aggregator alternative (Kling/Seedance/fal-Veo) via `override`. Consent-gated, US-hosted (EU route deferred). New `ProviderAdapter.animate?` + `Capability:"animate"`. **Live-verified end-to-end** (portrait→video); the smoke caught two wrong-in-Google's-docs request fields (`bytesBase64Encoded` not `inlineData`; numeric `durationSeconds`) before any spend.
v0.16.0: `bflCredits()` (F023.6) — check the remaining BFL account credit balance for budget-gating: `import { bflCredits } from "@broberg/ai-sdk"` → `{ credits, usd }` (EU-pinned `GET /v1/credits`, 1 credit = $0.01). Standalone export, not on the AiClient facade. BFL has **no pre-flight pricing endpoint** (probed — all 404); the authoritative per-call cost is BFL's submit-response `cost` (already in `usage.costUsd`). A precise client-side estimator was deliberately NOT built — cost is dominated by reference-image input megapixels (depends on each ref's resolution), so a naive formula would mislead; documented published base rates (FLUX.2 max from $0.07 / pro $0.03 / flex $0.05 / klein ~$0.014) + the real per-call cost are the honest answer.
v0.15.0: `ai.image({ referenceImages })` — **EU-resident** person/portrait generation with **NO training step** (F023.5), via BFL **FLUX 2 multi-reference**. Pass 1–8 reference photos (bytes → base64-inlined into the EU call, or URLs) straight into the generate call → a likeness back in one call. Default model **flux-2-max** ($0.25/img); `override:{ model:"flux-2-pro" }` is the easy ~half-price switch ($0.12/img, near-identical likeness — verified live on a real face). New optional `seed` / `outputFormat` / `safetyTolerance` honored by the BFL route. `usage.costUsd` is the **real billed cost** BFL returns (credits × $0.01), not an estimate. EU-pinned + consent-only like F023; full chain proven end-to-end through `createAI()` (EU submit → `api.eu2` poll → `delivery.eu2`). This supersedes the F023 manual-dashboard step for the common case; `finetune` stays for high-volume single-subject.

---

*Version: `SDK_TAG` (e.g. `@broberg/ai-sdk@0.2.0`). Source: `broberg-ai/ai-sdk`. Model menu: [docs/runbooks/AI-MODELS.md](./runbooks/AI-MODELS.md).*
