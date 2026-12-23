// Zod is the single source of truth for the public input shapes. The TypeScript
// types are derived via z.infer — no hand-written interface duplicates them.
// The client .parse()s every input at the boundary, so invalid input throws a
// ZodError before any provider work happens.
import { z } from "zod";
import type {
  BudgetStore,
  ProviderAdapter,
  CostSink,
  TranslateResult,
  ChatResult,
  ChatStreamEvent,
  ImageResult,
  AnimateResult,
  TrainStyleResult,
  EmbeddingResult,
  TranscribeResult,
  TranscribeStreamEvent,
  LiveSession,
  TtsStreamEvent,
  OcrResult,
  ModerationResult,
  JudgeResult,
  VectorizeResult,
  PodcastResult,
  BatchRequestItem,
  BatchJob,
  BatchResultItem,
  TierSpec,
} from "../types.js";
import type { Contracts } from "../capabilities/contracts/types.js";

/** Upper bounds on every array the SDK accepts (F082.2, GHSA-mrhx-c7xc-m3w5). zod
 *  4.6.7 stops at the first issue only when an array has a `.max()`; without one,
 *  200k bad elements still produce 200k issues (buddy + cms measured, 24 Oct 2026).
 *  Set far above real use on purpose — the owner asked for cautious limits, so a
 *  bound that rejects a legitimate call is the failure to avoid, not a loose one. */
export const INPUT_LIMITS = {
  messages: 10_000,
  contentParts: 1_000,
  toolCalls: 1_000,
  tools: 1_000,
  fallback: 32,
  loras: 32,
  trainImages: 1_000,
  texts: 10_000,
  phrases: 10_000,
  granularities: 10,
  judgeEntryItems: 1_000,
  stateItems: 10_000,
  scriptLines: 10_000,
  pronunciations: 10_000,
  corrections: 10_000,
} as const;
const L = INPUT_LIMITS;

// ── Reusable sub-schemas ───────────────────────────────────────────────────

export const transportSchema = z.enum(["http", "subprocess"]);

export const tierSchema = z.enum([
  "fast",
  "smart",
  "powerful",
  "cheap",
  "vision",
  "video",
  "embedding",
]);

export const tierSpecSchema = z.object({
  provider: z.string(),
  model: z.string(),
  transport: transportSchema,
});

export const toolSchema = z.object({
  name: z.string(),
  description: z.string(),
  parameters: z.record(z.string(), z.unknown()),
});

// F043.4. `arguments` is ours and canonical; `args` is what @broberg/chat emits.
// The TYPE accepted both from the start — this SCHEMA did not, and chatInputSchema
// runs on every ai.chat()/ai.chatStream(), so the fix never reached a real consumer:
// a message history using `args` still failed with
// "messages.0.toolCalls.0.arguments — Required", verbatim the error we said was fixed.
// The end-to-end test that "proved" it called the adapter directly and skipped
// validation entirely — a test that exercised the one path nobody uses.
//
// Zod also STRIPS unknown keys, so making `arguments` optional alone would have
// silently dropped `args` on the floor. Both keys must be declared, and at least one
// present.
export const toolCallSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    arguments: z.record(z.string(), z.unknown()).optional(),
    args: z.record(z.string(), z.unknown()).optional(),
  })
  .refine((tc) => tc.arguments !== undefined || tc.args !== undefined, {
    message: "tool call needs `arguments` (canonical) or `args` (@broberg/chat's spelling)",
    path: ["arguments"],
  });

export const contentPartSchema = z.union([
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({
    type: z.literal("image"),
    image: z.union([z.string(), z.instanceof(Uint8Array)]),
    mimeType: z.string().optional(),
  }),
]);

