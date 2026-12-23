// createAI() — the facade factory. Resolves routing, picks a provider adapter,
// delegates the call, stamps call-context metadata onto Usage, and reports to the
// cost sink. Provider specifics live in adapters; cost compute/budget land in F3.
import { search as webSearch } from "./search/index.js";
import { assertOverrideProvider, resolveTier } from "./routing/tier-map.js";
import { resolveModel } from "./availability/resolve.js";
import { isFloatingRoute } from "./availability/registry.js";
import { defaultProviders } from "./providers/registry.js";
import { expandLatest } from "./routing/latest.js";
import { computeCost } from "./cost/usage.js";
import { BudgetGuard, BudgetStoreError } from "./cost/budget.js";
import { buildVisionMessages, VISION_DEFAULT_TIER } from "./capabilities/vision.js";
import { buildVideoMessages, VIDEO_DEFAULT_TIER } from "./capabilities/video.js";
import { buildTranslateMessages, TRANSLATE_DEFAULT_TIER } from "./capabilities/translate.js";
import { EMBEDDING_DEFAULT_TIER } from "./capabilities/embedding.js";
import { DEFAULT_TRANSCRIBE_SPEC, applyTranscriptCorrections, resolveAudio } from "./capabilities/transcribe.js";
import { MISTRAL_TTS_DEFAULT_MODEL } from "./providers/mistral.js";
import { makeContracts } from "./capabilities/contracts/index.js";
import { runSecondOpinion } from "./capabilities/second-opinion.js";
import { callAbort, isCallerAbort } from "./transport/abort.js";
import { checkVoice, VoiceUnavailableError } from "./voices/index.js";
import {
  aiConfigSchema,
  chatInputSchema,
  visionInputSchema,
  videoInputSchema,
  translateInputSchema,
  imageInputSchema,
  animateInputSchema,
  trainStyleInputSchema,
  embeddingInputSchema,
  transcribeInputSchema,
  transcribeStreamInputSchema,
  liveInputSchema,
  ttsStreamInputSchema,
  ocrInputSchema,
  moderationInputSchema,
  judgeInputSchema,
  vectorizeInputSchema,
  podcastInputSchema,
  ttsInputSchema,
} from "./schema/inputs.js";
import type {
  AiConfig,
  AiClient,
  ChatInput,
  VisionInput,
  VideoInput,
  TranslateInput,
  ImageInput,
  AnimateInput,
  TrainStyleInput,
  EmbeddingInput,
  TranscribeInput,
  TranscribeStreamInput,
  LiveInput,
  TtsStreamInput,
  OcrInput,
  ModerationInput,
  JudgeInput,
  VectorizeInput,
  PodcastInput,
  TtsInput,
} from "./schema/inputs.js";
import type {
  ChatResult,
  ChatStreamEvent,
  TranscribeStreamEvent,
  TtsStreamEvent,
  LiveSession,
  ImageResult,
  AnimateResult,
  TrainStyleResult,
  EmbeddingResult,
  TranscribeResult,
  OcrResult,
  ModerationResult,
  JudgeResult,
  VectorizeResult,
  PodcastResult,
  BatchRequestItem,
  BatchJob,
  BatchResultItem,
  TranslateResult,
  ProviderAdapter,
  Message,
  Capability,
  Tier,
  TierSpec,
  Usage,
  CostSink,
} from "./types.js";
import { upmetricsSink } from "./cost/sinks/upmetrics.js";
import { assertByokProviders } from "./byok.js";
import { classifyFailure, type CallFailure } from "./cost/failure.js";
import { env } from "./env.js";

/** Built-in image route (no image tier in the tier map — fal owns its routing). */
const DEFAULT_IMAGE_SPEC: TierSpec = {
  provider: "fal",
  model: "fal-ai/flux/schnell",
  transport: "http",
};
/** LoRA-inference route (F021) — used by ai.image when loras are supplied. */
const DEFAULT_LORA_IMAGE_SPEC: TierSpec = {
  provider: "fal",
  model: "fal-ai/flux-lora",
  transport: "http",
};
/** Style-LoRA training route (F021) — fal flux-lora-fast-training. */
const DEFAULT_TRAINSTYLE_SPEC: TierSpec = {
  provider: "fal",
  model: "fal-ai/flux-lora-fast-training",
  transport: "http",
};
/** Image-to-video route — F092 (owner 2026-11-18, «A»): Black Forest Labs FLUX 3 Video,
 *  hard-pinned to api.eu.bfl.ai, so a video made through the default stays in the EU.
 *  It replaced gemini/veo-3.1-generate-preview, which Google SHUT DOWN in the Gemini API
 *  on 2026-10-22 (measured 2026-11-17: 404) — every default call failed after that date.
 *  BFL serves only "latest", so the default floats: one warning per process,
 *  usage.floating = true, and strictPinning refuses it (pass allowFloating to accept).
 *  Override to fal/kling (US, $0.07/s, silent) or vertex/veo (EU, needs project access). */
/** F089 — the one retry on HTTP 429: never wait longer than this (a caller must not sit for a
 *  minute), and wait this long when the provider states no Retry-After. */
const RETRY_429_CAP_MS = 10_000;
const RETRY_429_DEFAULT_MS = 2_000;

const DEFAULT_ANIMATE_SPEC: TierSpec = {
  provider: "bfl",
  model: "flux-3-video",
  transport: "http",
};
/** Default audio directive for ai.animate (F024, Christian's preference): no
 *  generated speech (it's the weak link, esp. non-English), but ambient sounds
 *  matched to the scene are wanted. A soft prompt instruction. */
const ANIMATE_AUDIO_DIRECTIVE =
  "No spoken dialogue, no talking, no voiceover. Include natural ambient background sounds that match the environment.";

/** Does the route we ACTUALLY resolved to produce an audio track? (F045)
 *
 *  This used to be appended to every animate prompt unconditionally. super measured a
 *  Kling clip we generated through fal and found NO audio stream at all — so on that
 *  route the directive is not merely wasted tokens, it describes a world with sound to
 *  a model that can only draw. The instruction that cannot be obeyed still competes for
 *  attention with the one that can.
 *
 *  Keyed on the MODEL, not the provider: fal also serves Veo (`fal-ai/veo3.1/...`),
 *  which does have audio, so "fal means silent" would be wrong the moment someone
 *  overrides to Veo through the aggregator. Unknown models get the directive — the
 *  historical behaviour, and the safe direction: a silent model ignores a sentence
 *  about sound, while withholding it from an audio model silently degrades the output
 *  we ship by default. */
function routeHasAudio(spec: { provider: string; model: string }): boolean {
  const m = spec.model.toLowerCase();
  // Known silent image-to-video families. Measured: Kling v2.5 (ffprobe, 0 audio streams).
  if (m.includes("kling") || m.includes("seedance") || m.includes("wan-")) return false;
  return true;
}
/** F079.6 — routes whose adapter honours `audio: false` (sends the provider's switch). */
function canSilenceAudio(spec: { provider: string; model: string }): boolean {
  return spec.provider === "bfl" && spec.model === "flux-3-video";
}
/** EU-resident finetuned-portrait route (F023) — BFL, used by ai.image when a
 *  `finetune` id is supplied. Hard-pinned to api.eu.bfl.ai inside the adapter. */
const DEFAULT_BFL_FINETUNE_SPEC: TierSpec = {
  provider: "bfl",
  model: "flux-pro-1.1-ultra-finetuned",
  transport: "http",
};
/** EU-resident multi-reference route (F023.5) — BFL FLUX 2, used by ai.image when
 *  `referenceImages` are supplied (likeness with no training step). flux-2-max =
 *  premium-quality default; override to flux-2-pro/flex for volume. EU-pinned. */
