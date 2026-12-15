// Core type contract for @broberg/ai-sdk.
// Types + interfaces only — no runtime code lives here. Implementations land in
// their own modules (transports, adapters, capabilities, cost). The shapes that
// later stories reference (Usage, Tool, CostSink, Budget) are defined here so the
// whole tree compiles against one contract.

// Region is the one shape defined outside this file: its VALUES are a judgement
// about real-world data residency that belongs next to the table making it, not in
// a pure type module. Re-exported here so a consumer imports it beside Usage.
import type { Region } from "./cost/region.js";
export type { Region };

// ── Transport + routing ────────────────────────────────────────────────────

/** How a call reaches the model. `http` = provider REST API; `subprocess` = local
 *  `claude -p` CLI (Max plan, costUsd 0). */
export type Transport = "http" | "subprocess";

/** Named capability tier. Resolves to a (provider, model, transport) triple via
 *  the tier map, overridable per call. */
export type Tier =
  | "fast"
  | "smart"
  | "powerful"
  | "cheap"
  | "vision"
  | "video"
  | "embedding";

/** The concrete routing target a Tier (or a per-call override) resolves to. */
export interface TierSpec {
  provider: string;
  model: string;
  transport: Transport;
}

/** High-level capability a call exercises. Mirrors the capability layer (F5). */
export type Capability =
  | "chat"
  | "vision"
  | "video"
  | "translate"
  | "image"
  | "animate"
  | "embedding"
  | "transcribe"
  | "ocr"
  | "moderation"
  | "podcast"
  | "tts"
  | "trainStyle"
  | "mockup"
  | "design"
  | "extract"
  | "classify"
  | "rerank"
  | "judge"
  | "search"
  | "vectorize"
  | "live";

// ── Messages + tools ───────────────────────────────────────────────────────

export type Role = "system" | "user" | "assistant" | "tool";

/** A piece of message content. Text everywhere; image parts feed vision. */
export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image"; image: string | Uint8Array; mimeType?: string }
  | { type: "video"; video: string | Uint8Array; mimeType?: string };

export interface Message {
  role: Role;
  content: string | ContentPart[];
  /** Set on assistant messages that called tools. Accepts either spelling of the
   *  arguments field — see ToolCallLike. */
  toolCalls?: ToolCallLike[];
  /** Set on `tool` role messages — which call this result answers. */
  toolCallId?: string;
  /** F049 — Mistral's `prefix`: start the model's reply with this text instead of
   *  asking it to. Only valid on the LAST message, and only when that message is an
   *  `assistant` one; anything else throws rather than being sent, because Mistral
   *  documents no behaviour for it elsewhere.
   *
   *  Mistral's own first-listed use case is Language Adherence, and it pairs with a
   *  system instruction rather than replacing one — they warn that a prefix alone
   *  gives "noisy and unpredictable answers". Measured on this repo's own data: an
   *  explicit language rule in the system prompt already took 5/15 wrong answers to
   *  0/15, and every leak began in the FIRST words ("Tak for din henvendelse"), which
   *  is exactly what a prefix pins.
   *
   *  **The SDK strips the prefix back off the response**, in `chat` and `chatStream`
   *  alike, so a caller never has to. Mistral's own example does
   *  `content[len(prefix):]` by hand; forgetting it puts "Here is the answer in
   *  Norwegian:" at the top of a real customer's email — a defect that reads as
   *  formatting rather than as a bug. */
  prefix?: boolean;
}

/** SDK-level tool definition. Adapters convert this to each provider's format
 *  (F4.5). `parameters` is a JSON Schema object. */
export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** A model's request to invoke a tool, normalized across providers (F4.5).
 *  This is what we EMIT — `arguments` is always present on a ToolCall we return. */
export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

/** What we ACCEPT when a tool call is handed BACK to us in a message history.
 *
 *  F043. `@broberg/chat` spells the same field `args`, consistently across its
 *  ModelEvent / ChatFrame / ChatTool.run. Two packages describing the same thing
 *  with two names cost cms a production outage: a rename living in a workaround was
 *  deleted along with the workaround, and the next call failed with
 *  `messages.1.toolCalls.0.arguments — Required`.
 *
 *  So we read both and keep emitting `arguments`. Accepting is cheap and cannot
 *  break anyone; renaming would have broken a consumer who adopted the same day, and
 *  asking every consumer that bridges the two packages to remember a translation is
 *  how this happens again. Precedence is `arguments` when both are set. */
export type ToolCallLike = {
  id: string;
  name: string;
  arguments?: Record<string, unknown>;
  args?: Record<string, unknown>;
};


// ── Usage + cost ───────────────────────────────────────────────────────────

