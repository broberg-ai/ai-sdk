// OpenRouter adapter (F4.4). Meta-router with an OpenAI-compatible API — reuses
// the shared core + OpenRouter's attribution headers. Any upstream model is
// reachable by its slug, e.g. "minimax/minimax-m2.7", "google/gemini-2.5-flash".
import { DEFAULT_BASE_URLS, OPENROUTER_GLOBAL_URL } from "../cost/default-hosts.js";
import { regionOfHost } from "../cost/region.js";
import { makeOpenAICompatibleAdapter } from "./openai-compatible.js";
import { freshUsage } from "../cost/usage.js";
import type { ProviderAdapter, ImageRequest, ImageResult } from "../types.js";
import { getMediaPrice } from "../cost/media-pricing.js";
import { env } from "../env.js";

// F033.1 — OpenRouter's unified Image API (POST /images, distinct from
// /chat/completions) returns base64 image data under data[].b64_json, plus a
// ground-truth usage.cost (USD) like chat does. Vector/SVG output is the same
// shape with data[].media_type = "image/svg+xml". A model/policy error can come
// back as HTTP 200 with an empty data[] and a structured `error` — surfaced so
// the caller sees the real cause, not a generic "no image data".
interface OpenRouterImageResponse {
  data?: { b64_json?: string; media_type?: string }[];
  usage?: { cost?: number };
  error?: { message?: string } | string;
}

/** F033.4 — the image sizes a Recraft model ACCEPTS, measured against OpenRouter /api/v1/images.
 *  OpenRouter's catalogue lists `supported_parameters: []` for these, so the list cannot be fetched;
 *  it can only be measured. A model NOT in this table is not blocked (fail-open): a guessed list
 *  would refuse sizes that work.
 *  - recraft/recraft-v4.1-vector — measured 2026-10-21 (beacon task). Refused, among others:
 *    1365x1024, 2048x1024, 1820x1024, 1792x1024, 1536x1024, 1536x640/672 (no 21:9 exists).
 *  - recraft/recraft-v4.1 (raster), -pro, -pro-vector — NOT MEASURED, so deliberately absent. */
export const RECRAFT_SIZES: Readonly<Record<string, { sizes: readonly string[]; measured: string }>> = {
  "recraft/recraft-v4.1-vector": { sizes: ["1024x1024", "1344x768", "768x1344", "1152x896", "896x1152"], measured: "2026-10-21" },
};

/** F033.4 — refuse a size the model is measured NOT to take, before any bytes leave. */
export function assertRecraftSize(model: string, size: string | undefined): void {
  const known = RECRAFT_SIZES[model];
  if (!known || size === undefined || known.sizes.includes(size)) return;
  throw new Error(`${model} accepts only ${known.sizes.join(", ")} (measured ${known.measured}). Got ${size}.`);
}

export interface OpenRouterAdapterConfig {
  apiKey?: string;
  baseUrl?: string;
  referer?: string;
  title?: string;
  fetch?: typeof fetch;
  /** Override the per-image USD price (else OPENROUTER_IMAGE_PRICE_ESTIMATE, else 0). */
  pricePerImage?: number;
}

export function openrouterAdapter(config: OpenRouterAdapterConfig = {}): ProviderAdapter {
  const baseUrl = config.baseUrl ?? DEFAULT_BASE_URLS.openrouter;
  const headers = {
    "HTTP-Referer": config.referer ?? "https://broberg.ai",
    "X-Title": config.title ?? "@broberg/ai-sdk",
  };
  const base = makeOpenAICompatibleAdapter({
    name: "openrouter",
    baseUrl,
    apiKey: config.apiKey,
    extraHeaders: headers,
    // Forward the injectable fetch so an override applies uniformly to
    // chat/chatStream/vision as well as the image() path below.
    fetch: config.fetch,
    // OpenRouter returns ground-truth usage.cost (USD) when usage:{include:true}
    // is set — use it over the local pricing-table estimate (F010).
    costFromResponseField: true,
    // F101 — OpenRouter takes reasoning as an object ({effort} / {enabled:false}).
    reasoningObject: true,
    // F114 — /models answers 200 to ANY key (measured 2026-12-15); /key needs a real one.
    verifyPath: "/key",
  });

  async function image(req: ImageRequest): Promise<ImageResult> {
    const apiKey = config.apiKey ?? env().OPENROUTER_API_KEY;
    if (!apiKey) throw new Error("openrouter adapter: OPENROUTER_API_KEY not set");
    const doFetch = config.fetch ?? fetch;

    const body: Record<string, unknown> = { model: req.spec.model, prompt: req.prompt };
    if (req.width !== undefined && req.height !== undefined) {
      body.size = `${req.width}x${req.height}`;
    }
    assertRecraftSize(req.spec.model, body.size as string | undefined); // F033.4 — before fetch
    // OpenRouter's Image API takes top-level `seed` (reproducibility) and
    // `output_format` (png/jpeg/webp) — forward the ImageRequest fields the
    // rest of the SDK exposes (matches bfl.ts) instead of silently dropping them.
    if (req.seed !== undefined) body.seed = req.seed;
    if (req.outputFormat !== undefined) body.output_format = req.outputFormat;

    // F097 — the one deliberate exception: Recraft has no EU endpoint, so recraft/*
    // goes to OpenRouter's global host unless the caller set its own baseUrl. Every
    // other image model stays on the EU default and fails visibly if it is not there.
    const imageBase = config.baseUrl === undefined && req.spec.model.startsWith("recraft/") ? OPENROUTER_GLOBAL_URL : baseUrl;
    const res = await doFetch(`${imageBase}/images`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${apiKey}`,
        ...headers,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`openrouter images ${res.status}: ${(await res.text().catch(() => "")).slice(0, 300)}`);
    }
    const data = (await res.json()) as OpenRouterImageResponse;
    const first = data.data?.[0];
    if (!first?.b64_json) {
      // A flagged/failed generation can arrive as 200 + empty data + an error
      // payload — surface it so a moderation block reads differently than a glitch.
      const errMsg = typeof data.error === "string" ? data.error : data.error?.message;
      throw new Error(`openrouter images: ${errMsg ?? "no image data in response"}`);
    }

    const usage = freshUsage({
      provider: "openrouter",
      model: req.spec.model,
      transport: "http",
      capability: "image",
      region: regionOfHost(imageBase), // F097 — EU default → "eu"; the Recraft exception → "unknown"
      inputTokens: 0,
      outputTokens: 0,
    });
    // F033.5 — the basis follows the source: OpenRouter's own figure, our configured rate, or the
    // per-image list estimate. Only no source at all stays "unpriced" (with costUsd 0).
    const listPrice = getMediaPrice("openrouter", req.spec.model)?.usd;
    usage.costUsd = data.usage?.cost ?? config.pricePerImage ?? listPrice ?? 0;
    if (typeof data.usage?.cost === "number") usage.costBasis = "reported";
    else if (config.pricePerImage !== undefined) usage.costBasis = "computed";
    else if (listPrice !== undefined) usage.costBasis = "estimated";
    return { url: `data:${first.media_type ?? "image/png"};base64,${first.b64_json}`, usage };
  }

  return { ...base, image };
}