export const messageSchema = z.object({
  role: z.enum(["system", "user", "assistant", "tool"]),
  content: z.union([z.string(), z.array(contentPartSchema).max(L.contentParts)]),
  toolCalls: z.array(toolCallSchema).max(L.toolCalls).optional(),
  toolCallId: z.string().optional(),
  /** F049 — see Message.prefix. Position/role validity is enforced in the adapter,
   *  not here: the rule is about a message's place in the ARRAY, which a per-message
   *  schema cannot see. */
  prefix: z.boolean().optional(),
});

/** Per-call options shared by every capability input. */
const callOptions = {
  tier: tierSchema.optional(),
  override: tierSpecSchema.partial().optional(),
  fallback: z.array(z.union([tierSchema, tierSpecSchema])).max(L.fallback).optional(),
  purpose: z.string().optional(),
  /** F077.3 — you MEAN to call a floating "-latest" id (no warning, no strictPinning error). */
  allowFloating: z.boolean().optional(),
  /** Consumer-defined attribution dimensions (e.g. {tenantId}) ridden into the
   *  cost sink for per-tenant/per-customer cost breakdown (F011). */
  labels: z.record(z.string(), z.string()).optional(),
  /** F089 — on HTTP 429 wait the provider's Retry-After (cap 10 s, 2 s if unstated) and try
   *  the SAME route once more before any fallback. Default on; false turns it off. */
  retryOn429: z.boolean().optional(),
} as const;

// ── The 5 capability inputs ────────────────────────────────────────────────

export const chatInputSchema = z.object({
  /** F039 — reuse a cached prompt prefix on Mistral at 10% of the input rate.
   *  A stable id for "the same conversation" (conversation id, session id).
   *  Derive it from (tenant, conversation): the key is a shared-prefix identity,
   *  so two tenants with identical transcripts must get different keys. */
  promptCacheKey: z.string().optional(),
  /** F039.2 — prompt caching is ON by default on providers that support it.
   *  false opts out; an explicit promptCacheKey always wins. */
  promptCache: z.boolean().optional(),
  prompt: z.string().optional(),
  messages: z.array(messageSchema).max(L.messages).optional(),
  system: z.string().optional(),
  tools: z.array(toolSchema).max(L.tools).optional(),
  maxTokens: z.number().int().positive().optional(),
  temperature: z.number().min(0).max(2).optional(),
  /** F074.3 / F085.5 — Mistral reasoning ("thinking") before the answer. Large 4 thinks
   *  hard by default; the SDK sends "low" for it unless you ask. Since the 2026-10-29
   *  Large 4 release Mistral REFUSES "none" for it (low/medium/high only — measured
   *  2026-10-31). Mistral only. */
  reasoningEffort: z.enum(["none", "low", "medium", "high"]).optional(),
  /** "json" requests JSON-object output (OpenAI-compatible response_format). */
  responseFormat: z.enum(["json", "text"]).optional(),
  /** F090 — abort the request after this many ms (the connection is closed, not just
   *  abandoned). Throws AiTimeoutError. */
  timeoutMs: z.number().int().positive().optional(),
  /** F090 — abort the request from outside. Throws AiAbortError. */
  signal: z.instanceof(AbortSignal).optional(),
  ...callOptions,
});

export const visionInputSchema = z.object({
  image: z.union([z.string(), z.instanceof(Uint8Array)]),
  prompt: z.string(),
  mimeType: z.string().optional(),
  /** System instruction — drives instruction-following far better than stuffing
   *  rules into `prompt` for instruction-heavy vision tasks (e.g. a JSON critic). */
  system: z.string().optional(),
  /** F085.5 — as on chat: Mistral reasoning effort (Large 4). Mistral only. */
  reasoningEffort: z.enum(["none", "low", "medium", "high"]).optional(),
  /** F087 — as on chat. Without it the adapter's default applies: Anthropic stops at
   *  1024 output tokens (measured 2026-10-31: a vision SVG cut off mid-path). */
  maxTokens: z.number().int().positive().optional(),
  temperature: z.number().min(0).max(2).optional(),
  ...callOptions,
});