const DEFAULT_BFL_REFERENCE_SPEC: TierSpec = {
  provider: "bfl",
  model: "flux-2-max",
  transport: "http",
};

/** OCR + moderation are Mistral specialty endpoints (F016) — no tier, route by default.
 *  F077.4 — pinned like the tiers. Found by trail 2026-10-08: with strictPinning on, the
 *  SDK's OWN -latest defaults here refused calls that passed no override. Targets are
 *  what each -latest meant that day (Mistral /v1/models; moderation measured live). */
const DEFAULT_OCR_SPEC: TierSpec = { provider: "mistral", model: "mistral-ocr-4-1", transport: "http" };
const DEFAULT_MODERATION_SPEC: TierSpec = { provider: "mistral", model: "mistral-moderation-2603", transport: "http" };
/** Judge route (F066) — TypeSafe Jev, pinned to jev-1.13.0 (F077.4; the version
 *  "jev-latest" answered with, and measured to accept a direct request 2026-10-08).
 *  US-hosted and retains input. Since F081.6 (v0.72) NOT the default: chosen by
 *  AI_JUDGE_PROVIDER=typesafe or per call by override. */
const JEV_JUDGE_SPEC: TierSpec = { provider: "typesafe", model: "jev-1.13.0", transport: "http" };
/** F081 — the EU judge route, and since F081.6 (v0.72, owner 2026-11-05) THE DEFAULT:
 *  measured 32/34 vs Jev 29/34 at 1/6 of the cost per decision (F081.4). Azure retires
 *  this version 2027-02-04 — a successor must be chosen before then. */
const EU_JUDGE_SPEC: TierSpec = { provider: "microsoft-decision", model: "microsoft-decision-1-1-v1", transport: "http" }; // F103 — Decision-1.1; Decision-1 (…-1-v1) retires 2027-02-04
const DEFAULT_JUDGE_SPEC: TierSpec = EU_JUDGE_SPEC;
const JUDGE_SPECS: Record<string, TierSpec> = { typesafe: JEV_JUDGE_SPEC, "microsoft-decision": EU_JUDGE_SPEC };
/** Read once per createAI. Unknown value THROWS — fail closed like an unknown tier: a
 *  typo must never silently leave personal data on the US route it was meant to leave. */
function judgeSpecFromEnv(): TierSpec {
  const v = env().AI_JUDGE_PROVIDER;
  if (v === undefined || v === "") return DEFAULT_JUDGE_SPEC;
  const spec = JUDGE_SPECS[v];
  if (!spec) throw new Error(`createAI: AI_JUDGE_PROVIDER="${v}" is not a judge route — use ${Object.keys(JUDGE_SPECS).join(" or ")}`);
  return spec;
}
/** Vectorize route (F070) — Recraft. Residency unknown: do not send personal images. */
const DEFAULT_VECTORIZE_SPEC: TierSpec = { provider: "recraft", model: "vectorize", transport: "http" };
/** Podcast route (F020) — ElevenLabs Text-to-Dialogue, eleven_v3 (multi-voice, multilingual). */
const DEFAULT_PODCAST_SPEC: TierSpec = { provider: "elevenlabs", model: "eleven_v3", transport: "http" };
/** Single-voice TTS route (F020.4) — ElevenLabs eleven_multilingual_v2 (good Danish). */
const DEFAULT_TTS_SPEC: TierSpec = { provider: "elevenlabs", model: "eleven_multilingual_v2", transport: "http" };
/** F083.4 — the model a voice call is BOOKED under when an override switches provider
 *  without naming one. Azure has no model choice (it routes by voice), so its entry is a
 *  label. Mistral TTS has one pinned default (F083). Mistral transcribe is deliberately
 *  absent: there are several priced Voxtral models, so the caller must choose. */
const TTS_MODEL_BY_PROVIDER: Record<string, string> = {
  elevenlabs: DEFAULT_TTS_SPEC.model,
  azure: "neural",
  mistral: MISTRAL_TTS_DEFAULT_MODEL,
  google: "chirp3-hd", // F106 — priced and routed by VOICE class; spec.model is a label only
};
const TRANSCRIBE_MODEL_BY_PROVIDER: Record<string, string> = {
  openai: DEFAULT_TRANSCRIBE_SPEC.model,
  azure: "fast-transcription",
};
/** Live transcription route (F086.1) — Mistral Voxtral Realtime 3, EU, WebSocket. */
/** F107.1 — live speech-to-speech. EU model by default; the US model is reached ONLY by region:"us" (explicit). */
const DEFAULT_LIVE_SPEC: TierSpec = { provider: "vertex", model: "gemini-live-2.5-flash-native-audio", transport: "http" };
const US_LIVE_MODEL = "gemini-3.8-live";
const DEFAULT_TRANSCRIBE_STREAM_SPEC: TierSpec = { provider: "mistral", model: "voxtral-mini-transcribe-realtime-3-0", transport: "http" };
/** The model each streaming-STT provider is booked as when an override names only the provider (F105.1). */
const TRANSCRIBE_STREAM_MODEL_BY_PROVIDER: Record<string, string> = {
  mistral: DEFAULT_TRANSCRIBE_STREAM_SPEC.model,
  azure: "continuous-recognition",
};
/** Streaming speech route (F104.1) — Azure da-DK, EU. NOT the ElevenLabs default of `ai.tts`. */
const DEFAULT_TTS_STREAM_SPEC: TierSpec = { provider: "azure", model: "neural", transport: "http" };
/** Batch route (F016.1) — Mistral batch jobs (50% cost), cheap default model. */
const DEFAULT_BATCH_SPEC: TierSpec = { provider: "mistral", model: "mistral-small-2603", transport: "http" }; // F077.4

/** Every built-in route that is NOT in the tier map (F067.1). The model research reads
 *  this to know which provider ids the SDK already calls, so a model it routes by
 *  default is never reported as "new". One list, derived from the specs above. */
export const ROUTED_SPECS: readonly TierSpec[] = [
  DEFAULT_IMAGE_SPEC,
  DEFAULT_LORA_IMAGE_SPEC,
  DEFAULT_TRAINSTYLE_SPEC,
  DEFAULT_ANIMATE_SPEC,
  DEFAULT_BFL_FINETUNE_SPEC,
  DEFAULT_BFL_REFERENCE_SPEC,
  DEFAULT_OCR_SPEC,
  DEFAULT_MODERATION_SPEC,
  DEFAULT_JUDGE_SPEC,
  EU_JUDGE_SPEC,
  JEV_JUDGE_SPEC,
  DEFAULT_VECTORIZE_SPEC,
  DEFAULT_PODCAST_SPEC,
  DEFAULT_TTS_SPEC,
  DEFAULT_TTS_STREAM_SPEC,
  DEFAULT_BATCH_SPEC,
  DEFAULT_TRANSCRIBE_SPEC,
  DEFAULT_TRANSCRIBE_STREAM_SPEC,
];

/** Cost-tracking on by DEFAULT (F034): an explicit config.costSink always wins;
 *  otherwise, when the upmetrics env is present, auto-wire the canonical sink so
 *  fleet-wide call-sites report without per-repo wiring (per-repo wiring drifts —
 *  ~91% of Mistral spend was invisible because most call-sites passed no sink).
 *  Env absent (no UPMETRICS_API_KEY) → undefined = ship-dark, current behaviour.
 *  Server-entry only: createAI already pulls the provider adapters (which read
 *  process.env at call time), so this module is never in the browser build (the
 *  browser imports "@broberg/ai-sdk/registry"). */