/** Per-call usage. Fields mirror the upmetrics `agent_runs` schema 1:1 so the
 *  upmetricsSink (F3.7) forwards without re-mapping. `costUsd` is 0 for
 *  subprocess (Max plan); `subprocess:true` lets dashboards split free vs paid. */
export interface Usage {
  provider: string;
  /** The model we ASKED for — the pricing key and the stable grouping. */
  model: string;
  /** F077.3 — true when `model` was a floating "-latest" alias the caller chose
   *  without allowFloating: the provider can move it to another model and price. */
  floating?: boolean;
  /** F071.2 — the model that ANSWERED, as the provider reported it. Differs from `model`
   *  when an alias like "mistral-large-latest" resolves to a dated model; that is how a
   *  silent overnight move becomes visible. Unset when the provider does not say. */
  servedModel?: string;
  tier?: Tier;
  /** Data-residency of the endpoint that ACTUALLY answered (F042). Derived from the
   *  host/region the request used, not from the provider's name — vertex, azure and
   *  bfl are EU by default but a consumer can point them elsewhere.
   *
   *  **Only `"eu"` is a positive residency claim.** `"unknown"` means we cannot say
   *  (an aggregator picked its own upstream, or the region string is one we do not
   *  recognise) — it is NOT a synonym for safe, so `region !== "us"` is not an EU check. */
  region: Region;
  transport: Transport;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
  /** How `costUsd` was arrived at (F050). Absent means the same as `"computed"`;
   *  it is optional only so that adding it could not break a consumer building a
   *  Usage by hand.
   *
   *  - `"reported"` — the PROVIDER told us what the call cost (BFL returns credits).
   *  - `"computed"` — a price table rate × a quantity we actually measured (tokens).
   *  - `"estimated"` — a quantity or a rate was ASSUMED. A video call with no
   *    `durationSec` is billed at {@link DEFAULT_CLIP_SEC} seconds regardless of the
   *    clip that came back, and fal's per-image rates are fal's own estimates.
   *  - `"unpriced"` — we have NO price for this model, so `costUsd` is 0 because we
   *    could not answer, not because the call was free. Those two were the same
   *    number, and the free one is much rarer than the unknown one.
   *
   *  This is a DATA field on purpose. upmetrics distinguishes reported / computed /
   *  unpriced / untokened, and it reads fields — a JSDoc note saying "this one is a
   *  guess" never reaches it, so an assumed number arrived there indistinguishable
   *  from a measured one. super did exactly that and passed it on as measured. */
  costBasis?: "reported" | "computed" | "estimated" | "unpriced";
  toolCalls?: { name: string; count: number; errorCount?: number }[];
  latencyMs: number;
  capability: Capability;
  purpose?: string;
  /** Consumer-defined attribution dimensions (e.g. {tenantId}) for per-tenant
   *  cost breakdown — the sink forwards these (F011). */
  labels?: Record<string, string>;
  ts: string;
  subprocess?: true;
  /** F016.1 — true when `costUsd` is a BATCH price (the provider's async tier, Mistral: 50 % of
   *  the live rate), so a dashboard can tell a half-price row from a full-price one. */
  batch?: true;
}

/** A cost reporter. Fans `Usage` out to Upmetrics / Discord / sqlite / etc.
 *  Implementations must never throw into the caller (F3.3). */
export interface CostSink {
  record(usage: Usage): void | Promise<void>;
  /** F071.1 — optional: a FAILED call attempt (no cost). Sinks that sum spend (sqlite,
   *  budget, your own) may ignore it; leaving it out means they never see failures. */
  recordFailure?(failure: import("./cost/failure.js").CallFailure): void | Promise<void>;
}

/** Backing store for a BudgetGuard's rolling total. Default is in-memory
 *  (per createAI instance). A persistent store (e.g. sqliteBudgetStore) makes
 *  the rolling budget survive restarts + shared across processes (F7.1). */
export interface BudgetStore {
  getSpent(): number | Promise<number>;
  addSpent(usd: number): void | Promise<void>;
}

/** Pre-flight budget ceilings, enforced before a call fires (F3.2). */
export interface BudgetConfig {
  /** Reject a single call whose estimated cost exceeds this many USD. */
  perCallUsd?: number;
  /** Reject once cumulative spend exceeds this many USD. */
  rollingUsd?: number;
  /** Where the rolling total lives. Omit for in-memory (per instance). */
  store?: BudgetStore;
}

// ── Provider adapter contract ──────────────────────────────────────────────

/** Per-call options shared by every capability: which tier, optional routing
 *  override, optional fallback chain, and a free-text purpose for cost reports. */