// F019 — analyze a video natively (e.g. "what's in the first 30s?"). Same shape
// as vision but with a video payload (URL, data-URL, or raw bytes).
export const videoInputSchema = z.object({
  video: z.union([z.string(), z.instanceof(Uint8Array)]),
  prompt: z.string(),
  mimeType: z.string().optional(),
  /** System instruction — same instruction-following benefit as on vision. */
  system: z.string().optional(),
  ...callOptions,
});

export const translateInputSchema = z.object({
  text: z.string(),
  to: z.string(),
  from: z.string().optional(),
  ...callOptions,
});

export const loraWeightSchema = z.object({
  path: z.string(),
  scale: z.number().optional(),
});

export const imageInputSchema = z.object({
  prompt: z.string(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  /** LoRAs to merge at inference (F021). */
  loras: z.array(loraWeightSchema).max(L.loras).optional(),
  /** Shorthand for a single LoRA — normalized to loras:[{path, scale:1}]. */
  lora: z.string().optional(),
  /** F023 — a BFL finetune id (subject trained in the BFL dashboard). Routes to the
   *  EU-resident BFL finetuned-portrait endpoint. */
  finetune: z.string().optional(),
  /** F023 — BFL finetune_strength (~0–2; higher = stronger likeness). */
  finetuneStrength: z.number().min(0).max(2).optional(),
  /** F023.5 — 1–8 reference photos (URL or raw bytes) → EU-resident BFL FLUX 2
   *  multi-reference generation (likeness, no training step). */
  referenceImages: z.array(z.union([z.string(), z.instanceof(Uint8Array)])).min(1).max(8).optional(),
  /** F023.5 — fixed seed for reproducible output (BFL). */
  seed: z.number().int().optional(),
  /** F023.5 — output container (BFL FLUX 2). Default jpeg. */
  outputFormat: z.enum(["jpeg", "png", "webp"]).optional(),
  /** F023.5 — BFL content-moderation strictness, 0 (strict) … 6 (lax). Default 2. */
  safetyTolerance: z.number().int().min(0).max(6).optional(),
  /** F021.4 — re-roll once if fal returns a black image (NSFW false-positive). */
  retryOnBlack: z.boolean().optional(),
  /** F035.1 — provider body knobs, shallow-merged (fal only; other routes refuse it). */
  extra: z.record(z.string(), z.unknown()).optional(),
  ...callOptions,
});

// Image-to-video (F024) — animate a still into a short clip via a pluggable provider.
export const animateInputSchema = z.object({
  /** Input image: a URL or raw bytes. Where bytes are uploaded is the ADAPTER's
   *  business — the BFL default sends them as keyframes; other routes upload or inline them.
   *  Omit for text→video (F079.2): only bfl/flux-3-video supports it. */
  image: z.union([z.string(), z.instanceof(Uint8Array)]).optional(),
  /** Motion/scene prompt. */
  prompt: z.string().optional(),
  /** Clip length in seconds (provider-dependent; Veo ≤ 8s). */
  durationSec: z.number().positive().optional(),
  /** e.g. "720p" / "1080p" (provider-dependent). */
  resolution: z.string().optional(),
  /** F079.6 — false = no audio track at all (bfl/flux-3-video only; other routes refuse). */
  audio: z.boolean().optional(),
  ...callOptions,
});

export const trainStyleInputSchema = z.object({
  /** A hosted archive URL, or an array of image URLs the SDK zips in-memory. */
  images: z.union([z.string(), z.array(z.string()).max(L.trainImages)]),
  /** Style LoRA (disables captioning/masks). Default true. */
  isStyle: z.boolean().optional(),
  triggerWord: z.string().optional(),
  steps: z.number().int().positive().optional(),
  createMasks: z.boolean().optional(),
  ...callOptions,
});

export const embeddingInputSchema = z.object({
  text: z.union([z.string(), z.array(z.string()).max(L.texts)]),
  ...callOptions,
});

const correctionSchema = z.object({
  from: z.union([z.string().min(1).max(200), z.array(z.string().min(1).max(200)).min(1).max(100)]),
  to: z.string().min(1).max(200),
});

export const transcribeInputSchema = z.object({
  /** Audio URL or raw bytes. */
  audio: z.union([z.string(), z.instanceof(Uint8Array)]),
  language: z.string().optional(),
  /** Audio length in seconds — enables Whisper per-minute cost. */
  durationSec: z.number().positive().optional(),
  /** Bias toward brand/jargon terms (Azure phraseList, F029.3); others ignore it. */
  phrases: z.array(z.string()).max(L.phrases).optional(),
  /** F102 — fix what the provider mis-hears, AFTER it answers: whole-word, case-insensitive,
   *  consumer-owned. Works on every provider. `phrases` is only best-effort (measured no effect). */
  corrections: z.array(correctionSchema).max(L.corrections).optional(),
  /** Opt-in timestamps (F036) — a single granularity or an array. Omit → the
   *  current { text, usage } shape, unchanged. Pass ["word","segment"] for both.
   *  Supported by Whisper (openai) + Azure fast-transcription (F036.1); other
   *  adapters (Voxtral/mistral) ignore it and return text only. */
  timestamps: z
    .union([z.enum(["word", "segment"]), z.array(z.enum(["word", "segment"])).max(L.granularities)])
    .optional(),
  ...callOptions,
});

// Live transcription (F086.1) — audio arrives over time. No fallback: a consumed audio
// iterator cannot be replayed on another route.
export const transcribeStreamInputSchema = z.object({
  audio: z.custom<AsyncIterable<Uint8Array>>(
    (v) => typeof v === "object" && v !== null && Symbol.asyncIterator in v,
    "audio must be an AsyncIterable<Uint8Array> of PCM s16le chunks",
  ),
  sampleRate: z.number().int().positive().optional(),
  language: z.string().regex(/^[a-z]{2}(-[A-Za-z0-9]{2,8})*$/, "language is an ISO 639-1 code (\"da\") or a BCP-47 locale (\"da-DK\")").optional(),
  delayMs: z.number().int().positive().optional(),
  phrases: z.array(z.string()).max(L.phrases).optional(),
  timeoutMs: z.number().int().positive().optional(),
  signal: z.instanceof(AbortSignal).optional(),
  override: tierSpecSchema.partial().optional(),
  purpose: z.string().optional(),
  allowFloating: z.boolean().optional(),
  labels: z.record(z.string(), z.string()).optional(),
});

// F107.1 — a speech-to-speech session (Gemini Live on Vertex). EU by default; region:"us" is an explicit,
// per-call opt-in to the US-only newer model (owner's test exception to D-dfbb93) — never a default, never a fallback.
export const liveInputSchema = z.object({
  system: z.string().optional(),
  language: z.string().regex(/^[a-z]{2}-[A-Z]{2}$/, 'language is a BCP-47 locale such as "da-DK"').optional(),
  voice: z.string().optional(),
  tools: z
    .array(z.object({ name: z.string().min(1), description: z.string().optional(), parameters: z.record(z.string(), z.unknown()).optional(), nonBlocking: z.boolean().optional() }))
    .optional(),
  hints: z.array(z.string()).max(L.phrases).optional(),
  turnDetection: z.enum(["auto", "manual"]).optional(),
  outputSampleRate: z.union([z.literal(16000), z.literal(24000)]).optional(),
  /** "eu" (default) | "us" (explicit opt-in) | a Vertex region id such as "europe-west1". */
  region: z.string().optional(),
  idleTimeoutMs: z.number().int().positive().optional(),
  override: tierSpecSchema.partial().optional(),
  purpose: z.string().optional(),
  allowFloating: z.boolean().optional(),
  labels: z.record(z.string(), z.string()).optional(),
});

// OCR (F016.2) — document/image → structured markdown text, billed per page.
export const ocrInputSchema = z.object({
  /** A URL, data-URL, or raw bytes of the document/image. */
  document: z.union([z.string(), z.instanceof(Uint8Array)]),
  /** image/* → routed as an image; anything else → a document (PDF etc.). */
  mimeType: z.string().optional(),
  ...callOptions,
});

// Moderation (F016.4) — classify text against safety categories, billed per token.
export const moderationInputSchema = z.object({
  input: z.union([z.string(), z.array(z.string()).max(L.texts)]),
  ...callOptions,
});

// Judge (F066) — TypeSafe Jev. Validated HERE so a malformed question is refused
// before a metered call is made, not answered with a 4xx we pay latency for.
// TypeSafe's EntryType: text, or JSON structure (object / array / null). Typed against
// their spec (docs.typesafe.ai/primitives/advanced.md), NOT a summary of it — the first
// version was typed from a summary and accepted the shape the server 422s.
const judgeEntrySchema = z.union([z.string().min(1), z.null(), z.array(z.unknown()).max(L.judgeEntryItems), z.record(z.string(), z.unknown())]);
const judgeQuestionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("noul"),
    instructions: judgeEntrySchema,
    // An OBJECT with true/false. strict(): a typo like {yes: …} is refused here instead
    // of being forwarded and 422'd after a paid round-trip.
    criteria: z.object({ true: judgeEntrySchema.optional(), false: judgeEntrySchema.optional() }).strict().optional(),
  }),
  z.object({
    type: z.literal("choice"),
    instructions: judgeEntrySchema,
    // A choice with fewer than two options is not a choice.
    criteria: z.record(z.string(), judgeEntrySchema).refine((o) => Object.keys(o).length >= 2, {
      message: "a choice needs at least 2 options in criteria",
    }),
  }),
  z.object({
    type: z.literal("score"),
    instructions: judgeEntrySchema,
    // TypeSafe: a rubric of 2–10 ordered levels.
    criteria: z.array(judgeEntrySchema).min(2).max(10),
  }),
]);
// Vectorize (F070) — raster image → SVG via Recraft.
export const vectorizeInputSchema = z.object({
  image: z.union([z.string().min(1), z.instanceof(Uint8Array)]),
  shapeStacking: z.enum(["hierarchical", "cut_out"]).optional(),
  ...callOptions,
});

