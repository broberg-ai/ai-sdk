// Per-SECOND and per-IMAGE prices (F050) — the media half of the price table.
//
// Why this file exists at all. Until F050 these numbers lived as four private
// `const` tables inside four adapters (gemini, vertex, fal, bfl). super measured
// the consequence against 0.38.0: `pricingFreshness()` answered `{stale:false}`
// while the table it measures is `per_1m_tokens` on all 448 rows — so the API
// built to catch price drift reported "fresh" about numbers it structurally could
// not see, and `getModelPrice("veo-3.1-generate-preview")` was `undefined`. From
// a call site, "covered and fresh" and "not covered at all" looked identical.
//
// These prices are HAND-MAINTAINED and the monthly job cannot refresh them: the
// vendors publish them on marketing pages, not in a catalogue API (OpenRouter,
// which backs the token table, carries no video or image model). That is exactly
// why `checkedAt` here is a date a HUMAN typed, and why it is a separate field
// rather than inherited from the token snapshot — an inherited date would make an
// un-revised number look freshly verified every time the token job ran.
//
// The numbers themselves are UNCHANGED by this move, on purpose (F050 non-goal):
// Veo $0.40/s and Kling $0.07/s were independently confirmed by super on 0.38.0,
// and a refactor that silently repriced a call would be a worse bug than the
// blindness it fixes. A test pins them.

/** A price that is not per-token.
 *
 *  Six units, not the two F050 was carded for. The form-forbidding test found ten
 *  MORE hand-written price constants than super's report named — speech billed per
 *  1000 characters, transcription per audio-minute, OCR per page, a flat LoRA
 *  training fee, and two more per-image tables. Moving only the four that had been
 *  noticed would have left `caveats` reporting "covered" while four other units sat
 *  in four adapters' private constants: the same blindness, one unit along. */
export type MediaUnit = "per_sec" | "per_image" | "per_1k_chars" | "per_min" | "per_page" | "per_training";

export interface MediaPrice {
  unit: MediaUnit;
  /** USD per second (video) or per generated image. */
  usd: number;
  /** ISO date a HUMAN last checked this against the vendor's published price.
   *  Not derived from the monthly token job — that job never sees these. */
  checkedAt: string;
  /** Where the number comes from, so the next person can re-check it. */
  source: string;
}

/** When a human last walked the whole media table against vendor pricing pages.
 *
 *  ONE date for the table rather than trusting every row's own: a row added later
 *  with a fresh date would otherwise pull the table's average forward while the
 *  older rows sat unrevised. Freshness reads the OLDEST answer, and this is it. */
// Re-verified 2026-11-17 row by row against each vendor's current page (37 rows, none
// moved). Found then: the Gemini-API Veo models were SHUT DOWN 2026-10-22 (Google's
// deprecations page) — their rows below now only price the Vertex route; DeepL publishes
// no official API price any more (row kept, unconfirmed); fal FLUX bills per megapixel
// rounded up, so a 1024² image may bill as 2 MP (unresolved).
//
// Re-read 2026-12-23 against each vendor's current page; no number moved. Google TTS and
// BFL's FLUX 3.1 row were read in the same pass. NOT confirmable that day, kept unchanged:
//   - deepl:translate — DeepL's page shows subscriptions, no per-character API price
//   - mistral:voxtral-mini-2507 / -2602 / -latest — the docs page no longer shows a price
//   - mistral:image_generation — still not on Mistral's own pages
//   - bfl:flux-pro-1.1-ultra-finetuned — BFL's page lists the model without a finetuned price
// Also read: OpenAI has SHUT DOWN gpt-image-1 (2026-10-23) and retires whisper-1 on 2027-02-26.
export const MEDIA_PRICING_CHECKED_AT = "2026-12-23";

/** Veo per-second USD. Re-read 2026-11-17 on cloud.google.com/vertex-ai/generative-ai/pricing
 *  (720p rates). The consumer Gemini API SHUT DOWN these models 2026-10-22 (and the
 *  3.0 ids 2026-06-30) — a call there now 404s, so the `gemini:` rows price nothing
 *  live; the `vertex:` rows are the ones that bill. */