function defaultCostSink(agentName: string): CostSink | undefined {
  const apiKey = env().UPMETRICS_API_KEY;
  if (!apiKey) return undefined;
  return upmetricsSink({
    baseUrl: env().UPMETRICS_BASE_URL ?? "https://upmetrics.org",
    apiKey,
    agentName,
    complianceMode: env().UPMETRICS_COMPLIANCE === "1",
  });
}

/** F034.4 — «Ingen må være anonyme» (owner, 15 Oct 2026). Measured in Upmetrics over 30
 *  days: 8 repos sent agent_name "unknown", 87 % of one day's fleet spend. The old fallback
 *  (npm_package_name) exists only when a process is started via `npm/bun run`, so the same
 *  app was named in dev and anonymous in prod. Checked at construction and NOT gated on
 *  UPMETRICS_API_KEY: CI rarely has the key, and a check that only fires where it does
 *  would fire first in production, at boot. */
function requireAgentName(configured: string | undefined): string {
  const name = (configured ?? env().UPMETRICS_AGENT_NAME ?? "").trim();
  if (name) return name;
  throw new Error(
    "createAI(): no agent name — every AI call must say who made it (owner order 2026-10-15). " +
    'Set UPMETRICS_AGENT_NAME=<your repo> (production AND test env), or pass createAI({ agentName: "<your repo>" }). ' +
    "Not needed with an explicit costSink, or costSink: null.",
  );
}