export const judgeInputSchema = z.object({
  state: z.union([z.string().min(1), z.array(z.string()).max(L.stateItems), z.record(z.string(), z.unknown())]),
  questions: z.record(z.string(), judgeQuestionSchema).refine((q) => Object.keys(q).length > 0, {
    message: "judge needs at least one question",
  }),
  /** F103.3 — images to look at: https URLs the provider fetches (Decision-1.1 only). Bytes and
   *  `data:` URLs are refused: measured 2026-11-30 that the model reads them as TEXT and answers
   *  wrongly with no error. Use a short-lived signed URL for a private image. */
  images: z
    .array(z.string().refine((u) => /^https:\/\/[^\s]+$/i.test(u), { message: "images must be https URLs (data: URLs and bytes are read as text by the model, not as pictures)" }))
    .min(1)
    .max(8)
    .optional(),
  /** F103.3 — default true: check each image URL answers with an image before sending. */
  verifyImages: z.boolean().optional(),
  ...callOptions,
});

// Podcast (F020) — a finished manuscript (speaker turns) + a speaker→voiceId map →
// one finished multi-voice audio episode (ElevenLabs Text-to-Dialogue).
const pronunciationSchema = z.object({
  word: z.string(),
  alias: z.string().optional(),
  ipa: z.string().optional(),
  lang: z.string().optional(),
  /** F051.3 — also match inside a hyphenated compound ("AI" in "AI-agenter"). */
  matchInCompounds: z.boolean().optional(),
});