export interface CallOptions {
  tier?: Tier;
  /** Override any part of the resolved TierSpec for this call only. */
  override?: Partial<TierSpec>;
  /** Ordered fallbacks tried if the primary route errors (inventory finding:
   *  cms/trail/sanne/xrt81 all hand-roll this — make it first-class). */
  fallback?: (Tier | TierSpec)[];
  purpose?: string;
  /** Consumer-defined attribution dimensions (e.g. {tenantId}) carried onto
   *  Usage and forwarded by the cost sink for per-tenant cost breakdown (F011). */
  labels?: Record<string, string>;
}

export interface ChatRequest {
  messages: Message[];
  spec: TierSpec;
  /** F090 — abort the provider request (timeoutMs / caller signal combined). */
  signal?: AbortSignal;
  tools?: Tool[];
  maxTokens?: number;
  /** F039 — Mistral prompt caching. A stable application-level id for "the same
   *  conversation" (a conversation id, a session id). Requests sharing a prefix AND
   *  this key reuse the cached prefix at 10% of the input rate. Not auto-generated:
   *  only the caller knows what "the same conversation" means, and an SDK-invented
   *  key would either collide across tenants or never hit.
   *
   *  BIND IT TO THE TENANT, not only to the conversation. This key IS a shared-prefix
   *  identity: two callers passing the same key can be served each other's cached
   *  prefix. So two tenants with identical transcripts must still get DIFFERENT keys
   *  — derive it from (tenant, conversation), never from the conversation alone.
   *  (components' requirement while building @broberg/chat, 2026-08-27, where two
   *  knowledge bases are written for readers with different permissions.) */
  promptCacheKey?: string;
  /** F039.2 — prompt caching is ON by default where the provider supports it.
   *  Set false to opt out (e.g. a one-shot call whose prefix will never repeat).
   *  Off has no cost benefit and no penalty; a cache MISS was measured to cost
   *  exactly the same as a call with no key at all. */
  promptCache?: boolean;
  temperature?: number;
  /** F074.3 — Mistral's `reasoning_effort`. Undefined = the SDK's default: "none" for
   *  models that think by default (Large 4), nothing for the rest. */
  reasoningEffort?: "none" | "low" | "medium" | "high";
  /** "json" → request JSON-object output where the provider supports it (F009). */
  responseFormat?: "json" | "text";
}

export interface ChatResult {
  text: string;
  toolCalls?: ToolCall[];
  /** F110 — the model's thinking, when the provider returns it separately (`reasoning_content`, e.g. Embla).
   *  Never part of `text`. Absent = the provider did not return it. */
  reasoning?: string;
  usage: Usage;
}

/** A single event from `ai.chatStream` / `adapter.chatStream` (F8). A streamed
 *  turn yields `text`/`tool_call` events as they arrive, one `usage` event when
 *  the provider reports totals, and a terminal `finish` (or `error`). Tool calls
 *  are emitted COMPLETE — accumulated across wire fragments, never partial. */
export type ChatStreamEvent =
  | { type: "text"; delta: string }
  | { type: "tool_call"; id: string; name: string; args: Record<string, unknown> }
  | { type: "usage"; costUsd: number; model: string; usage: Usage }
  | { type: "finish"; reason: "end_turn" | "tool_calls" | "length" | "stop" }
  | { type: "error"; message: string; status?: number };

/** A trained LoRA to merge at inference time (F021). */
export interface LoraWeight {
  /** URL (or fal path) to the LoRA weights. */
  path: string;
  /** Scales the LoRA before merging (default 1). */
  scale?: number;
}

export interface ImageRequest {
  prompt: string;
  spec: TierSpec;
  width?: number;
  height?: number;
  /** LoRAs to merge at inference (F021) — e.g. a trained brand/style LoRA. */
  loras?: LoraWeight[];
  /** F023 — a BFL finetune id (a subject trained in the BFL dashboard). Routes to the
   *  EU-resident BFL finetuned-portrait endpoint. */
  finetune?: string;
  /** F023 — how strongly the finetune is applied (BFL finetune_strength, ~0–2). */
  finetuneStrength?: number;
  /** F023.5 — 1–8 reference photos of a subject (URL or raw bytes). Routes to the
   *  EU-resident BFL FLUX 2 multi-reference endpoint — generate a likeness with NO
   *  training step. Bytes are base64-inlined into the EU call (no cross-region fetch). */
  referenceImages?: (string | Uint8Array)[];
  /** F023.5 — fixed seed for reproducible output (BFL). */
  seed?: number;
  /** F023.5 — output container (BFL FLUX 2): "jpeg" | "png" | "webp". Default jpeg. */
  outputFormat?: "jpeg" | "png" | "webp";
  /** F023.5 — BFL content-moderation strictness, 0 (strict) … 6 (lax). Default 2. */
  safetyTolerance?: number;
  /** F021.4 — re-roll once with a fresh seed if fal's safety-checker false-positives
   *  and returns a black image (has_nsfw_concepts). fal only. */
  retryOnBlack?: boolean;
  /** F035.1 — provider-specific knobs shallow-merged into the request body (fal only:
   *  negative_prompt, guidance_scale, style, num_images …). Wins over the named fields. */
  extra?: Record<string, unknown>;
}