const VEO_PER_SEC: Record<string, { usd: number; source: string }> = {
  "veo-3.1-generate-preview": { usd: 0.4, source: "ai.google.dev/gemini-api/docs/pricing — video with audio, 720p/1080p (4K = 0.60)" },
  "veo-3.1-fast-generate-preview": { usd: 0.1, source: "ai.google.dev/gemini-api/docs/pricing — 720p (1080p = 0.12, 4K = 0.30)" },
  "veo-3.1-lite-generate-preview": { usd: 0.05, source: "ai.google.dev/gemini-api/docs/pricing — 720p (1080p = 0.08)" },
  "veo-3.0-generate-001": { usd: 0.4, source: "ai.google.dev/gemini-api/docs/pricing" },
  "veo-3.0-fast-generate-001": { usd: 0.1, source: "ai.google.dev/gemini-api/docs/pricing" },
};

const veoRows = (provider: string): Record<string, MediaPrice> =>
  Object.fromEntries(
    Object.entries(VEO_PER_SEC).map(([model, v]) => [
      `${provider}:${model}`,
      { unit: "per_sec" as const, usd: v.usd, checkedAt: MEDIA_PRICING_CHECKED_AT, source: v.source },
    ]),
  );

/** Every non-token price the SDK bills from, keyed `provider:model`. */
export const MEDIA_PRICING: Record<string, MediaPrice> = {
  // F092 — no `gemini:` Veo rows: Google shut those models down 2026-10-22, and a price
  // row for a dead model invites someone to route to it. Vertex still serves Veo.
  ...veoRows("vertex"),

  // fal video — fal's OFFICIAL published per-second rate, not a guess. Kling 2.5
  // Turbo Pro i2v is the blessed FAL_KEY-only image→video route: $0.35 for the
  // first 5 s + $0.07/additional s = a flat $0.07/s at 1080p.
  "fal:fal-ai/kling-video/v2.5-turbo/pro/image-to-video": {
    unit: "per_sec",
    usd: 0.07,
    checkedAt: MEDIA_PRICING_CHECKED_AT,
    source: "fal.ai/models/fal-ai/kling-video/v2.5-turbo/pro/image-to-video",
  },

  // fal images — ESTIMATES. fal bills by megapixel and changes often; fal returns
  // no price with the result, so a call costed from these carries
  // `costBasis: "estimated"`. Override per call with config.pricePerImage.
  "fal:fal-ai/flux/schnell": { unit: "per_image", usd: 0.003, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "fal.ai pricing — estimate, billed by megapixel" },
  "fal:fal-ai/flux/dev": { unit: "per_image", usd: 0.025, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "fal.ai pricing — estimate, billed by megapixel" },
  "fal:fal-ai/flux-lora": { unit: "per_image", usd: 0.035, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "fal.ai/models/fal-ai/flux-lora — $0.035/MP (was 0.025 until 2026-10-11), billed by megapixel" },
  "fal:fal-ai/flux-pro": { unit: "per_image", usd: 0.05, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "fal.ai pricing — estimate, billed by megapixel" },
  "fal:fal-ai/recraft/v4.1/text-to-image": { unit: "per_image", usd: 0.035, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "fal.ai/models/fal-ai/recraft/v4.1/text-to-image — \"$0.035 per image\" (read 2026-11-30; may be for the default input)" },
  "fal:fal-ai/flux-pro/v1.1": { unit: "per_image", usd: 0.04, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "fal.ai pricing — estimate, billed by megapixel" },

  // F079 — FLUX 3 Video on api.eu.bfl.ai. Fallback only: BFL reports the settled cost
  // in get_result. MEASURED 20/10 2026: a 5 s hd i2v clip settled at 75 credits = $0.75.
  // Higher resolutions (fhd/qhd/uhd) are not measured and cost more.
  "bfl:flux-3-video": {
    unit: "per_sec",
    usd: 0.15,
    checkedAt: MEDIA_PRICING_CHECKED_AT,
    source: "measured 2026-10-20: get_result cost 75 credits for a 5 s hd clip (hd only)",
  },

  // F079.3 — FLUX 3 Image + Klein. MEASURED 2026-11-12 at 1024×1024 ("1k"): BFL reported
  // 4.8 and 0.9 credits, and the /v1/credits balance fell by exactly 5.7. A normal call is
  // `costBasis: "reported"` and never reads these rows; larger resolutions cost more.
  "bfl:flux-3-image": {
    unit: "per_image",
    usd: 0.048,
    checkedAt: MEDIA_PRICING_CHECKED_AT,
    source: "measured 2026-11-12: submit cost 4.8 credits at 1024x1024, /v1/credits delta matched",
  },
  // F109 — FLUX 3.1 Image. MEASURED 2026-12-07: the EU host refuses it («FLUX 3.1 deployment 'flux-3-1-image' is
  // unavailable in this region», 503); the global host routed it to api.us10.bfl.ai and the submit reported 1.5 credits
  // at 1.05 MP. That is a US price — the EU price is unknown until BFL deploys 3.1 there. Fallback only (BFL reports cost).
  "bfl:flux-3.1-image": {
    unit: "per_image",
    usd: 0.015,
    checkedAt: MEDIA_PRICING_CHECKED_AT,
    source: "bfl.ai/pricing — Fast 1K $0.015 list price (25% off until 31 Dec 2026), read 2026-12-23; measured 2026-12-07 on BFL's global host (US): submit cost 1.5 credits at 1024x1024; EU host answered 503 unavailable",
  },
  "bfl:flux-3-image-klein": {
    unit: "per_image",
    usd: 0.009,
    checkedAt: MEDIA_PRICING_CHECKED_AT,
    source: "measured 2026-11-12: submit cost 0.9 credits at 1024x1024, /v1/credits delta matched",
  },

  // BFL — the fallback only. BFL RETURNS the real billed cost in credits, so a
  // normal call is `costBasis: "reported"` and never reads this row.
  "bfl:flux-pro-1.1-ultra-finetuned": {
    unit: "per_image",
    usd: 0.06,
    checkedAt: MEDIA_PRICING_CHECKED_AT,
    source: "bfl.ai/pricing — estimate; used only when BFL omits the credit cost",
  },

  // Gemini images — billed per image, not per token. Google's price RISES with
  // resolution; these are the common 1K/1024px default.
  "gemini:gemini-2.5-flash-image": { unit: "per_image", usd: 0.039, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "ai.google.dev/gemini-api/docs/pricing — 'nano-banana', 1024px = 1290 tok" },
  "gemini:gemini-3.1-flash-image": { unit: "per_image", usd: 0.067, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "ai.google.dev/gemini-api/docs/pricing — 1K; 2K=0.101, 4K=0.151" },
  "gemini:gemini-3.1-flash-image-preview": { unit: "per_image", usd: 0.067, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "ai.google.dev/gemini-api/docs/pricing — 1K; 2K=0.101, 4K=0.151" },
  "gemini:gemini-3-pro-image": { unit: "per_image", usd: 0.134, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "ai.google.dev/gemini-api/docs/pricing — premium; 1K/2K=0.134, 4K=0.24" },
  "gemini:gemini-3-pro-image-preview": { unit: "per_image", usd: 0.134, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "ai.google.dev/gemini-api/docs/pricing — premium; was mistakenly the flash price once" },

  // OpenRouter images — the FALLBACK only. OpenRouter usually returns usage.cost.
  // F070 — Recraft's own API, docs read 2026-10-07: "$0.01" per vectorize request.
  "recraft:vectorize": { unit: "per_image", usd: 0.01, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "recraft.ai/docs/api-reference/endpoints — vectorize $0.01 per request (read 2026-10-07)" },
  "openrouter:recraft/recraft-v4.1": { unit: "per_image", usd: 0.035, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "openrouter.ai/recraft/recraft-v4.1 — fallback when usage.cost is omitted" },
  "openrouter:recraft/recraft-v4.1-vector": { unit: "per_image", usd: 0.08, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "openrouter.ai/recraft/recraft-v4.1-vector — fallback when usage.cost is omitted" },
  // F063: OpenRouter prices Recraft per image-token; both rows above are that rate
  // x 4175 tokens/image exactly, so these use the same factor (measured 27/9 off
  // /api/v1/models?output_modalities=image).
  "openrouter:recraft/recraft-v4.1-pro-vector": { unit: "per_image", usd: 0.3, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "openrouter.ai/api/v1/models, measured 2026-09-27 — image_token 7.186e-5 x 4175; fallback when usage.cost is omitted" },
  "openrouter:recraft/recraft-v4.1-pro": { unit: "per_image", usd: 0.21, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "openrouter.ai/api/v1/models, measured 2026-09-27 — image_token 5.030e-5 x 4175; fallback when usage.cost is omitted" },

  // Speech OUT — billed per 1000 characters of input text.
  "azure:tts": { unit: "per_1k_chars", usd: 0.015, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "prices.azure.com retail API, westeurope — S1 Neural TTS $15/1M chars (HD voices $22/1M)" },
  // F106 — Google Cloud Text-to-Speech, read from cloud.google.com/text-to-speech/pricing itself 2026-12-03 (rows quoted:
  // Chirp 3: HD sku F977-2280-6F1B US$30 per 1 million chars; Neural2 sku FEBD-04B6-769B US$16; WaveNet sku 9D01-5995-B545 US$4;
  // Standard US$4). Billed per character sent; SSML tags count. Free tiers (1M / 1M / 4M / 4M chars) are NOT netted off.
  "google:tts-chirp3-hd": { unit: "per_1k_chars", usd: 0.03, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "cloud.google.com/text-to-speech/pricing — Chirp 3: HD US$30 per 1M chars (read 2026-12-23)" },
  "google:tts-neural2": { unit: "per_1k_chars", usd: 0.016, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "cloud.google.com/text-to-speech/pricing — Neural2 US$16 per 1M chars (read 2026-12-23)" },
  "google:tts-wavenet": { unit: "per_1k_chars", usd: 0.004, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "cloud.google.com/text-to-speech/pricing — WaveNet US$4 per 1M chars (read 2026-12-23)" },
  "google:tts-standard": { unit: "per_1k_chars", usd: 0.004, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "cloud.google.com/text-to-speech/pricing — Standard US$4 per 1M chars (read 2026-12-23)" },
  "elevenlabs:tts": { unit: "per_1k_chars", usd: 0.08, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "elevenlabs.io/pricing/api — v3 Text to Speech $0.08/1k chars (the adapter uses eleven_v3)" },

  // Translation — per 1000 characters. Free tier (":fx" key, within quota) is truly $0;
  // this rate only bites past the Pro allowance.
  "deepl:translate": { unit: "per_1k_chars", usd: 0.0217, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "deepl.com/pro-api — ESTIMATE, conflicting tier reports; verify before a budget decision" },

  // Speech IN — billed per audio-minute.
  // F105.1 — Speech real-time STT (the stream route): "S1 Speech To Text" $1.00/hour in Sweden Central
  // (Azure Retail Prices API, read 2026-11-30, effective 2026-02-01). The batch/fast row below is cheaper.
  "azure:stt-stream": { unit: "per_min", usd: 1 / 60, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "prices.azure.com retail API, Sweden Central — S1 Speech To Text $1.00/hour, read 2026-11-30" },
  "azure:stt": { unit: "per_min", usd: 0.006, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "prices.azure.com retail API, westeurope — Fast Transcription $0.36/hour; the adapter calls transcriptions:transcribe (fast). $1/h was the real-time rate we do not use" },
  // F033.3 — gpt-image-1. Fallback per-image = medium quality, 1024x1024 (OpenAI list
  // $0.042); the adapter normally prices the REPORTED tokens instead (rates below).
  // From OpenAI's published price list — NOT live-measured (no call made yet).
  "openai:gpt-image-1": { unit: "per_image", usd: 0.042, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "openai.com/api/pricing — gpt-image-1 medium 1024x1024; not live-measured" },
  "openai:whisper-1": { unit: "per_min", usd: 0.006, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "openai.com/api/pricing — Whisper" },
  "mistral:voxtral-mini-latest": { unit: "per_min", usd: 0.003, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "docs.mistral.ai/models/voxtral-mini-transcribe-26-02 — alias of voxtral-mini-2602, $0.003/min" },
  "mistral:voxtral-mini-2507": { unit: "per_min", usd: 0.002, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "mistral.ai/pricing — Voxtral; deprecated 2026-02-27, docs no longer show a price (NOT re-verifiable 2026-10-11)" },
  "mistral:voxtral-mini-2602": { unit: "per_min", usd: 0.003, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "docs.mistral.ai/models/voxtral-mini-transcribe-26-02 — $0.003/min (was 0.002 until 2026-10-11)" },
  // F083 — read 2026-10-25 from Mistral's model pages (stated in source; the table keeps one checkedAt).
  // F084 — Mistral's image_generation tool. NOT on mistral.ai/pricing ("tool APIs are
  // priced per call"); two third-party guides (puter.com, curlscape.com, read 2026-10-27)
  // give $100 per 1,000 images on top of tokens. Booked "estimated" until Mistral confirms.
  "mistral:image_generation": { unit: "per_image", usd: 0.1, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "third-party (puter.com, curlscape.com) $100/1k images — not on mistral.ai/pricing (read 2026-10-27)" },
  // F085.1 — Mistral deprecation mail 30/10 2026: the Voxtral 2 transcribe models retire
  // 2027-04-30; these are the stated successors and prices.
  "mistral:voxtral-mini-transcribe-3-0": { unit: "per_min", usd: 0.0035, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "Mistral deprecation mail 2026-10-30 — Voxtral Mini Transcribe 3, $0.0035/min" },
  "mistral:voxtral-mini-transcribe-realtime-3-0": { unit: "per_min", usd: 0.008, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "Mistral deprecation mail 2026-10-30 — Voxtral Mini Transcribe Realtime 3, $0.008/min" },
  "mistral:voxtral-mini-tts-3-0": { unit: "per_1k_chars", usd: 0.013, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "docs.mistral.ai/models/voxtral-mini-tts-3-0 — $13 /M chars (read 2026-10-25)" },
  "mistral:voxtral-small-transcribe-3-0": { unit: "per_min", usd: 0.004, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "docs.mistral.ai/models/voxtral-small-transcribe-3-0 — $0.004 /min (read 2026-10-25)" },

  // OCR — per page.
  "mistral:ocr": { unit: "per_page", usd: 0.004, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "Mistral mail 2026-09-30 (OCR 4.1): $4/1000 pages direct; $2/1000 is the Batch-API price, which ai.ocr does not use" },

  // A flat fee per training run, not per anything produced.
  "fal:train": { unit: "per_training", usd: 2.0, checkedAt: MEDIA_PRICING_CHECKED_AT, source: "fal.ai/models/fal-ai/flux-lora-fast-training — approx $2, ESTIMATE" },
};