// Streaming TTS (F104.1) — Azure only; audio chunks while Azure is still sending.
export const ttsStreamInputSchema = z.object({
  text: z.string().min(1),
  voice: z.string(),
  pronunciations: z.array(pronunciationSchema).max(L.pronunciations).optional(),
  voiceFallback: z.string().optional(),
  lang: z.string().optional(),
  /** An Azure output format. Raw PCM for a live wire: "raw-16khz-16bit-mono-pcm". */
  format: z.string().optional(),
  rate: z.number().positive().optional(),
  signal: z.instanceof(AbortSignal).optional(),
  override: tierSpecSchema.partial().optional(),
  purpose: z.string().optional(),
  allowFloating: z.boolean().optional(),
  labels: z.record(z.string(), z.string()).optional(),
});

export const podcastInputSchema = z.object({
  script: z.array(z.object({ speaker: z.string(), text: z.string() })).min(1).max(L.scriptLines),
  voices: z.record(z.string(), z.string()),
  format: z.string().optional(),
  /** F051.4 — same field, same semantics as tts. Applied PER LINE: ElevenLabs'
   *  /text-to-dialogue takes inputs[].text separately, so there is no composed string
   *  a replacement could run across a speaker boundary in. */
  pronunciations: z.array(pronunciationSchema).max(L.pronunciations).optional(),
  ...callOptions,
});