export interface ImageResult {
  url: string;
  usage: Usage;
}

/** Image-to-video generation (F024) — animate a still into a short clip. */
export interface AnimateRequest {
  /** Input image: a URL (passed through) or raw bytes. Where bytes are uploaded is
   *  the ADAPTER's business — fal uses fal storage, the Gemini/Veo default inlines
   *  them — so do not read a storage provider out of this field. Omit it for
   *  text→video (F079.2) — only bfl/flux-3-video supports that. */
  image?: string | Uint8Array;
  /** Motion/scene prompt, e.g. "the subject turns and smiles". */
  prompt?: string;
  /** Clip length in seconds (provider-dependent; Veo ≤ 8s). */
  durationSec?: number;
  /** e.g. "720p" / "1080p" (provider-dependent). */
  resolution?: string;
  /** F079.6 — false = a clip with NO audio track. Only routes that can switch audio
   *  off accept it (bfl/flux-3-video); the others refuse rather than ship sound. */
  audio?: boolean;
  spec: TierSpec;
}

export interface AnimateResult {
  /** URL to the generated video. For fal this is a public hosted URL; for the
   *  Gemini/Veo route it is Google's file URI (needs the API key to fetch — the
   *  bytes are also returned below, already downloaded). */
  url: string;
  /** The downloaded video bytes — set by providers whose result URL is auth-gated
   *  or short-lived (Gemini/Veo). Absent for providers that return a public URL (fal). */
  bytes?: Uint8Array;
  /** MIME type of `bytes` (e.g. "video/mp4"). */
  mimeType?: string;
  usage: Usage;
}

/** Style/brand LoRA training (F021) — fal fal-ai/flux-lora-fast-training. */
export interface TrainStyleRequest {
  /** A hosted archive URL, or an array of image URLs the SDK zips in-memory. */
  images: string | string[];
  spec: TierSpec;
  /** Style LoRA (disables captioning/masks). Default true. */
  isStyle?: boolean;
  triggerWord?: string;
  /** Training steps (~1000 typical). */
  steps?: number;
  createMasks?: boolean;
}

export interface TrainStyleResult {
  /** URL to the trained LoRA weights — pass to ai.image({ lora }). */
  loraUrl: string;
  /** URL to the training config file. */
  configUrl: string;
  usage: Usage;
}

export interface EmbeddingRequest {
  input: string[];
  spec: TierSpec;
}

export interface EmbeddingResult {
  vectors: number[][];
  usage: Usage;
  /** F095 — the model that made these vectors (= usage.model). Store it next to each
   *  vector: two models' vectors cannot be compared, so a model change means re-indexing. */
  model?: string;
  /** F095 — vector length (e.g. 1024 for bge-m3). Set by the client on every route. */
  dimensions?: number;
}

/** Timestamp granularity a caller can request from `ai.transcribe` (F036). */
export type TimestampGranularity = "word" | "segment";
/** A single word with its start/end offset in seconds. */
export interface WordTimestamp {
  word: string;
  start: number;
  end: number;
}
/** A phrase/sentence segment with its start/end offset in seconds. */
export interface SegmentTimestamp {
  text: string;
  start: number;
  end: number;
}

/** F102 — one consumer-owned fix applied to a transcript AFTER the provider answered. */
export interface TranscriptCorrection {
  /** What the provider wrote (one spelling or several). Whole word, case-insensitive. */
  from: string | string[];
  /** What it should say, exactly as written here. */
  to: string;
}

export interface TranscribeRequest {
  /** Raw audio bytes (the client resolves a URL to bytes before calling). */
  audio: Uint8Array;
  language?: string;
  /** Audio length in seconds — enables per-minute cost (Whisper). Omit → cost 0. */
  durationSec?: number;
  /** Bias recognition toward these brand/jargon terms (Azure phraseList, F029.3).
   *  BEST-EFFORT: measured 2026-11-29 it did NOT change the transcript on da-DK (weights 1.5–20)
   *  or en-US — the field is sent and accepted, the effect is unproven. Providers without
   *  biasing support (Voxtral/Whisper) ignore it. */
  phrases?: string[];
  /** Request timestamps (F036). The client normalizes the input to this array.
   *  Adapters without timestamp support ignore it (result omits words/segments). */
  timestamps?: TimestampGranularity[];
  spec: TierSpec;
}

/** F086.1 — what `ai.transcribeStream` yields. Deltas are append-only (never correct earlier
 *  text); `done` carries the whole text and the billed usage; an `error` ends the stream. */
