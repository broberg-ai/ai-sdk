// OpenAI adapter (F4.1 chat/vision + F5.4 embedding). Chat/vision come from the
// shared OpenAI-compatible core; embedding uses the /embeddings endpoint. No
// openai npm package — plain fetch through httpTransport.
import { DEFAULT_BASE_URLS } from "../cost/default-hosts.js";
import { makeOpenAICompatibleAdapter } from "./openai-compatible.js";
import { httpTransport, errorBody } from "../transport/http.js";
import { freshUsage } from "../cost/usage.js";
import type {
  ProviderAdapter,
  EmbeddingRequest,
  EmbeddingResult,
  ImageRequest,
  ImageResult,
  TranscribeRequest,
  TranscribeResult,
} from "../types.js";
import { getMediaPrice, GPT_IMAGE_1_TOKEN_USD_PER_M } from "../cost/media-pricing.js";
import { env } from "../env.js";

export function openaiAdapter(
  config: { apiKey?: string; baseUrl?: string; fetch?: typeof fetch } = {},
): ProviderAdapter {
  const baseUrl = config.baseUrl ?? DEFAULT_BASE_URLS.openai;
  const base = makeOpenAICompatibleAdapter({ name: "openai", baseUrl, apiKey: config.apiKey, fetch: config.fetch });

  async function embedding(req: EmbeddingRequest): Promise<EmbeddingResult> {
    const apiKey = config.apiKey ?? env().OPENAI_API_KEY;
    if (!apiKey) throw new Error("openai adapter: API key not set (env OPENAI_API_KEY)");
    const res = await httpTransport({
      spec: req.spec,
      fetch: config.fetch,
      http: {
        url: `${baseUrl}/embeddings`,
        headers: { "content-type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: { model: req.spec.model, input: req.input },
      },
    });
    if (!res.ok) {
      throw new Error(`openai ${res.status}: ${errorBody(res.json, res.text)}`);
    }
    const data = res.json as {
      data?: { embedding: number[] }[];
      usage?: { prompt_tokens?: number };
    };
    const vectors = (data.data ?? []).map((d) => d.embedding);
    const usage = freshUsage({
      provider: "openai",
      model: req.spec.model,
      transport: "http",
      capability: "embedding",
      inputTokens: data.usage?.prompt_tokens ?? 0,
      outputTokens: 0,
    });
    return { vectors, usage };
  }

  async function transcribe(req: TranscribeRequest): Promise<TranscribeResult> {
    const apiKey = config.apiKey ?? env().OPENAI_API_KEY;
    if (!apiKey) throw new Error("openai adapter: API key not set (env OPENAI_API_KEY)");
    // Whisper is multipart/form-data — bypass httpTransport (JSON-only). Don't set
    // content-type; fetch adds the multipart boundary.
    const form = new FormData();
    form.append("file", new Blob([req.audio]), "audio");
    form.append("model", req.spec.model);
    if (req.language) form.append("language", req.language);
    // Timestamps (F036): Whisper needs verbose_json, plus a granularity per
    // requested level. verbose_json returns `segments` inherently; `words` only
    // when "word" granularity is asked for.
    if (req.timestamps && req.timestamps.length > 0) {
      form.append("response_format", "verbose_json");
      for (const g of req.timestamps) form.append("timestamp_granularities[]", g);
    }
    const fetchImpl = config.fetch ?? fetch;
    const res = await fetchImpl(`${baseUrl}/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
    });
    if (!res.ok) {
      throw new Error(`openai ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
    }
    const data = (await res.json()) as {
      text?: string;
      words?: { word: string; start: number; end: number }[];
      segments?: { text: string; start: number; end: number }[];
    };
    const usage = freshUsage({
      provider: "openai",
      model: req.spec.model,
      transport: "http",
      capability: "transcribe",
      inputTokens: 0,
      outputTokens: 0, // Whisper is per-minute, not token-priced.
    });
    // Per-minute cost when the caller supplies the audio duration (API returns none).
    if (req.durationSec !== undefined) {
      const perMinute = getMediaPrice("openai", req.spec.model)?.usd ?? 0;
      usage.costUsd = (req.durationSec / 60) * perMinute;
    }
    const result: TranscribeResult = { text: data.text ?? "", usage };
    // "word" granularity → words[]; any timestamps → segments[] (verbose_json emits them).
    if (req.timestamps?.includes("word") && data.words) {
      result.words = data.words.map((w) => ({ word: w.word, start: w.start, end: w.end }));
    }
    if (req.timestamps && req.timestamps.length > 0 && data.segments) {
      result.segments = data.segments.map((s) => ({ text: s.text, start: s.start, end: s.end }));
    }
    return result;
  }

  // F033.3 — gpt-image-1 via POST /images/generations. The model always answers with
  // base64 (no hosted URL), so it comes back as a data: URL like gemini. US-hosted:
  // brand visuals only, never personal data.
  async function image(req: ImageRequest): Promise<ImageResult> {
    const apiKey = config.apiKey ?? env().OPENAI_API_KEY;
    if (!apiKey) throw new Error("openai adapter: API key not set (env OPENAI_API_KEY)");
    const body: Record<string, unknown> = { model: req.spec.model, prompt: req.prompt, n: 1 };
    if (req.width && req.height) body.size = `${req.width}x${req.height}`;
    if (req.outputFormat) body.output_format = req.outputFormat;
    const res = await httpTransport({
      spec: req.spec,
      fetch: config.fetch,
      http: {
        url: `${baseUrl}/images/generations`,
        headers: { "content-type": "application/json", Authorization: `Bearer ${apiKey}` },
        body,
      },
    });
    if (!res.ok) throw new Error(`openai image ${res.status}: ${errorBody(res.json, res.text)}`);
    const data = res.json as {
      data?: { b64_json?: string }[];
      output_format?: string;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        input_tokens_details?: { text_tokens?: number; image_tokens?: number };
      };
    };
    const b64 = data.data?.[0]?.b64_json;
    if (!b64) throw new Error("openai image: response contained no image data");
    const format = data.output_format ?? req.outputFormat ?? "png";
    const url = `data:image/${format};base64,${b64}`;
    const usage = freshUsage({
      provider: "openai",
      model: req.spec.model,
      transport: "http",
      capability: "image",
      inputTokens: data.usage?.input_tokens ?? 0,
      outputTokens: data.usage?.output_tokens ?? 0,
    });
    const listPrice = getMediaPrice("openai", req.spec.model)?.usd;
    const d = data.usage?.input_tokens_details;
    if (data.usage?.output_tokens !== undefined && d) {
      // Ground truth: OpenAI reports the tokens it billed; price them per modality.
      const r = GPT_IMAGE_1_TOKEN_USD_PER_M;
      usage.costUsd =
        ((d.text_tokens ?? 0) * r.textIn + (d.image_tokens ?? 0) * r.imageIn + data.usage.output_tokens * r.imageOut) /
        1_000_000;
      usage.costBasis = "computed";
    } else {
      usage.costUsd = listPrice ?? 0;
      if (listPrice !== undefined) usage.costBasis = "estimated";
    }
    return { url, usage };
  }

  return { ...base, embedding, transcribe, image };
}