// Single-voice TTS (F020.4) — text → audio. `voice` is a curated name or a voiceId.
// `lang`/`format` (F026) are used by the Azure adapter; ElevenLabs ignores them.

export const ttsInputSchema = z.object({
  text: z.string(),
  voice: z.string(),
  /** F051 — see TtsRequest.pronunciations. The alias/ipa exclusivity is enforced in
   *  the adapter, not here: the message must name the provider that cannot do it. */
  pronunciations: z.array(pronunciationSchema).max(L.pronunciations).optional(),
  /** F055 — per-word timings (Azure only). Changes the route to batch synthesis. */
  wordTimings: z.boolean().optional(),
  /** F037: voice to use if `voice` is one we know the provider has retired. Without
   *  it a retired voice throws VoiceUnavailableError rather than reaching the API.
   *
   *  THINK BEFORE SETTING THIS. It is right for batch work where any acceptable voice
   *  will do (a generated podcast, a bulk render). It is WRONG where the voice is an
   *  identity a human recognises — a brand voice, a house narrator: falling back means
   *  your product suddenly speaks with a stranger's voice and says nothing about why.
   *  There, leave it unset and let the throw alarm you. Silence WITH a message beats
   *  the wrong audio WITHOUT one. (torrent-search-api's call on their own house voice,
   *  2026-08-11 — they took the alarm over the fallback, deliberately.) */
  voiceFallback: z.string().optional(),
  lang: z.string().optional(),
  format: z.string().optional(),
  rate: z.number().positive().optional(),
  ...callOptions,
});

// ── Client config ──────────────────────────────────────────────────────────

export const budgetSchema = z.object({
  perCallUsd: z.number().positive().optional(),
  rollingUsd: z.number().positive().optional(),
  // Must be listed: zod strips unknown keys, so without it a persistent store was dropped
  // in silence and the ceiling restarted at 0 with the process. z.custom keeps the instance.
  store: z
    .custom<BudgetStore>(
      (v) =>
        typeof (v as BudgetStore | null)?.getSpent === "function" &&
        typeof (v as BudgetStore | null)?.addSpent === "function",
      "budget.store must have getSpent() and addSpent()",
    )
    .optional(),
});

/** F022 — opt-in proactive availability gate. Off by default so existing call
 *  sites are byte-identical. When autoResolve is on, a suspended primary model
 *  is transparently swapped to `fallback` before dispatch (synchronous, no I/O). */
export const availabilitySchema = z.object({
  autoResolve: z.boolean().optional(),
  fallback: z.union([z.string(), z.array(z.string()).max(L.fallback)]).optional(),
});