export type TranscribeStreamEvent =
  | { type: "delta"; text: string }
  /** F105.1 — Azure only: the speaker is still mid-phrase and this is the CURRENT best reading of it.
   *  Each `partial` REPLACES the previous one (it is volatile and may change); the same words arrive
   *  for good as a `delta` once the phrase is final. Consumers that only want settled text ignore it. */
  | { type: "partial"; text: string }
  | { type: "done"; text: string; usage: Usage; language?: string }
  | { type: "error"; message: string; code?: string };

export interface TranscribeStreamRequest {
  /** Raw PCM s16le mono, arriving over time (e.g. a microphone). */
  audio: AsyncIterable<Uint8Array>;
  /** Sample rate of `audio` in Hz (default 16000). */
  sampleRate?: number;
  /** ISO 639-1 code; omit to let the model detect the language. */
  language?: string;
  /** Trade latency for accuracy: Mistral accepts 80–1200 in steps of 80, or 2400. */
  delayMs?: number;
  /** Bias toward these terms (Mistral context_bias). */
  phrases?: string[];
  /** Give up (error event) after this long without a server message at connect or after the
   *  audio ended. Default 30000. */
  timeoutMs?: number;
  signal?: AbortSignal;
  spec: TierSpec;
}

/** F104.1 — what `ai.ttsStream` yields: audio as it arrives, then one `done`, or an `error` that ends it. */
export type TtsStreamEvent =
  | { type: "audio"; chunk: Uint8Array }
  | { type: "done"; usage: Usage; format: string; mimeType: string; bytes: number }
  | { type: "error"; message: string };

export interface TranscribeResult {
  text: string;
  /** Word-level timing — present only when "word" timestamps were requested. */
  words?: WordTimestamp[];
  /** Segment (phrase/sentence) timing — present when any timestamps were requested. */
  segments?: SegmentTimestamp[];
  /** F102 — present ONLY when a `corrections` entry changed the text: how many times each
   *  `to` was written. Lets a changed transcript be read back afterwards. */
  correctionsApplied?: { to: string; count: number }[];
  usage: Usage;
}

// OCR (F016.2) — document/image → structured text, billed per page.
export interface OcrRequest {
  /** A URL, data-URL, or raw bytes of the document/image. */
  document: string | Uint8Array;
  mimeType?: string;
  spec: TierSpec;
}
export interface OcrPage {
  index: number;
  markdown: string;
}
export interface OcrResult {
  pages: OcrPage[];
  usage: Usage;
}

// Moderation (F016.4) — classify text against safety categories, billed per token.
export interface ModerationRequest {
  input: string[];
  spec: TierSpec;
}
export interface ModerationItem {
  /** True if any category tripped. */
  flagged: boolean;
  categories: Record<string, boolean>;
  categoryScores: Record<string, number>;
}
export interface ModerationResult {
  results: ModerationItem[];
  usage: Usage;
}

// Judge (F066) — TypeSafe's "System One" model, Jev. It does NOT generate text: it
// answers typed questions about a piece of content with CALIBRATED probabilities.
// Three question types, sent together in one call (that is the cheap way to use it):
//   noul   — yes/no → the probability that the answer is yes
//   choice — pick one of a closed set → the pick, a probability per option, confidence
//   score  — rate against ordered described levels → a value that may fall between
//            levels, a probability per level, confidence
// US-hosted (TypeSafe's privacy policy, read 2026-10-01). NOT for personal data.
/** TypeSafe's EntryType: plain text OR JSON structure. Instructions, choice option
 *  descriptions, score levels and noul criteria all accept it — and TypeSafe's own
 *  headline patterns (walking a taxonomy, a JSON rubric that sharpens the boundary
 *  between options) depend on it. Measured live 2026-10-01: structured instructions and
 *  object-valued choice options → 200. */
export type JudgeEntry = string | null | unknown[] | { [key: string]: unknown };
export type JudgeQuestion =
  /** `criteria` is an OBJECT with `true`/`false`, not a string — measured live: a string
   *  is a 422 from TypeSafe. The first version of this type had it as a string, which
   *  let through exactly the shape the server refuses. */
  | { type: "noul"; instructions: JudgeEntry; criteria?: { true?: JudgeEntry; false?: JudgeEntry } }
  | { type: "choice"; instructions: JudgeEntry; criteria: Record<string, JudgeEntry> }
  | { type: "score"; instructions: JudgeEntry; criteria: JudgeEntry[] };