/** Default clip length billed when the caller passes no `durationSec`.
 *
 *  It is an ASSUMPTION, not a measurement — the provider does not tell us how long
 *  the clip it returned actually is. Every cost derived from it is stamped
 *  `costBasis: "estimated"` so a consumer (and upmetrics) can tell it apart from a
 *  cost computed off a real duration. super reported using such a number as if it
 *  were measured and passing it on to Christian; that is the damage this stamp
 *  removes. */
export const DEFAULT_CLIP_SEC = 8;

/** Look up a non-token price. Unknown → undefined (never a fabricated 0). */
export function getMediaPrice(provider: string, model: string): MediaPrice | undefined {
  return MEDIA_PRICING[`${provider}:${model}`];
}

/** Rows per unit, for the freshness API's coverage report. */
export function mediaUnitCounts(): Record<MediaUnit, number> {
  // Every unit listed explicitly, so one that loses its last row reports 0 rather
  // than vanishing from the object — an absent key is what a caller never notices.
  const counts: Record<MediaUnit, number> = {
    per_sec: 0,
    per_image: 0,
    per_1k_chars: 0,
    per_min: 0,
    per_page: 0,
    per_training: 0,
  };
  for (const p of Object.values(MEDIA_PRICING)) counts[p.unit]++;
  return counts;
}

/** F033.3 — gpt-image-1 token rates, USD per 1M tokens (openai.com/api/pricing; not live-measured). */
export const GPT_IMAGE_1_TOKEN_USD_PER_M = { textIn: 5, imageIn: 10, imageOut: 40 } as const;