export const aiConfigSchema = z.object({
  /** F089 — client-wide default for the one retry on HTTP 429 (default on). */
  retryOn429: z.boolean().optional(),
  /** F069.1 — customer-key mode. Every provider must be built with byokAdapter(), so no
   *  call can fall back to the fleet's env keys; createAI throws at setup otherwise. */
  byok: z.boolean().optional(),
  /** F069.2 — attribution labels stamped on EVERY call's usage (and so on every cost-sink
   *  row), e.g. { byok: "true", tenantId }. A call's own `labels` win on the same key. */
  labels: z.record(z.string(), z.string()).optional(),
  /** F039.2 — client-wide opt-out from prompt caching (default: on where the
   *  provider supports it). A per-call `promptCache` wins over this. */
  promptCache: z.boolean().optional(),
  /** F077.3 — refuse any "-latest" model id unless the call passes allowFloating: true. */
  strictPinning: z.boolean().optional(),
  defaults: z.partialRecord(tierSchema, tierSpecSchema).optional(),
  // Functions can't be deeply validated — z.custom asserts the TS type and
  // passes the value through untouched.
  providers: z.record(z.string(), z.custom<ProviderAdapter>()).optional(),
  /** Omit → cost-tracking auto-wires from the upmetrics env (F034). Pass `null`
   *  to opt OUT explicitly — for a consumer that already reports its own costs
   *  and would otherwise be counted twice (F034.3). An object is used as-is. */
  costSink: z.custom<CostSink>().nullable().optional(),
  /** F034.4 — who is calling, as Upmetrics groups it (e.g. "cms"). Required when
   *  `costSink` is omitted, unless UPMETRICS_AGENT_NAME is set. */
  agentName: z.string().optional(),
  budget: budgetSchema.optional(),
  availability: availabilitySchema.optional(),
});

// ── Derived types (z.infer is the single source) ───────────────────────────

export type ChatInput = z.infer<typeof chatInputSchema>;
export type VisionInput = z.infer<typeof visionInputSchema>;
export type VideoInput = z.infer<typeof videoInputSchema>;
export type TranslateInput = z.infer<typeof translateInputSchema>;
export type ImageInput = z.infer<typeof imageInputSchema>;
export type AnimateInput = z.infer<typeof animateInputSchema>;
export type TrainStyleInput = z.infer<typeof trainStyleInputSchema>;
export type EmbeddingInput = z.infer<typeof embeddingInputSchema>;
export type TranscribeInput = z.infer<typeof transcribeInputSchema>;
export type TtsStreamInput = z.infer<typeof ttsStreamInputSchema>;
export type TranscribeStreamInput = z.infer<typeof transcribeStreamInputSchema>;
export type LiveInput = z.infer<typeof liveInputSchema>;
export type OcrInput = z.infer<typeof ocrInputSchema>;
export type ModerationInput = z.infer<typeof moderationInputSchema>;
export type JudgeInput = z.infer<typeof judgeInputSchema>;
export type VectorizeInput = z.infer<typeof vectorizeInputSchema>;
export type PodcastInput = z.infer<typeof podcastInputSchema>;
export type TtsInput = z.infer<typeof ttsInputSchema>;
export type AiConfig = z.infer<typeof aiConfigSchema>;