export interface JudgeNoulAnswer {
  type: "noul";
  /** Probability 0–1 that the answer is yes. */
  noul: number;
}
export interface JudgeChoiceAnswer {
  type: "choice";
  /** The key of the most probable option. ALWAYS one of yours — Jev cannot answer
   *  "none of these". Read `confidence` to decide whether to act on it. */
  choice: string;
  probabilities: Record<string, number>;
  /** How peaked the distribution is, 0–1. NOT the same as the winning probability. */
  confidence: number;
}
export interface JudgeScoreAnswer {
  type: "score";
  /** Probability-weighted level; can fall BETWEEN levels (1.5). */
  score: number;
  probabilities: Record<string, number>;
  /** Level number → the level as you DESCRIBED it. If you passed structured levels,
   *  the legend echoes structure, not text — measured live: {"0":{"level":"minor"}}. */
  legend: Record<string, JudgeEntry>;
  confidence: number;
}
export type JudgeAnswer = JudgeNoulAnswer | JudgeChoiceAnswer | JudgeScoreAnswer;

export interface JudgeRequest {
  state: string | string[] | Record<string, unknown>;
  questions: Record<string, JudgeQuestion>;
  /** F103.3 — images the judge should LOOK at, as https URLs that the provider fetches. Only
   *  Microsoft-Decision-1.1 reads them; every other route throws rather than judging without
   *  the picture. */
  images?: string[];
  /** F103.3 — fetch each image URL first (a 1 KB ranged GET) and refuse a dead or non-image URL.
   *  Default true: measured 2026-11-30 that Azure answers a judge call with an unreachable or
   *  non-image URL WITHOUT an error, simply without having seen the picture. */
  verifyImages?: boolean;
  spec: TierSpec;
}
export interface JudgeResult {
  answers: Record<string, JudgeAnswer>;
  usage: Usage;
}

// Vectorize (F070) — raster image → SVG. Recraft.
export interface VectorizeRequest {
  /** URL (passed through), data: URL, or raw bytes. PNG/JPG/WEBP, sides 256–4096 px. */
  image: string | Uint8Array;
  /** Recraft's shape_stacking: "hierarchical" (default) or "cut_out". */
  shapeStacking?: "hierarchical" | "cut_out";
  spec: TierSpec;
}
export interface VectorizeResult {
  /** The SVG document itself — already downloaded; Recraft's own link expires in ~24 h. */
  svg: string;
  usage: Usage;
}

// Podcast / multi-voice dialogue (F020) — a manuscript of speaker turns → one
// finished multi-voice audio episode. ElevenLabs Text-to-Dialogue, billed per char.
export interface DialogueTurn {
  text: string;
  voiceId: string;
}
export interface DialogueRequest {
  inputs: DialogueTurn[];
  /** F051.4 — the pronunciation dictionary, applied to EACH line. cms measured the
   *  gap: a two-host podcast could not get a dictionary at all, so "broberg.ai" was
   *  said wrong in every episode — they could fix the sponsor read and the host's
   *  hand-off (both `ai.tts`) and not the conversation, which is 95% of the audio. */
  pronunciations?: Pronunciation[];
  /** Output container, e.g. "mp3" (default). */
  format?: string;
  spec: TierSpec;
}
export interface PodcastResult {
  /** Episode audio bytes. */
  audio: Uint8Array;
  mimeType: string;
  /** F055 — per-word timings, present only when `wordTimings` was asked for AND the
   *  route produces them. Its ABSENCE says "not available here"; an empty `words` array
   *  would say "the text had no words", which is a different claim.
   *
   *  `sourceStart`/`sourceEnd` index the ORIGINAL text you passed, not the SSML we sent
   *  — Azure reports only audio time, so the link back to the manuscript is derived
   *  here. `unaligned` names any spoken word that could not be placed. */
  wordTimings?: AlignedWordTimings;
  /** F055.4 — the EXACT markup we sent the provider, verbatim, not rebuilt.
   *
   *  Why it exists: the text you passed is not what was spoken. A pronunciation
   *  dictionary rewrites it, so `text` is a RETELLING of the audio — and without this
   *  field a consumer cannot check our retelling any more than we could check theirs.
   *  cms filed exactly that (11 September 2026) while we were asking them for markup
   *  only we could produce.
   *
   *  UNDEFINED when the route builds no markup (ElevenLabs routes by voice, not SSML).
   *  An empty string would say "we sent empty markup", which is a different claim. */
  ssml?: string;
  usage: Usage;
}

// Single-voice TTS (F020.4) — text → audio in one voice. ElevenLabs or Azure (F026).
import type { Pronunciation } from "./providers/pronunciation.js";
import type { AlignedWordTimings } from "./providers/word-timings.js";
export type { Pronunciation } from "./providers/pronunciation.js";

/** F104.1 — a `tts` request without word timings (those need the batch route), abortable. */
export type TtsStreamRequest = Omit<TtsRequest, "wordTimings"> & { signal?: AbortSignal };