export function createAI(config: AiConfig = {}): AiClient {
  // Validate config at the boundary (throws ZodError on bad shape).
  const cfg = aiConfigSchema.parse(config);
  // F069.1 — before anything else: a customer-key client may not start on adapters
  // that could read the fleet's env keys, and never on the fleet's defaults.
  if (cfg.byok) assertByokProviders(cfg.providers);
  const providers = cfg.providers ?? defaultProviders;
  const judgeSpec = judgeSpecFromEnv();
  // Explicit wins — including explicit NONE. `undefined` (omitted) auto-wires
  // from env (F034); `null` is a deliberate opt-out for a consumer that already
  // reports its own costs and would otherwise be double-counted (F034.3); an
  // object is used as-is.
  const costSink = cfg.costSink === undefined ? defaultCostSink(requireAgentName(cfg.agentName)) : (cfg.costSink ?? undefined);
  const budget = cfg.budget ? new BudgetGuard(cfg.budget) : undefined;

  const estTokens = (s: string): number => Math.ceil(s.length / 4);

  /** Pre-flight budget check. Estimates this call's cost and throws
   *  BudgetExceededError before the transport fires. No-op without a budget. */
  async function preflight(spec: TierSpec, estInTokens: number, estOutTokens: number): Promise<void> {
    if (!budget) return;
    await budget.check(computeCost(spec.provider, spec.model, estInTokens, estOutTokens));
  }

  /** Fold the actual cost into the rolling total after a successful call. */
  async function settle(usage: Usage): Promise<void> {
    if (budget) await budget.record(usage.costUsd);
  }

  const providerNames = Object.keys(providers);

  /** THE ONE PLACE a non-tier capability merges its override (F043.2). The guard used
   *  to live inside resolveTier, which nine capabilities never call — so they merged
   *  the override themselves and skipped it, and ai.image({override:{provider:"fal"}})
   *  still posted BFL's flux-2-pro to fal.
   *
   *  NOT used by tts/podcast/transcribe, and the reason is measured rather than
   *  assumed: the guard exists because a foreign model id gets POSTED to the provider.
   *  Azure's TTS never sends spec.model at all — it reads req.voiceId and puts the
   *  model only in the usage record — so `ai.tts({override:{provider:"azure"}})` is a
   *  legitimate, already-tested call with nothing to refuse. Guarding it broke that
   *  test, and the test was right. Speech routes by VOICE; the model is an engine hint
   *  each adapter interprets for itself. */
  function withOverride(
    base: TierSpec,
    override: Partial<TierSpec> | undefined,
    label: string,
  ): TierSpec {
    override = expandLatest(override); // F096
    assertOverrideProvider(base, override, label, providerNames);
    return { ...base, ...override };
  }

  /** Merge an override WITHOUT the provider/model guard, stating why in the call.
   *
   *  The guard exists because a foreign model id gets POSTED to the provider. Where
   *  the provider never sends spec.model, there is nothing to refuse and guarding
   *  breaks a legitimate call. That exemption is real — but until now a raw
   *  `{...base, ...override}` looked identical whether it was DELIBERATE or FORGOTTEN,
   *  and telling those two apart by counting call sites is exactly what failed three
   *  times in the fleet this week.
   *
   *  So the exemption gets a name and a mandatory reason, and a structural test
   *  forbids the raw spread everywhere else. `why` is unused at runtime on purpose:
   *  its whole job is to make a silent exemption impossible to write. */
  function mergeUnguarded(base: TierSpec, override: Partial<TierSpec> | undefined, why: string): TierSpec {
    void why;
    return { ...base, ...expandLatest(override) }; // F096
  }

  /** F083.4 — a voice route's override that names a DIFFERENT provider but no model.
   *  `mergeUnguarded` kept the base route's model, so `ai.tts({override:{provider:"azure"}})`
   *  was booked as `eleven_multilingual_v2` and `ai.transcribe({override:{provider:"mistral"}})`
   *  POSTED `whisper-1` to Mistral. The base model now never travels to another provider:
   *  the new provider's own label from `defaults` is used, and a provider with no entry
   *  refuses — we do not pick a priced model on the caller's behalf. */
  function voiceRoute(
    base: TierSpec,
    override: Partial<TierSpec> | undefined,
    defaults: Record<string, string>,
    label: string,
  ): TierSpec {
    const spec = mergeUnguarded(base, override, "routes by voice, not by model — the adapter never sends spec.model");
    if (!override?.provider || override.provider === base.provider || override.model) return spec;
    const model = defaults[override.provider];
    if (!model) {
      throw new Error(
        `${label}: override:{provider:"${override.provider}"} needs a model — pass override:{ provider:"${override.provider}", model:"…" }.`,
      );
    }
    return { ...spec, model };
  }

  function pickProvider(name: string): ProviderAdapter {
    // Object.hasOwn, not a bare lookup: `providers` inherits from Object.prototype, so
    // providers["constructor"] returns a FUNCTION and passes the !adapter check. The
    // caller then got "provider \"constructor\" does not support chat" instead of "no
    // provider adapter registered" — it fails closed, but on exactly the override path
    // F043.2 just fixed for giving a misleading message, so leaving it would be
    // inconsistent with that change.
    const adapter = Object.hasOwn(providers, name) ? providers[name] : undefined;
    if (!adapter) {
      throw new Error(
        `createAI: no provider adapter registered for "${name}". Registered: ${Object.keys(providers).join(", ") || "(none)"}`,
      );
    }
    return adapter;
  }

  /** Stamp call-context metadata the client owns onto the adapter's Usage:
   *  capability, tier, purpose, the wall-clock latency, and the timestamp. */
  function enrich(
    usage: Usage,
    capability: Capability,
    tier: Tier | undefined,
    purpose: string | undefined,
    latencyMs: number,
    labels: Record<string, string> | undefined,
  ): Usage {
    usage.capability = capability;
    if (tier) usage.tier = tier;
    if (purpose) usage.purpose = purpose;
    // F069.2 — client-wide labels (e.g. {byok, tenantId}) under the call's own; the
    // call wins on a shared key, so one request can still say something different.
    const merged = { ...cfg.labels, ...labels };
    if (Object.keys(merged).length > 0) usage.labels = merged;
    usage.latencyMs = Math.round(latencyMs);
    if (!usage.ts) usage.ts = new Date().toISOString();
    return usage;
  }

  /** F071.1 — report a FAILED attempt. Same invariant as report(): never throws into
   *  the call, and a sink without recordFailure simply never hears of failures. */
  async function reportFailure(f: Omit<CallFailure, "errorCode" | "errorKind" | "ts">, err: unknown): Promise<void> {
    if (!costSink?.recordFailure) return;
    try {
      await costSink.recordFailure({ ...f, ...classifyFailure(err), ts: new Date().toISOString() });
    } catch {
      // A broken sink must never crash a real AI call (F3.3 invariant).
    }
  }

  async function report(usage: Usage): Promise<void> {
    if (!costSink) return;
    try {
      await costSink.record(usage);
    } catch {
      // A broken sink must never crash a real AI call (F3.3 invariant).
    }
  }

  function toMessages(input: ChatInput): Message[] {
    if (input.messages && input.messages.length > 0) {
      // A top-level `system` must survive when `messages` is also supplied — prepend
      // it (unless the caller already leads with a system message) instead of
      // silently dropping it. Regression: system + messages → system was lost, so a
      // "return ONLY JSON" system instruction never reached the model (cms #4234).
      if (input.system && input.messages[0]?.role !== "system") {
        return [{ role: "system", content: input.system }, ...input.messages];
      }
      return input.messages;
    }
    const msgs: Message[] = [];
    if (input.system) msgs.push({ role: "system", content: input.system });
    msgs.push({ role: "user", content: input.prompt ?? "" });
    return msgs;
  }

  /** F022 — opt-in proactive availability gate. When cfg.availability.autoResolve
   *  is set, swap a known-suspended primary model to its configured fallback
   *  BEFORE dispatch (synchronous, registry-only — no I/O). Default off → the
   *  spec is returned untouched and behaviour is byte-identical. This sits in
   *  front of the reactive route-fallback below. */
  function applyAvailability(spec: TierSpec): TierSpec {
    if (!cfg.availability?.autoResolve) return spec;
    const r = resolveModel(spec.model, { fallback: cfg.availability.fallback, provider: spec.provider });
    return r.fellBack ? { ...spec, model: r.model } : spec;
  }

  /** F077.3 — a "-latest" model id floats: the provider can move it to a different
   *  (and dearer) model overnight, and Mistral echoes the alias back so the move is
   *  invisible. The tiers are pinned; this catches a caller's own override, fallback or
   *  defaults. Warn once per id (not per call — a chat loop must not flood the log),
   *  unless the caller opted in with allowFloating; strictPinning makes it an error.
   *  Returns whether the route floats, so the usage row can say so. */
  const warnedFloating = new Set<string>();
  function checkPinning(spec: TierSpec, allowFloating: boolean | undefined): boolean {
    if (!spec.model || !isFloatingRoute(spec.provider, spec.model) || allowFloating) return false;
    const key = `${spec.provider}:${spec.model}`;
    if (cfg.strictPinning) {
      throw new Error(
        `createAI: "${key}" floats (a -latest alias, or a provider that only serves latest) and strictPinning is on. Use a dated id ` +
          `(describeTier() names the pinned ones) or pass allowFloating: true for this call.`,
      );
    }
    if (!warnedFloating.has(key)) {
      warnedFloating.add(key);
      console.warn(
        `[@broberg/ai-sdk] "${key}" floats: the provider can move it to another model and price without a release. ` +
          `Pin a dated id, or pass allowFloating: true to say you mean it. (F077)`,
      );
    }
    return true;
  }

  /** Run a capability with an optional fallback chain. Tries the primary route,
   *  then each fallback (Tier or TierSpec) in order if the call errors. A budget
   *  breach propagates immediately (not a fallback trigger). On the first
   *  success: stamp Usage, settle the budget, report to the sink, return. */
  async function runCapability<R extends { usage: Usage }>(opts: {
    primary: TierSpec;
    fallback?: (Tier | TierSpec)[];
    capability: Capability;
    tier?: Tier;
    purpose?: string;
    labels?: Record<string, string>;
    allowFloating?: boolean;
    retryOn429?: boolean;
    estIn: number;
    estOut: number;
    invoke: (spec: TierSpec) => Promise<R>;
  }): Promise<R> {
    const retry429 = opts.retryOn429 ?? cfg.retryOn429 ?? true; // F089
    const routes: TierSpec[] = [
      applyAvailability(opts.primary),
      ...(opts.fallback ?? []).map((f) =>
        typeof f === "string" ? resolveTier(f, undefined, cfg.defaults) : f,
      ),
    ];
    let lastErr: unknown;
    for (let i = 0; i < routes.length; i++) {
      const spec = routes[i]!;
      const floating = checkPinning(spec, opts.allowFloating);
      await preflight(spec, opts.estIn, opts.estOut); // BudgetExceededError propagates
      for (let attempt = 0; attempt < 2; attempt++) {
      const t0 = performance.now();
      try {
        const res = await opts.invoke(spec);
        enrich(res.usage, opts.capability, i === 0 ? opts.tier : undefined, opts.purpose, performance.now() - t0, opts.labels);
        if (floating) res.usage.floating = true;
        await report(res.usage); // before settle: a failing budget store must not hide the cost
        await settle(res.usage);
        return res;
      } catch (e) {
        if (e instanceof BudgetStoreError) throw e; // the provider answered — no retry, no fallback
        lastErr = e; // try the next fallback route
        const labels = { ...cfg.labels, ...opts.labels };
        await reportFailure(
          {
            provider: spec.provider,
            model: spec.model,
            transport: spec.transport,
            capability: opts.capability,
            ...(i === 0 && opts.tier ? { tier: opts.tier } : {}),
            ...(opts.purpose ? { purpose: opts.purpose } : {}),
            ...(Object.keys(labels).length ? { labels } : {}),
            latencyMs: Math.round(performance.now() - t0),
          },
          e,
        );
        // F090 — the caller's own timeout/abort is not an outage: never retry it elsewhere.
        if (isCallerAbort(e)) throw e;
        // F089 — a 429 is a burst against a quota: wait what the provider asks (capped) and
        // try the SAME route once. Over the cap, or a second 429, goes on as before.
        const wait = attempt === 0 && retry429 ? retryWaitFor429(e) : undefined;
        if (wait !== undefined) {
          await new Promise((r) => setTimeout(r, wait));
          continue;
        }
        break;
      }
      }
    }
    throw lastErr;
  }

  /** F089 — how long to wait before the one retry on a 429, or undefined for "do not
   *  retry" (not a 429, or the provider asks for longer than RETRY_429_CAP_MS). */
  function retryWaitFor429(e: unknown): number | undefined {
    const err = e as { status?: number; retryAfterMs?: number } | null;
    if (err?.status !== 429) return undefined;
    const ms = err.retryAfterMs ?? RETRY_429_DEFAULT_MS;
    return ms <= RETRY_429_CAP_MS ? ms : undefined;
  }

  /** Whether a pre-first-token streaming error should fall back to the next
   *  route. Eligible: network/timeout/parse (no status) + 429 + 5xx. Hard 4xx
   *  bubbles up (no silent re-route) — sa contract #2565. */
  function eligibleForFallback(e: unknown): boolean {
    const status = (e as { status?: number } | null)?.status;
    if (status === undefined) return true;
    return status === 429 || status >= 500;
  }

  function errorEvent(e: unknown): ChatStreamEvent {
    const ev: ChatStreamEvent = {
      type: "error",
      message: e instanceof Error ? e.message : String(e),
    };
    const status = (e as { status?: number } | null)?.status;
    if (status !== undefined) ev.status = status;
    return ev;
  }

  /** Streaming chat with pre-stream fallback (F8.1). Yields ChatStreamEvents as
   *  the turn unfolds. Fallback re-routes only BEFORE the first text/tool_call
   *  event (deltas can't be un-emitted); once streaming has begun, an error is
   *  surfaced as an error event and the stream ends. Budget breaches propagate. */
  async function* chatStreamImpl(input: ChatInput): AsyncIterable<ChatStreamEvent> {
    input = chatInputSchema.parse(input);
    const abort = callAbort(input.signal, input.timeoutMs);
    const tier = input.tier ?? "smart";
    const messages = toMessages(input);
    const estIn = messages.reduce(
      (n, m) => n + estTokens(typeof m.content === "string" ? m.content : JSON.stringify(m.content)),
      0,
    );
    const estOut = input.maxTokens ?? 512;
    const routes: TierSpec[] = [
      resolveTier(tier, input.override, cfg.defaults, providerNames),
      ...(input.fallback ?? []).map((f) =>
        typeof f === "string" ? resolveTier(f, undefined, cfg.defaults) : f,
      ),
    ];

    let lastErr: unknown;
    for (let i = 0; i < routes.length; i++) {
      const spec = routes[i]!;
      const floating = checkPinning(spec, input.allowFloating);
      await preflight(spec, estIn, estOut); // BudgetExceededError propagates
      const adapter = pickProvider(spec.provider);
      if (!adapter.chatStream) {
        throw new Error(`createAI: provider "${spec.provider}" does not support streaming`);
      }
      const t0 = performance.now();
      let emitted = false;
      try {
        for await (const ev of adapter.chatStream({
          signal: abort.signal,
          messages,
          spec,
          tools: input.tools,
          maxTokens: input.maxTokens,
          temperature: input.temperature,
          reasoningEffort: input.reasoningEffort,
          responseFormat: input.responseFormat,
          // F043: these two were dropped here, so a streamed call could not cache even
          // after the adapter learned how. A chat UI streams every turn and repeats the
          // same system prompt each time — the call shape with the most to gain was the
          // one paying full price. Kept identical to the chat branch above on purpose.
          promptCacheKey: input.promptCacheKey,
          promptCache: input.promptCache ?? cfg.promptCache,
        })) {
          if (ev.type === "text" || ev.type === "tool_call") emitted = true;
          if (ev.type === "usage") {
            enrich(ev.usage, "chat", i === 0 ? tier : undefined, input.purpose, performance.now() - t0, input.labels);
            if (floating) ev.usage.floating = true;
            await report(ev.usage); // before settle: a failing budget store must not hide the cost
            await settle(ev.usage);
          }
          yield ev;
        }
        return; // stream completed cleanly
      } catch (raw) {
        if (raw instanceof BudgetStoreError) {
          yield errorEvent(raw); // the provider answered — no fallback
          return;
        }
        const e = abort.translate(raw, "ai.chatStream");
        lastErr = e;
        await reportFailure(
          {
            provider: spec.provider,
            model: spec.model,
            transport: spec.transport,
            capability: "chat",
            ...(i === 0 ? { tier } : {}),
            ...(input.purpose ? { purpose: input.purpose } : {}),
            ...(Object.keys({ ...cfg.labels, ...input.labels }).length ? { labels: { ...cfg.labels, ...input.labels } } : {}),
            latencyMs: Math.round(performance.now() - t0),
          },
          e,
        );
        if (emitted || isCallerAbort(e) || !eligibleForFallback(e)) {
          yield errorEvent(e); // mid-stream or hard error → surface + stop
          return;
        }
        // pre-first-token eligible error → try the next route
      }
    }
    yield errorEvent(lastErr);
  }

  /** Live transcription (F086.1). One route, no fallback — the audio iterator is consumed as
   *  it is sent, so a second route could not replay it. Every failure ends as an error event. */
  async function* transcribeStreamImpl(input: TranscribeStreamInput): AsyncIterable<TranscribeStreamEvent> {
    input = transcribeStreamInputSchema.parse(input);
    const spec = voiceRoute(DEFAULT_TRANSCRIBE_STREAM_SPEC, input.override, TRANSCRIBE_STREAM_MODEL_BY_PROVIDER, "transcribeStream"); // speech: routed by provider, the adapter never sends spec.model
    const floating = checkPinning(spec, input.allowFloating);
    await preflight(spec, 0, 0); // BudgetExceededError propagates
    const adapter = pickProvider(spec.provider);
    if (!adapter.transcribeStream) {
      throw new Error(`createAI: provider "${spec.provider}" does not support transcribeStream`);
    }
    const t0 = performance.now();
    try {
      for await (const ev of adapter.transcribeStream({
        audio: input.audio,
        sampleRate: input.sampleRate,
        language: input.language,
        delayMs: input.delayMs,
        phrases: input.phrases,
        timeoutMs: input.timeoutMs,
        signal: input.signal,
        spec,
      })) {
        if (ev.type === "done") {
          enrich(ev.usage, "transcribe", undefined, input.purpose, performance.now() - t0, input.labels);
          if (floating) ev.usage.floating = true;
          await settle(ev.usage);
          await report(ev.usage);
        }
        yield ev;
      }
    } catch (e) {
      await reportFailure(
        {
          provider: spec.provider,
          model: spec.model,
          transport: spec.transport,
          capability: "transcribe",
          ...(input.purpose ? { purpose: input.purpose } : {}),
          ...(Object.keys({ ...cfg.labels, ...input.labels }).length ? { labels: { ...cfg.labels, ...input.labels } } : {}),
          latencyMs: Math.round(performance.now() - t0),
        },
        e,
      );
      yield { type: "error", message: e instanceof Error ? e.message : String(e) };
    }
  }

  /** F107.1 — one live session, one route, no fallback (a conversation cannot be replayed elsewhere). */
  async function liveImpl(input: LiveInput): Promise<LiveSession> {
    input = liveInputSchema.parse(input);
    const wantUs = input.region === "us";
    const base: TierSpec = wantUs ? { ...DEFAULT_LIVE_SPEC, model: US_LIVE_MODEL } : DEFAULT_LIVE_SPEC;
    const spec = withOverride(base, input.override, "live");
    const floating = checkPinning(spec, input.allowFloating);
    await preflight(spec, 0, 0);
    const adapter = pickProvider(spec.provider);
    if (!adapter.live) throw new Error(`createAI: provider "${spec.provider}" does not support live — use override:{ provider:"vertex" }`);
    const region = input.region === "eu" || input.region === "us" ? (wantUs ? "us-central1" : undefined) : input.region;
    const t0 = performance.now();
    const labels = { ...cfg.labels, ...input.labels };
    const session = await adapter.live({
      system: input.system,
      language: input.language ?? "da-DK",
      voice: input.voice,
      tools: input.tools,
      hints: input.hints,
      turnDetection: input.turnDetection ?? "auto",
      outputSampleRate: input.outputSampleRate ?? 24000,
      region,
      idleTimeoutMs: input.idleTimeoutMs ?? 60000,
      spec,
    });
    const inner = session.events;
    return {
      ...session,
      events: {
        async *[Symbol.asyncIterator]() {
          for await (const ev of inner) {
            if (ev.type === "done") {
              enrich(ev.usage, "live", undefined, input.purpose, performance.now() - t0, input.labels);
              if (floating) ev.usage.floating = true;
              await settle(ev.usage);
              await report(ev.usage);
            }
            if (ev.type === "error") {
              await reportFailure(
                { provider: spec.provider, model: spec.model, transport: spec.transport, capability: "live",
                  ...(input.purpose ? { purpose: input.purpose } : {}),
                  ...(Object.keys(labels).length ? { labels } : {}),
                  latencyMs: Math.round(performance.now() - t0) },
                new Error(ev.message),
              );
            }
            yield ev;
          }
        },
      },
    };
  }

  /** Streaming TTS (F104.1). One route, no fallback: chunks already yielded cannot be taken back.
   *  Every failure ends as an error event. */
  async function* ttsStreamImpl(input: TtsStreamInput): AsyncIterable<TtsStreamEvent> {
    input = ttsStreamInputSchema.parse(input);
    const { voiceId } = checkVoice(input.voice, { fallback: input.voiceFallback, throwIfUnavailable: true });
    const spec = voiceRoute(DEFAULT_TTS_STREAM_SPEC, input.override, TTS_MODEL_BY_PROVIDER, "ttsStream");
    const floating = checkPinning(spec, input.allowFloating);
    await preflight(spec, input.text.length, 0); // BudgetExceededError propagates
    const adapter = pickProvider(spec.provider);
    if (!adapter.ttsStream) {
      throw new Error(`createAI: provider "${spec.provider}" does not support ttsStream — streaming speech is Azure only (override:{ provider:"azure" })`);
    }
    const t0 = performance.now();
    try {
      for await (const ev of adapter.ttsStream({
        text: input.text, voiceId, lang: input.lang, format: input.format, rate: input.rate,
        pronunciations: input.pronunciations, signal: input.signal, spec,
      })) {
        if (ev.type === "done") {
          enrich(ev.usage, "tts", undefined, input.purpose, performance.now() - t0, input.labels);
          if (floating) ev.usage.floating = true;
          await settle(ev.usage);
          await report(ev.usage);
        }
        yield ev;
        if (ev.type === "error") {
          await reportFailure(
            {
              provider: spec.provider, model: spec.model, transport: spec.transport, capability: "tts",
              ...(input.purpose ? { purpose: input.purpose } : {}),
              ...(Object.keys({ ...cfg.labels, ...input.labels }).length ? { labels: { ...cfg.labels, ...input.labels } } : {}),
              latencyMs: Math.round(performance.now() - t0),
            },
            new Error(ev.message),
          );
          return;
        }
      }
    } catch (e) {
      yield { type: "error", message: e instanceof Error ? e.message : String(e) };
    }
  }

  const client: AiClient = {
    async chat(input: ChatInput): Promise<ChatResult> {
      input = chatInputSchema.parse(input);
      const abort = callAbort(input.signal, input.timeoutMs);
      const tier = input.tier ?? "smart";
      const messages = toMessages(input);
      const estIn = messages.reduce(
        (n, m) => n + estTokens(typeof m.content === "string" ? m.content : JSON.stringify(m.content)),
        0,
      );
      return runCapability({
        primary: resolveTier(tier, input.override, cfg.defaults, providerNames),
        fallback: input.fallback,
        capability: "chat",
        tier,
        purpose: input.purpose,
        retryOn429: input.retryOn429,
        labels: input.labels,
        allowFloating: input.allowFloating,
        estIn,
        estOut: input.maxTokens ?? 512,
        invoke: async (spec) => {
          const adapter = pickProvider(spec.provider);
          if (!adapter.chat) throw new Error(`createAI: provider "${spec.provider}" does not support chat`);
          try {
            return await adapter.chat({ signal: abort.signal, messages, spec, tools: input.tools, maxTokens: input.maxTokens, temperature: input.temperature, reasoningEffort: input.reasoningEffort, responseFormat: input.responseFormat, promptCacheKey: input.promptCacheKey, promptCache: input.promptCache ?? cfg.promptCache });
          } catch (e) {
            throw abort.translate(e, "ai.chat");
          }
        },
      });
    },

    chatStream: chatStreamImpl,

    async vision(input: VisionInput): Promise<ChatResult> {
      input = visionInputSchema.parse(input);
      const tier = input.tier ?? VISION_DEFAULT_TIER;
      const messages: Message[] = buildVisionMessages(input);
      return runCapability({
        primary: resolveTier(tier, input.override, cfg.defaults, providerNames),
        fallback: input.fallback,
        capability: "vision",
        tier,
        purpose: input.purpose,
        retryOn429: input.retryOn429,
        labels: input.labels,
        allowFloating: input.allowFloating,
        estIn: estTokens(input.prompt) + 1000, // prompt + ~1k image payload
        estOut: input.maxTokens ?? 512,
        invoke: async (spec) => {
          const adapter = pickProvider(spec.provider);
          if (!adapter.vision) throw new Error(`createAI: provider "${spec.provider}" does not support vision`);
          return adapter.vision({ messages, spec, reasoningEffort: input.reasoningEffort, maxTokens: input.maxTokens, temperature: input.temperature });
        },
      });
    },

    async video(input: VideoInput): Promise<ChatResult> {
      input = videoInputSchema.parse(input);
      const tier = input.tier ?? VIDEO_DEFAULT_TIER;
      const messages: Message[] = buildVideoMessages(input);
      return runCapability({
        primary: resolveTier(tier, input.override, cfg.defaults, providerNames),
        fallback: input.fallback,
        capability: "video",
        tier,
        purpose: input.purpose,
        retryOn429: input.retryOn429,
        labels: input.labels,
        allowFloating: input.allowFloating,
        estIn: estTokens(input.prompt) + 4000, // prompt + video tokens (native video ≈ frames)
        estOut: 512,
        invoke: async (spec) => {
          const adapter = pickProvider(spec.provider);
          // Video routes through the vision method — same multimodal message path.
          if (!adapter.vision) throw new Error(`createAI: provider "${spec.provider}" does not support video`);
          return adapter.vision({ messages, spec });
        },
      });
    },

    async translate(input: TranslateInput): Promise<TranslateResult> {
      input = translateInputSchema.parse(input);
      const tier = input.tier ?? TRANSLATE_DEFAULT_TIER;
      const messages: Message[] = buildTranslateMessages(input);
      const estIn = estTokens(input.text) + 40;
      const res = await runCapability<TranslateResult>({
        primary: resolveTier(tier, input.override, cfg.defaults, providerNames),
        fallback: input.fallback,
        capability: "translate",
        tier,
        purpose: input.purpose,
        retryOn429: input.retryOn429,
        labels: input.labels,
        allowFloating: input.allowFloating,
        estIn,
        estOut: estIn,
        invoke: async (spec) => {
          const adapter = pickProvider(spec.provider);
          // A dedicated translation engine (F032, e.g. DeepL) is preferred when the
          // resolved provider implements it — its `to`/`from` are provider-specific
          // codes, not the free-form names the chat prompt-contract accepts.
          if (adapter.translate) return adapter.translate({ text: input.text, to: input.to, from: input.from, spec });
          if (!adapter.chat) throw new Error(`createAI: provider "${spec.provider}" does not support chat (translate routes through chat)`);
          return adapter.chat({ messages, spec });
        },
      });
      return { text: res.text, usage: res.usage };
    },

    async image(input: ImageInput): Promise<ImageResult> {
      input = imageInputSchema.parse(input);
      // Normalize the `lora` shorthand into the loras array.
      const loras = [
        ...(input.loras ?? []),
        ...(input.lora ? [{ path: input.lora }] : []),
      ];
      // Route by what's supplied (override still wins): `referenceImages` → the EU
      // BFL FLUX 2 multi-reference endpoint (F023.5, no training step); a `finetune`
      // id → the EU BFL finetuned-portrait endpoint (F023); LoRAs → flux-lora (F021,
      // flux/schnell can't merge LoRAs); else the plain image route.
      const base = input.referenceImages?.length
        ? DEFAULT_BFL_REFERENCE_SPEC
        : input.finetune
          ? DEFAULT_BFL_FINETUNE_SPEC
          : loras.length > 0
            ? DEFAULT_LORA_IMAGE_SPEC
            : DEFAULT_IMAGE_SPEC;
      return runCapability({
        primary: withOverride(base, input.override, "image"),
        fallback: input.fallback,
        capability: "image",
        purpose: input.purpose,
        retryOn429: input.retryOn429,
        labels: input.labels,
        allowFloating: input.allowFloating,
        estIn: 0, // image cost is not token-based
        estOut: 0,
        invoke: async (spec) => {
          const adapter = pickProvider(spec.provider);
          if (!adapter.image) throw new Error(`createAI: provider "${spec.provider}" does not support image`);
          // `extra` is a fal body passthrough; a route that would drop it silently is refused.
          if (input.extra && spec.provider !== "fal") {
            throw new Error(`ai.image: \`extra\` is only supported on the fal route, not "${spec.provider}"`);
          }
          return adapter.image({
            prompt: input.prompt,
            spec,
            width: input.width,
            height: input.height,
            loras: loras.length ? loras : undefined,
            finetune: input.finetune,
            finetuneStrength: input.finetuneStrength,
            referenceImages: input.referenceImages,
            seed: input.seed,
            outputFormat: input.outputFormat,
            safetyTolerance: input.safetyTolerance,
            retryOnBlack: input.retryOnBlack,
            extra: input.extra,
          });
        },
      });
    },

    async animate(input: AnimateInput): Promise<AnimateResult> {
      input = animateInputSchema.parse(input);
      // The audio directive is decided per RESOLVED route, INSIDE invoke — not here.
      // Built up front it would be computed before withOverride and before any
      // fallback, i.e. from a spec the call may never use: exactly the gap between
      // what we say and what we send that F045 is about.
      const basePrompt = input.prompt?.trim() ?? "";
      return runCapability({
        primary: withOverride(DEFAULT_ANIMATE_SPEC, input.override, "animate"),
        fallback: input.fallback,
        capability: "animate",
        purpose: input.purpose,
        retryOn429: input.retryOn429,
        labels: input.labels,
        allowFloating: input.allowFloating,
        estIn: 0, // video cost is per-second, not token-based
        estOut: 0,
        invoke: async (spec) => {
          const adapter = pickProvider(spec.provider);
          if (!adapter.animate) throw new Error(`createAI: provider "${spec.provider}" does not support animate`);
          const silent = input.audio === false;
          // F079.6 — "no sound" must mean no audio track. A route that always makes sound
          // and has no switch would ship one anyway, so it refuses instead.
          if (silent && routeHasAudio(spec) && !canSilenceAudio(spec)) {
            throw new Error(
              `createAI: animate route "${spec.provider}:${spec.model}" cannot switch audio off. ` +
                `For a silent clip use override:{ provider:"bfl", model:"flux-3-video" }.`,
            );
          }
          const prompt = routeHasAudio(spec) && !silent
            ? `${basePrompt} ${ANIMATE_AUDIO_DIRECTIVE}`.trim()
            : basePrompt;
          return adapter.animate({
            image: input.image,
            prompt: prompt || undefined,
            durationSec: input.durationSec,
            resolution: input.resolution,
            ...(silent ? { audio: false } : {}),
            spec,
          });
        },
      });
    },

    async trainStyle(input: TrainStyleInput): Promise<TrainStyleResult> {
      input = trainStyleInputSchema.parse(input);
      return runCapability({
        primary: withOverride(DEFAULT_TRAINSTYLE_SPEC, input.override, "trainStyle"),
        fallback: input.fallback,
        capability: "trainStyle",
        purpose: input.purpose,
        retryOn429: input.retryOn429,
        labels: input.labels,
        allowFloating: input.allowFloating,
        estIn: 0, // training is priced flat by fal, not token-based
        estOut: 0,
        invoke: async (spec) => {
          const adapter = pickProvider(spec.provider);
          if (!adapter.trainStyle)
            throw new Error(`createAI: provider "${spec.provider}" does not support trainStyle`);
          return adapter.trainStyle({
            images: input.images,
            spec,
            isStyle: input.isStyle,
            triggerWord: input.triggerWord,
            steps: input.steps,
            createMasks: input.createMasks,
          });
        },
      });
    },

    async ocr(input: OcrInput): Promise<OcrResult> {
      input = ocrInputSchema.parse(input);
      return runCapability({
        primary: withOverride(DEFAULT_OCR_SPEC, input.override, "ocr"),
        fallback: input.fallback,
        capability: "ocr",
        purpose: input.purpose,
        retryOn429: input.retryOn429,
        labels: input.labels,
        allowFloating: input.allowFloating,
        estIn: 0, // OCR cost is per-page, not token-based
        estOut: 0,
        invoke: async (spec) => {
          const adapter = pickProvider(spec.provider);
          if (!adapter.ocr) throw new Error(`createAI: provider "${spec.provider}" does not support ocr`);
          return adapter.ocr({ document: input.document, mimeType: input.mimeType, spec });
        },
      });
    },

    async moderate(input: ModerationInput): Promise<ModerationResult> {
      input = moderationInputSchema.parse(input);
      const items = Array.isArray(input.input) ? input.input : [input.input];
      return runCapability({
        primary: withOverride(DEFAULT_MODERATION_SPEC, input.override, "moderate"),
        fallback: input.fallback,
        capability: "moderation",
        purpose: input.purpose,
        retryOn429: input.retryOn429,
        labels: input.labels,
        allowFloating: input.allowFloating,
        estIn: items.reduce((n, s) => n + estTokens(s), 0),
        estOut: 0,
        invoke: async (spec) => {
          const adapter = pickProvider(spec.provider);
          if (!adapter.moderate) throw new Error(`createAI: provider "${spec.provider}" does not support moderation`);
          return adapter.moderate({ input: items, spec });
        },
      });
    },

    async search(req, opts) {
      const labels = { ...cfg.labels, ...req.labels };
      return webSearch({ ...req, ...(Object.keys(labels).length ? { labels } : {}) }, { ...opts, ...(cfg.byok ? { byok: true } : {}), ...(costSink ? { costSink } : {}) });
    },

    async judge(input: JudgeInput): Promise<JudgeResult> {
      input = judgeInputSchema.parse(input);
      const stateText = typeof input.state === "string" ? input.state : JSON.stringify(input.state);
      return runCapability({
        primary: withOverride(judgeSpec, input.override, "judge"),
        fallback: input.fallback,
        capability: "judge",
        purpose: input.purpose,
        retryOn429: input.retryOn429,
        labels: input.labels,
        allowFloating: input.allowFloating,
        estIn: estTokens(stateText) + estTokens(JSON.stringify(input.questions)) + (input.images?.length ?? 0) * 100, // ~85 tokens per image, measured
        estOut: 0, // output tokens are free on Jev
        invoke: async (spec) => {
          const adapter = pickProvider(spec.provider);
          if (!adapter.judge) throw new Error(`createAI: provider "${spec.provider}" does not support judge`);
          return adapter.judge({ state: input.state, questions: input.questions, images: input.images, verifyImages: input.verifyImages, spec });
        },
      });
    },

    async vectorize(input: VectorizeInput): Promise<VectorizeResult> {
      input = vectorizeInputSchema.parse(input);
      return runCapability({
        primary: withOverride(DEFAULT_VECTORIZE_SPEC, input.override, "vectorize"),
        fallback: input.fallback,
        capability: "vectorize",
        purpose: input.purpose,
        retryOn429: input.retryOn429,
        labels: input.labels,
        estIn: 0,
        estOut: 0,
        invoke: async (spec) => {
          const adapter = pickProvider(spec.provider);
          if (!adapter.vectorize) throw new Error(`createAI: provider "${spec.provider}" does not support vectorize`);
          return adapter.vectorize({ image: input.image, shapeStacking: input.shapeStacking, spec });
        },
      });
    },

    async podcast(input: PodcastInput): Promise<PodcastResult> {
      input = podcastInputSchema.parse(input);
      // Map each manuscript turn to a {text, voiceId} dialogue input.
      const inputs = input.script.map((turn) => {
        const mapped = input.voices[turn.speaker];
        if (!mapped) throw new Error(`ai.podcast: no voice mapped for speaker "${turn.speaker}"`);
        // F037: refuse a voice we know is retired. No fallback here on purpose —
        // silently collapsing two speakers onto one voice ruins a dialogue, so a
        // dead voice in a cast is a refusal, not a degradation.
        const res = checkVoice(mapped); // curated name → voiceId
        if (!res.ok) throw new VoiceUnavailableError(mapped, `${res.reason} — speaker "${turn.speaker}"`, res.provider);
        return { text: turn.text, voiceId: res.voiceId };
      });
      const chars = input.script.reduce((n, t) => n + t.text.length, 0);
      return runCapability({
        primary: mergeUnguarded(DEFAULT_PODCAST_SPEC, input.override, "routes by voice, not by model — the adapter never sends spec.model"),
        fallback: input.fallback,
        capability: "podcast",
        purpose: input.purpose,
        retryOn429: input.retryOn429,
        labels: input.labels,
        allowFloating: input.allowFloating,
        estIn: chars, // per-character cost (not token-based)
        estOut: 0,
        invoke: async (spec) => {
          const adapter = pickProvider(spec.provider);
          if (!adapter.dialogue) throw new Error(`createAI: provider "${spec.provider}" does not support podcast/dialogue`);
          return adapter.dialogue({ inputs, format: input.format, pronunciations: input.pronunciations, spec });
        },
      });
    },

    async tts(input: TtsInput): Promise<PodcastResult> {
      input = ttsInputSchema.parse(input);
      // F037: gate the voice BEFORE the call path. Resolving here rather than inside
      // invoke() means a refusal is immediate and cannot be mistaken for a provider
      // failure and retried against the fallback chain.
      const { voiceId } = checkVoice(input.voice, { fallback: input.voiceFallback, throwIfUnavailable: true });
      return runCapability({
        primary: voiceRoute(DEFAULT_TTS_SPEC, input.override, TTS_MODEL_BY_PROVIDER, "tts"),
        fallback: input.fallback,
        capability: "tts",
        purpose: input.purpose,
        retryOn429: input.retryOn429,
        labels: input.labels,
        allowFloating: input.allowFloating,
        estIn: input.text.length, // per-character cost
        estOut: 0,
        invoke: async (spec) => {
          const adapter = pickProvider(spec.provider);
          if (!adapter.tts) throw new Error(`createAI: provider "${spec.provider}" does not support tts`);
          return adapter.tts({
            text: input.text, voiceId, lang: input.lang, format: input.format, rate: input.rate,
            pronunciations: input.pronunciations, wordTimings: input.wordTimings, spec,
          });
        },
      });
    },

    async embedding(input: EmbeddingInput): Promise<EmbeddingResult> {
      input = embeddingInputSchema.parse(input);
      const tier = input.tier ?? EMBEDDING_DEFAULT_TIER;
      const text = Array.isArray(input.text) ? input.text : [input.text];
      return runCapability({
        primary: resolveTier(tier, input.override, cfg.defaults, providerNames),
        fallback: input.fallback,
        capability: "embedding",
        tier,
        purpose: input.purpose,
        retryOn429: input.retryOn429,
        labels: input.labels,
        allowFloating: input.allowFloating,
        estIn: text.reduce((n, t) => n + estTokens(t), 0),
        estOut: 0,
        invoke: async (spec) => {
          const adapter = pickProvider(spec.provider);
          if (!adapter.embedding) throw new Error(`createAI: provider "${spec.provider}" does not support embedding`);
          const r = await adapter.embedding({ input: text, spec });
          // F095 — every route says which model and how long, so a consumer can store
          // both next to the vector and know when a model change forces a re-index.
          return { ...r, model: r.usage.model, dimensions: r.vectors[0]?.length ?? 0 };
        },
      });
    },

    async transcribe(input: TranscribeInput): Promise<TranscribeResult> {
      input = transcribeInputSchema.parse(input);
      const audio = await resolveAudio(input.audio);
      return runCapability({
        primary: voiceRoute(DEFAULT_TRANSCRIBE_SPEC, input.override, TRANSCRIBE_MODEL_BY_PROVIDER, "transcribe"),
        fallback: input.fallback,
        capability: "transcribe",
        purpose: input.purpose,
        retryOn429: input.retryOn429,
        labels: input.labels,
        allowFloating: input.allowFloating,
        estIn: 0,
        estOut: 0,
        invoke: async (spec) => {
          const adapter = pickProvider(spec.provider);
          if (!adapter.transcribe) throw new Error(`createAI: provider "${spec.provider}" does not support transcribe`);
          const timestamps =
            input.timestamps === undefined
              ? undefined
              : Array.isArray(input.timestamps)
                ? input.timestamps
                : [input.timestamps];
          const r = await adapter.transcribe({ audio, language: input.language, durationSec: input.durationSec, phrases: input.phrases, timestamps, spec });
          return applyTranscriptCorrections(r, input.corrections); // F102
        },
      });
    },

    transcribeStream: transcribeStreamImpl,
    live: liveImpl,
    ttsStream: ttsStreamImpl,

    batch: {
      async submit(input: { requests: BatchRequestItem[]; override?: TierSpec }): Promise<BatchJob> {
        const spec = withOverride(DEFAULT_BATCH_SPEC, input.override, "batch");
        const adapter = pickProvider(spec.provider);
        if (!adapter.batchSubmit) throw new Error(`createAI: provider "${spec.provider}" does not support batch`);
        return adapter.batchSubmit({ items: input.requests, spec });
      },
      async status(jobId: string, override?: TierSpec): Promise<BatchJob> {
        const spec = withOverride(DEFAULT_BATCH_SPEC, override, "batch.status");
        const adapter = pickProvider(spec.provider);
        if (!adapter.batchStatus) throw new Error(`createAI: provider "${spec.provider}" does not support batch`);
        return adapter.batchStatus({ jobId, spec });
      },
      async results(jobId: string, override?: TierSpec): Promise<BatchResultItem[]> {
        const spec = withOverride(DEFAULT_BATCH_SPEC, override, "batch.results");
        const adapter = pickProvider(spec.provider);
        if (!adapter.batchResults) throw new Error(`createAI: provider "${spec.provider}" does not support batch`);
        return adapter.batchResults({ jobId, spec });
      },
    },

    // Replaced below with the real prompt-contracts (needs the client itself).
    contracts: undefined as unknown as AiClient["contracts"],
    secondOpinion: (input) => runSecondOpinion(client, input),
  };

  client.contracts = makeContracts(client);
  return client;
}