/** The public facade. Defined here because it depends on the derived inputs. */
export interface AiClient {
  chat(input: ChatInput): Promise<ChatResult>;
  /** Streaming chat (F8) — same input as chat; yields ChatStreamEvents. The
   *  caller owns the tool-loop (per-turn engine, not an agent runtime). */
  chatStream(input: ChatInput): AsyncIterable<ChatStreamEvent>;
  vision(input: VisionInput): Promise<ChatResult>;
  /** Video Vision (F019) — analyze a video natively. Default tier: "video". */
  video(input: VideoInput): Promise<ChatResult>;
  translate(input: TranslateInput): Promise<TranslateResult>;
  image(input: ImageInput): Promise<ImageResult>;
  /** Image-to-video (F024) — animate a still into a short clip → { url, usage }.
   *  bfl (FLUX 3 Video, EU) by default since F092; override for other routes.
   *
   *  THIS one is the tooltip a consumer sees, because it sits on the method they call.
   *  F045 fixed the same stale "fal." on ProviderAdapter and missed this copy — super
   *  measured the published 0.36.7 tarball and found it still here, which is why the
   *  drift guard now walks the FACADE as well as the adapter interface. */
  animate(input: AnimateInput): Promise<AnimateResult>;
  /** Train a style/brand LoRA from images (F021) → { loraUrl, configUrl }. fal. */
  trainStyle(input: TrainStyleInput): Promise<TrainStyleResult>;
  embedding(input: EmbeddingInput): Promise<EmbeddingResult>;
  transcribe(input: TranscribeInput): Promise<TranscribeResult>;
  /** F086.1 — live speech-to-text: send PCM s16le in as it is recorded, read text out as it is
   *  spoken. Mistral Voxtral Realtime (EU). Ends with a `done` (whole text + usage) or an `error`. */
  transcribeStream(input: TranscribeStreamInput): AsyncIterable<TranscribeStreamEvent>;
  /** F107.1 — a speech-to-speech session: PCM in, PCM out, transcripts, tool calls, interruption.
   *  Gemini Live 2.5 on Vertex EU by default; region:"us" opts in to the US-only 3.x model for a test. */
  live(input: LiveInput): Promise<LiveSession>;
  /** F104.1 — streaming speech synthesis: audio chunks while Azure is still sending, so a live
   *  conversation can play the first audio before the sentence is finished. Azure da-DK (EU) by
   *  default; `format:"raw-16khz-16bit-mono-pcm"` gives raw PCM s16le 16 kHz. */
  ttsStream(input: TtsStreamInput): AsyncIterable<TtsStreamEvent>;
  /** OCR (F016.2) — document/image → structured markdown, billed per page. Mistral. */
  ocr(input: OcrInput): Promise<OcrResult>;
  /** Moderation (F016.4) — classify text against safety categories. Mistral. */
  moderate(input: ModerationInput): Promise<ModerationResult>;
  /** Judge (F066) — typed yes/no, choice and score decisions with calibrated
   *  probabilities. TypeSafe Jev. US-hosted: NOT for personal data. */
  judge(input: JudgeInput): Promise<JudgeResult>;
  /** F078 — web search through ai-sdk; reports every call to this client's cost sink
   *  with the client's labels. Same request/result as the standalone `search()`. */
  search(req: import("../search/types.js").SearchRequest, opts?: Omit<import("../search/types.js").SearchOptions, "costSink">): Promise<import("../search/types.js").SearchResult>;
  /** F070 — raster image → SVG (Recraft). Returns the SVG text, already downloaded. */
  vectorize(input: VectorizeInput): Promise<VectorizeResult>;
  /** Podcast (F020) — a finished manuscript → one multi-voice audio episode. ElevenLabs. */
  podcast(input: PodcastInput): Promise<PodcastResult>;
  /** Single-voice TTS (F020.4) — text → audio. `voice` = curated name or voiceId. ElevenLabs. */
  tts(input: TtsInput): Promise<PodcastResult>;
  /** Batch (F016.1) — submit many chat requests for async (≤24h) processing at 50% cost. Mistral. */
  batch: {
    submit(input: { requests: BatchRequestItem[]; override?: TierSpec }): Promise<BatchJob>;
    status(jobId: string, override?: TierSpec): Promise<BatchJob>;
    results(jobId: string, override?: TierSpec): Promise<BatchResultItem[]>;
  };
  /** Prompt-contract capabilities (F5.5) layered on chat/vision. */
  contracts: Contracts;
  /** F088 — five frontier models review the same material blind; one EU model condenses
   *  them. Four of five are US/CN: requires confirmNoPersonalData:true. */
  secondOpinion(input: import("../capabilities/second-opinion.js").SecondOpinionInput): Promise<import("../capabilities/second-opinion.js").SecondOpinionResult>;
}