/** F107.1 — a function the live model may call. `parameters` is an OpenAPI-style schema object. */
export interface LiveTool {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
  /** F107.3 — the model keeps talking while this tool runs (Gemini Live `behavior: NON_BLOCKING`). */
  nonBlocking?: boolean;
}

/** F107.3 — how a NON-blocking tool's result is delivered: interrupt what the model says, wait until it is idle,
 *  or add it silently to the context. */
export type LiveToolScheduling = "interrupt" | "when_idle" | "silent";

/** F107.1 — what an `ai.live` session yields. `error` and `done` both end it. */
export type LiveEvent =
  | { type: "audio"; chunk: Uint8Array; sampleRate: number }
  | { type: "inputTranscript"; text: string }
  | { type: "outputTranscript"; text: string }
  | { type: "toolCall"; id: string; name: string; args: Record<string, unknown> }
  | { type: "interrupted" }
  | { type: "turnComplete" }
  | { type: "error"; message: string }
  | { type: "done"; usage: Usage };

/** F107.1 — one open speech-to-speech session. All send methods are fire-and-forget; failures arrive as `error`. */
export interface LiveSession {
  events: AsyncIterable<LiveEvent>;
  /** PCM s16le mono 16 kHz, any chunk size. */
  sendAudio(pcm: Uint8Array): void;
  /** turnDetection "manual" only: the user starts / stops speaking. A startTurn while the model talks is a barge-in. */
  startTurn(): void;
  endTurn(): void;
  /** A typed user turn (no audio). */
  sendText(text: string): void;
  sendToolResult(id: string, result: unknown, name?: string, opts?: { scheduling?: LiveToolScheduling }): void;
  /** Ends the session; `done` with usage follows. */
  close(): void;
}

export interface LiveRequest {
  system?: string;
  /** BCP-47, default "da-DK". MEASURED: without it the EU model heard Danish as English. */
  language: string;
  voice?: string;
  tools?: LiveTool[];
  /** Names/words the model should expect (no phrase-boost exists on this API — they go into the system text). */
  hints?: string[];
  turnDetection: "auto" | "manual";
  outputSampleRate: 16000 | 24000;
  /** Vertex region. Must be one the model is published in; a US region must be named explicitly. */
  region?: string;
  /** Close with an error after this long without any server message. */
  idleTimeoutMs: number;
  spec: TierSpec;
}

export interface TtsRequest {
  text: string;
  voiceId: string;
  /** BCP-47 locale (e.g. "da-DK"). Azure uses it for SSML xml:lang; ElevenLabs ignores it. */
  lang?: string;
  /** Provider output-format hint (e.g. an Azure X-Microsoft-OutputFormat); ElevenLabs ignores it. */
  format?: string;
  /** Speaking-rate multiplier (Azure): 1 = normal, 0.9 = 10% slower, 1.1 = faster. ElevenLabs ignores it. */
  rate?: number;
  /** F051 — pronunciation dictionary. A Danish voice says English jargon wrongly:
   *  measured on da-DK, "AI" comes out as the word "aj", "native" as "nativ".
   *
   *  Azure renders these as SSML (`<sub alias>` / `<phoneme alphabet="ipa" ph>`);
   *  ElevenLabs has no SSML and can only apply `alias`. **This is the CONTROLLED DOOR
   *  into SSML** — the substitution happens adapter-side AFTER the text is escaped, so
   *  `text` can never inject markup, and `alias`/`ipa` are escaped too. */
  pronunciations?: Pronunciation[];
  /** F055 — ask for per-word timings so a reader can highlight each word as it is
   *  spoken. Azure only. Absent from the result means "this route does not produce
   *  them", which is a different answer from an empty list.
   *
   *  **This changes the ROUTE, not just the payload.** The real-time endpoint returns
   *  audio only; word boundaries exist solely on Azure's asynchronous batch synthesis
   *  API, so the call becomes submit → poll → fetch. Microsoft quotes 10–20s for half
   *  of all jobs and up to 120s for 95%. Worth it for a pre-generated, cached reading;
   *  wrong for anything a user is waiting on. */
  wordTimings?: boolean;
  spec: TierSpec;
}

// Batch (F016.1) — submit many chat requests for async (≤24h) processing at 50% cost.
export interface BatchRequestItem {
  customId: string;
  prompt: string;
}
export interface BatchJob {
  jobId: string;
  status: string;
  total?: number;
  completed?: number;
}
export interface BatchResultItem {
  customId: string;
  text: string;
  /** F016.1 — what this one request cost, at the provider's batch rate (Mistral: 50 %).
   *  Absent when the provider's result line carried no token counts — then the cost is
   *  UNKNOWN, not zero. */
  usage?: Usage;
}

/** The thin contract every provider implements (F4). A provider need only
 *  support the capabilities it offers — `chat` is the baseline; vision/image/
 *  embedding are optional and absence is a typed capability gap. */
/** F114 — result of a key check. `message` is the provider's own words with the key removed. */
export type KeyCheckResult =
  | { ok: true; provider: string }
  | { ok: false; provider: string; status: number; code: string; message: string };

export interface ProviderAdapter {
  readonly name: string;
  /** Every capability is optional — an adapter implements only what it supports
   *  (e.g. fal does image only). The client guards each call and throws a clear
   *  "provider X does not support Y" when a capability is absent. */
  chat?(req: ChatRequest): Promise<ChatResult>;
  /** Streaming chat (F8). Optional — absence is a typed "no streaming support".
   *  Same request shape as chat; yields ChatStreamEvents as the turn unfolds. */
  chatStream?(req: ChatRequest): AsyncIterable<ChatStreamEvent>;
  /** Dedicated translation engine (F032) — e.g. DeepL. When absent, `ai.translate`
   *  falls back to a chat prompt-contract (the historical default for every
   *  other provider). `to`/`from` are provider-specific: a chat-routed call
   *  accepts free-form names ("Danish"); DeepL requires real codes ("DA"). */
  translate?(req: TranslateRequest): Promise<TranslateResult>;
  /** F114 — check the key this adapter holds with the provider's cheapest authenticated call
   *  (no model needed). Call it through `verifyKey(adapter)`, which never throws. */
  verifyKey?(): Promise<KeyCheckResult>;
  vision?(req: ChatRequest): Promise<ChatResult>;
  image?(req: ImageRequest): Promise<ImageResult>;
  /** Image-to-video generation (F024) — animate a still into a short clip. bfl
   *  (FLUX 3 Video, EU) by default since F092; override for other routes. Name only the DEFAULT
   *  route here — provider-doc-drift.test.ts fails if this and DEFAULT_ANIMATE_SPEC
   *  disagree, because this sentence is the editor tooltip a consumer reads when
   *  deciding which API key to buy. */
  animate?(req: AnimateRequest): Promise<AnimateResult>;
  /** Train a style/brand LoRA from images (F021). fal. */
  trainStyle?(req: TrainStyleRequest): Promise<TrainStyleResult>;
  embedding?(req: EmbeddingRequest): Promise<EmbeddingResult>;
  transcribe?(req: TranscribeRequest): Promise<TranscribeResult>;
  /** F086.1 — live speech-to-text over an open connection (Mistral Voxtral Realtime, EU). */
  transcribeStream?(req: TranscribeStreamRequest): AsyncIterable<TranscribeStreamEvent>;
  ocr?(req: OcrRequest): Promise<OcrResult>;
  moderate?(req: ModerationRequest): Promise<ModerationResult>;
  /** F066 — typed decisions with calibrated probabilities (TypeSafe Jev). */
  judge?(req: JudgeRequest): Promise<JudgeResult>;
  /** F070 — raster image → SVG (Recraft). */
  vectorize?(req: VectorizeRequest): Promise<VectorizeResult>;
  /** Multi-voice dialogue → one audio episode (F020). ElevenLabs. */
  dialogue?(req: DialogueRequest): Promise<PodcastResult>;
  /** Single-voice TTS (F020.4) → audio. ElevenLabs. */
  tts?(req: TtsRequest): Promise<PodcastResult>;
  /** F104.1 — the same synthesis as `tts`, yielded as chunks while the provider is still sending.
   *  Azure only. */
  ttsStream?(req: TtsStreamRequest): AsyncIterable<TtsStreamEvent>;
  /** F107.1 — a bidirectional speech-to-speech session (Gemini Live on Vertex). */
  live?(req: LiveRequest): Promise<LiveSession>;
  /** Batch (F016.1) — async chat-request processing at 50% cost. Mistral. */
  batchSubmit?(req: { items: BatchRequestItem[]; spec: TierSpec }): Promise<BatchJob>;
  batchStatus?(req: { jobId: string; spec: TierSpec }): Promise<BatchJob>;
  batchResults?(req: { jobId: string; spec: TierSpec }): Promise<BatchResultItem[]>;
}

// ── Client config ──────────────────────────────────────────────────────────

// NOTE: AiConfig, the 5 capability inputs (ChatInput…EmbeddingInput) and the
// AiClient facade are defined in ./schema/inputs.ts — Zod schemas are the single
// source of truth and the types are derived via z.infer. They are not duplicated
// here. This file holds the base/wire types those schemas build on.

export interface TranslateResult {
  text: string;
  usage: Usage;
}

/** Dedicated-engine translation request (F032) — used only by adapters that
 *  implement `ProviderAdapter.translate` directly (e.g. DeepL); chat-routed
 *  providers never see this shape, they get a built prompt instead. */
export interface TranslateRequest {
  text: string;
  to: string;
  from?: string;
  spec: TierSpec;
}
