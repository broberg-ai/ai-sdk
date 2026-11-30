// Mistral adapter. Mistral's La Plateforme exposes an OpenAI-compatible chat
// endpoint (the shared core), plus two specialty endpoints we add here:
// /ocr (F016.2, per-page) and /moderations (F016.4, per-token). Key resolved
// from MISTRAL_API_KEY when not passed.
import { DEFAULT_BASE_URLS } from "../cost/default-hosts.js";
import { makeOpenAICompatibleAdapter } from "./openai-compatible.js";
import { freshUsage } from "../cost/usage.js";
import { regionOfHost } from "../cost/region.js";
import type {
  ProviderAdapter,
  OcrRequest,
  OcrResult,
  OcrPage,
  ModerationRequest,
  ModerationResult,
  ModerationItem,
  EmbeddingRequest,
  EmbeddingResult,
  TranscribeRequest,
  TranscribeResult,
  TranscribeStreamRequest,
  TranscribeStreamEvent,
  BatchRequestItem,
  BatchJob,
  BatchResultItem,
  TierSpec,
  TtsRequest,
  PodcastResult,
  ImageRequest,
  ImageResult,
} from "../types.js";
import { getMediaPrice } from "../cost/media-pricing.js";
import { applyPronunciations, assertPronunciations } from "./pronunciation.js";
import { env } from "../env.js";

/** F083 — the TTS model when the call names none. `ai.tts` routes by VOICE and merges
 *  an override without a model, so spec.model arrives as the default route's model
 *  (ElevenLabs') — Mistral refuses a request without a model (422, measured), so we
 *  need one. Pinned to the dated id from Mistral's docs, never `-latest` (F077). */
export const MISTRAL_TTS_DEFAULT_MODEL = "voxtral-mini-tts-3-0";
/** Mistral bills the batch API at half the live rate (F016.1). One place for the number. */
const BATCH_RATE = 0.5;

const MISTRAL_TTS_MIME: Record<string, string> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  pcm: "audio/pcm",
  flac: "audio/flac",
  opus: "audio/ogg",
};

/** The slice of WebSocket the realtime adapter uses — injectable so tests need no network. */
export interface WebSocketLike {
  send(data: string | Uint8Array): void;
  binaryType?: string;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
}
export type WebSocketCtor = new (url: string, init?: unknown) => WebSocketLike;

const REALTIME_DEFAULT_RATE = 16000;
const REALTIME_DEFAULT_TIMEOUT_MS = 30000;

export function mistralAdapter(
  config: { apiKey?: string; baseUrl?: string; fetch?: typeof fetch; pricePerPage?: number; webSocket?: WebSocketCtor } = {},
): ProviderAdapter {
  const baseUrl = config.baseUrl ?? DEFAULT_BASE_URLS.mistral;
  const base = makeOpenAICompatibleAdapter({ name: "mistral", baseUrl, apiKey: config.apiKey, fetch: config.fetch, supportsPromptCacheKey: true, supportsPrefix: true, supportsReasoningEffort: true });

  function key(): string {
    const k = config.apiKey ?? env().MISTRAL_API_KEY;
    if (!k) throw new Error("mistral adapter: API key not set (env MISTRAL_API_KEY)");
    return k;
  }
  const fetchImpl = config.fetch ?? fetch;

  // OCR (F016.2) — POST /ocr. document is a URL/data-URL; image/* routes as an
  // image, anything else as a document (PDF etc.). Billed per page processed.
  async function ocr(req: OcrRequest): Promise<OcrResult> {
    const isImage = (req.mimeType ?? "").startsWith("image/");
    const url =
      typeof req.document === "string"
        ? req.document
        : `data:${req.mimeType ?? "application/pdf"};base64,${Buffer.from(req.document).toString("base64")}`;
    const document = isImage
      ? { type: "image_url", image_url: url }
      : { type: "document_url", document_url: url };

    const res = await fetchImpl(`${baseUrl}/ocr`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key()}` },
      body: JSON.stringify({ model: req.spec.model, document }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`mistral ocr ${res.status}: ${body.slice(0, 300)}`);
    }
    const data = (await res.json()) as {
      pages?: { index?: number; markdown?: string }[];
      usage_info?: { pages_processed?: number };
    };
    const pages: OcrPage[] = (data.pages ?? []).map((p, i) => ({
      index: p.index ?? i,
      markdown: p.markdown ?? "",
    }));
    const pagesProcessed = data.usage_info?.pages_processed ?? pages.length;
    const usage = freshUsage({
      provider: "mistral",
      // From the URL we actually called. mistral is deliberately ABSENT from the
      // provider-name table (config.baseUrl can move it), so omitting this here made
      // these four report "unknown" instead of "eu" — a regression shipped in 0.36.0
      // that broke the very enforcement we told consumers to write.
      region: regionOfHost(baseUrl),
      model: req.spec.model,
      transport: "http",
      capability: "ocr",
      inputTokens: 0,
      outputTokens: 0,
    });
    usage.costUsd = pagesProcessed * (config.pricePerPage ?? getMediaPrice("mistral", "ocr")?.usd ?? 0);
    return { pages, usage };
  }

  // Moderation (F016.4) — POST /moderations. Returns per-input category booleans
  // + scores; `flagged` = any category true. Billed per input token (estimated
  // from input length when the API omits a usage count).
  async function moderate(req: ModerationRequest): Promise<ModerationResult> {
    const res = await fetchImpl(`${baseUrl}/moderations`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key()}` },
      body: JSON.stringify({ model: req.spec.model, input: req.input }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`mistral moderation ${res.status}: ${body.slice(0, 300)}`);
    }
    const data = (await res.json()) as {
      results?: { categories?: Record<string, boolean>; category_scores?: Record<string, number> }[];
      usage?: { prompt_tokens?: number };
    };
    const results: ModerationItem[] = (data.results ?? []).map((r) => {
      const categories = r.categories ?? {};
      return {
        flagged: Object.values(categories).some(Boolean),
        categories,
        categoryScores: r.category_scores ?? {},
      };
    });
    // The moderation endpoint usually omits token counts → estimate from input.
    const estIn = req.input.reduce((n, s) => n + Math.ceil(s.length / 4), 0);
    const usage = freshUsage({
      provider: "mistral",
      // From the URL we actually called. mistral is deliberately ABSENT from the
      // provider-name table (config.baseUrl can move it), so omitting this here made
      // these four report "unknown" instead of "eu" — a regression shipped in 0.36.0
      // that broke the very enforcement we told consumers to write.
      region: regionOfHost(baseUrl),
      model: req.spec.model,
      transport: "http",
      capability: "moderation",
      inputTokens: data.usage?.prompt_tokens ?? estIn,
      outputTokens: 0,
    });
    return { results, usage };
  }

  // Embeddings (F016.5) — POST /embeddings (OpenAI-compatible). Per-token input.
  async function embedding(req: EmbeddingRequest): Promise<EmbeddingResult> {
    const res = await fetchImpl(`${baseUrl}/embeddings`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key()}` },
      body: JSON.stringify({ model: req.spec.model, input: req.input }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`mistral embeddings ${res.status}: ${body.slice(0, 300)}`);
    }
    const data = (await res.json()) as {
      data?: { embedding: number[] }[];
      usage?: { prompt_tokens?: number; total_tokens?: number };
    };
    const vectors = (data.data ?? []).map((d) => d.embedding);
    const usage = freshUsage({
      provider: "mistral",
      // From the URL we actually called. mistral is deliberately ABSENT from the
      // provider-name table (config.baseUrl can move it), so omitting this here made
      // these four report "unknown" instead of "eu" — a regression shipped in 0.36.0
      // that broke the very enforcement we told consumers to write.
      region: regionOfHost(baseUrl),
      model: req.spec.model,
      transport: "http",
      capability: "embedding",
      inputTokens: data.usage?.prompt_tokens ?? data.usage?.total_tokens ?? 0,
      outputTokens: 0,
    });
    return { vectors, usage };
  }

  // Transcribe (F016.3) — Voxtral via OpenAI-compatible /audio/transcriptions
  // (multipart). Per-minute cost when durationSec is supplied.
  async function transcribe(req: TranscribeRequest): Promise<TranscribeResult> {
    const form = new FormData();
    form.append("file", new Blob([req.audio]), "audio");
    form.append("model", req.spec.model);
    if (req.language) form.append("language", req.language);
    const res = await fetchImpl(`${baseUrl}/audio/transcriptions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key()}` },
      body: form,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`mistral transcribe ${res.status}: ${body.slice(0, 300)}`);
    }
    const data = (await res.json()) as { text?: string };
    const usage = freshUsage({
      provider: "mistral",
      // From the URL we actually called. mistral is deliberately ABSENT from the
      // provider-name table (config.baseUrl can move it), so omitting this here made
      // these four report "unknown" instead of "eu" — a regression shipped in 0.36.0
      // that broke the very enforcement we told consumers to write.
      region: regionOfHost(baseUrl),
      model: req.spec.model,
      transport: "http",
      capability: "transcribe",
      inputTokens: 0,
      outputTokens: 0,
    });
    if (req.durationSec !== undefined) {
      usage.costUsd = (req.durationSec / 60) * (getMediaPrice("mistral", req.spec.model)?.usd ?? 0);
    }
    return { text: data.text ?? "", usage };
  }

  // Live transcription (F086.1) — Voxtral Realtime 3 over wss://…/audio/transcriptions/realtime.
  // Wire format MEASURED 2026-11-30 against voxtral-mini-transcribe-realtime-3-0 (docs page is
  // marked deprecated): server sends session.created → (session.updated) → transcription.text.delta*
  // → transcription.done {text, language, usage:{prompt_audio_seconds,…}}; client sends
  // session.update BEFORE audio, then input_audio.append {audio: base64 PCM} chunks, then
  // input_audio.end. Auth is a Bearer header on the upgrade request.
  async function* transcribeStream(req: TranscribeStreamRequest): AsyncIterable<TranscribeStreamEvent> {
    const apiKey = key();
    if (req.language && !/^[a-z]{2}$/.test(req.language)) {
      throw new Error(`mistral transcribeStream: language "${req.language}" — Voxtral Realtime takes a two-letter ISO 639-1 code (e.g. "da")`);
    }
    const sampleRate = req.sampleRate ?? REALTIME_DEFAULT_RATE;
    const timeoutMs = req.timeoutMs ?? REALTIME_DEFAULT_TIMEOUT_MS;
    const wsUrl = `${baseUrl.replace(/^http/, "ws")}/audio/transcriptions/realtime?model=${encodeURIComponent(req.spec.model)}`;
    const WS = config.webSocket ?? (globalThis as { WebSocket?: WebSocketCtor }).WebSocket;
    if (!WS) throw new Error("mistral transcribeStream: no global WebSocket in this runtime (needs Bun or Node >= 22)");

    const queue: TranscribeStreamEvent[] = [];
    let wake: (() => void) | undefined;
    let finished = false;
    let bytesSent = 0;
    const push = (ev: TranscribeStreamEvent): void => {
      if (finished) return;
      queue.push(ev);
      if (ev.type !== "delta") finished = true; // done and error both end the stream
      wake?.();
    };

    const ws = new WS(wsUrl, { headers: { Authorization: `Bearer ${apiKey}` } });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (what: string): void => {
      clearTimeout(timer);
      timer = setTimeout(() => push({ type: "error", message: `mistral transcribeStream: no server message ${what} within ${timeoutMs} ms` }), timeoutMs);
    };
    const onAbort = (): void => push({ type: "error", message: "mistral transcribeStream: aborted by the caller" });
    req.signal?.addEventListener("abort", onAbort, { once: true });
    arm("at connect");

    const pump = async (): Promise<void> => {
      try {
        const session: Record<string, unknown> = { audio_format: { encoding: "pcm_s16le", sample_rate: sampleRate } };
        if (req.language) session.language = req.language;
        if (req.delayMs !== undefined) session.target_streaming_delay_ms = req.delayMs;
        if (req.phrases?.length) session.context_bias = req.phrases;
        ws.send(JSON.stringify({ type: "session.update", session }));
        for await (const chunk of req.audio) {
          if (finished) return;
          bytesSent += chunk.byteLength;
          ws.send(JSON.stringify({ type: "input_audio.append", audio: Buffer.from(chunk).toString("base64") }));
        }
        if (finished) return;
        ws.send(JSON.stringify({ type: "input_audio.end" }));
        arm("after the audio ended");
      } catch (e) {
        push({ type: "error", message: `mistral transcribeStream: sending audio failed — ${e instanceof Error ? e.message : String(e)}` });
      }
    };

    ws.onmessage = (ev) => {
      let m: Record<string, any>;
      try {
        m = JSON.parse(String(ev.data));
      } catch {
        push({ type: "error", message: "mistral transcribeStream: server sent a message that is not JSON" });
        return;
      }
      if (m.type === "session.created") {
        clearTimeout(timer);
        void pump();
      } else if (m.type === "transcription.text.delta") {
        if (typeof m.text === "string") push({ type: "delta", text: m.text });
      } else if (m.type === "transcription.done") {
        // Seconds Mistral billed when it says so; else what we actually sent (2 bytes/sample).
        const reported = m.usage?.prompt_audio_seconds;
        const seconds = typeof reported === "number" ? reported : bytesSent / (2 * sampleRate);
        const usage = freshUsage({
          provider: "mistral",
          region: regionOfHost(baseUrl),
          model: req.spec.model,
          transport: "http",
          capability: "transcribe",
          inputTokens: typeof m.usage?.prompt_tokens === "number" ? m.usage.prompt_tokens : 0,
          outputTokens: typeof m.usage?.completion_tokens === "number" ? m.usage.completion_tokens : 0,
        });
        const rate = getMediaPrice("mistral", req.spec.model)?.usd;
        usage.costUsd = rate === undefined ? 0 : (seconds / 60) * rate;
        usage.costBasis = rate === undefined ? "unpriced" : typeof reported === "number" ? "computed" : "estimated";
        push({ type: "done", text: String(m.text ?? ""), usage, ...(typeof m.language === "string" ? { language: m.language } : {}) });
      } else if (m.type === "error") {
        push({ type: "error", message: `mistral transcribeStream: ${m.error?.message ?? "server error"}`, ...(m.error?.code !== undefined ? { code: String(m.error.code) } : {}) });
      }
    };
    ws.onerror = (ev) => push({ type: "error", message: `mistral transcribeStream: connection error${(ev as { message?: string })?.message ? ` — ${(ev as { message?: string }).message}` : ""}` });
    ws.onclose = (ev) => push({ type: "error", message: `mistral transcribeStream: connection closed (${ev?.code ?? "?"}${ev?.reason ? ` ${ev.reason}` : ""}) before the transcription finished` });

    try {
      for (;;) {
        while (queue.length > 0) {
          const ev = queue.shift()!;
          yield ev;
          if (ev.type !== "delta") return;
        }
        if (finished) return;
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener("abort", onAbort);
      finished = true;
      try { ws.close(1000); } catch { /* already closed */ }
    }
  }

  // TTS (F083) — Voxtral TTS 3 via POST /audio/speech. Answers JSON { audio_data:
  // base64 }, not raw bytes (measured 2026-10-25). voice_id takes a slug ("voice_481")
  // or a UUID; a display name ("Heidi") is a 404. Billed per character of input
  // (media-pricing.ts); a model without a price row books "unpriced", never a guess.
  async function tts(req: TtsRequest): Promise<PodcastResult> {
    // Never silently ignored (the F049 lesson): a caller who asked for these would
    // otherwise believe they got them.
    if (req.wordTimings) {
      throw new Error("mistral tts: wordTimings is not available on Voxtral — route this call to azure for per-word timings.");
    }
    const format = req.format ?? "mp3";
    const mimeType = MISTRAL_TTS_MIME[format];
    if (!mimeType) {
      throw new Error(`mistral tts: format "${format}" is not one Voxtral produces — use ${Object.keys(MISTRAL_TTS_MIME).join(", ")}.`);
    }
    assertPronunciations(req.pronunciations, "mistral");
    for (const p of req.pronunciations ?? []) {
      if (p.lang !== undefined) {
        throw new Error(
          `mistral tts: pronunciation "${p.word}" uses lang, which Voxtral cannot switch inside an utterance — ` +
            `use { alias } here, or route this call to azure.`,
        );
      }
      if (p.ipa !== undefined) {
        throw new Error(
          `mistral tts: pronunciation "${p.word}" uses ipa, which this adapter does not map to Voxtral's phoneme_hints yet — ` +
            `use { alias } here, or route this call to azure.`,
        );
      }
    }
    const input = applyPronunciations(req.text, req.pronunciations, (p) => p.alias!);
    const model = /^voxtral-.*tts/.test(req.spec.model) ? req.spec.model : MISTRAL_TTS_DEFAULT_MODEL;
    const res = await fetchImpl(`${baseUrl}/audio/speech`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key()}` },
      body: JSON.stringify({ model, input, voice_id: req.voiceId, response_format: format }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`mistral tts ${res.status}: ${body.slice(0, 300)}`);
    }
    const data = (await res.json()) as { audio_data?: string };
    if (!data.audio_data) throw new Error("mistral tts: response carried no audio_data");
    const usage = freshUsage({
      provider: "mistral",
      region: regionOfHost(baseUrl),
      model,
      transport: "http",
      capability: "tts",
      inputTokens: 0,
      outputTokens: 0,
    });
    const price = getMediaPrice("mistral", model);
    if (price) {
      usage.costUsd = (input.length / 1000) * price.usd;
      usage.costBasis = "computed";
    }
    return { audio: new Uint8Array(Buffer.from(data.audio_data, "base64")), mimeType, usage };
  }

  // Image (F084) — Mistral's image_generation tool via the Conversations API. No agent
  // needed: model + tools inline (measured 2026-10-27). store:false keeps nothing at
  // Mistral and answers with a short-lived URL (1 h) instead of a file_id — the same
  // {url} contract the bfl route has. Black Forest Labs renders it behind Mistral.
  // Mistral publishes no per-image price ("tool APIs are priced per call"), so the
  // image part is booked "estimated" from media-pricing.ts; the tokens are exact.
  async function image(req: ImageRequest): Promise<ImageResult> {
    const unsupported = (
      [
        ["width/height", req.width !== undefined || req.height !== undefined],
        ["referenceImages", !!req.referenceImages?.length],
        ["finetune", req.finetune !== undefined],
        ["loras", !!req.loras?.length],
        ["seed", req.seed !== undefined],
        ["outputFormat", req.outputFormat !== undefined],
      ] as const
    ).filter(([, set]) => set).map(([name]) => name);
    if (unsupported.length) {
      throw new Error(
        `mistral image: ${unsupported.join(", ")} not supported by Mistral's image tool — route this call to bfl (override:{ provider:"bfl", model:"flux-2-pro" }).`,
      );
    }
    const res = await fetchImpl(`${baseUrl}/conversations`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key()}` },
      body: JSON.stringify({
        model: req.spec.model,
        inputs: req.prompt,
        tools: [{ type: "image_generation" }],
        store: false,
        // Without this the model echoes the URL back as markdown — ~350 output tokens
        // per image (measured) for text nobody reads.
        instructions: "Call image_generation exactly once with the user's request as the prompt. Afterwards reply only: done",
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`mistral image ${res.status}: ${body.slice(0, 300)}`);
    }
    const data = (await res.json()) as {
      outputs?: { type?: string; name?: string; info?: { result?: string }; content?: unknown }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number; connectors?: Record<string, number> };
    };
    const exec = data.outputs?.find((o) => o.type === "tool.execution" && o.name === "image_generation");
    let url: string | undefined;
    try {
      url = exec?.info?.result ? (JSON.parse(exec.info.result) as { url?: string }).url : undefined;
    } catch {
      url = undefined; // a non-JSON result is handled exactly like a missing one, below
    }
    if (!url) {
      const said = data.outputs?.find((o) => o.type === "message.output")?.content;
      throw new Error(`mistral image: the model returned no image (${String(said ?? "no output").slice(0, 200)})`);
    }
    const usage = freshUsage({
      provider: "mistral",
      region: regionOfHost(baseUrl),
      model: req.spec.model,
      transport: "http",
      capability: "image",
      inputTokens: data.usage?.prompt_tokens ?? 0,
      outputTokens: data.usage?.completion_tokens ?? 0,
    });
    const images = data.usage?.connectors?.image_generation ?? 1;
    usage.costUsd += images * (getMediaPrice("mistral", "image_generation")?.usd ?? 0);
    usage.costBasis = "estimated";
    return { url, usage };
  }

  // Batch (F016.1) — async chat at 50% cost. Upload a JSONL of requests → create
  // a job → poll status → download results. Each line: {custom_id, body:{model,messages}}.
  async function batchSubmit(req: { items: BatchRequestItem[]; spec: TierSpec }): Promise<BatchJob> {
    const jsonl = req.items
      .map((it) =>
        JSON.stringify({
          custom_id: it.customId,
          body: { model: req.spec.model, messages: [{ role: "user", content: it.prompt }] },
        }),
      )
      .join("\n");
    // Upload the input file (multipart, purpose=batch).
    const form = new FormData();
    form.append("purpose", "batch");
    form.append("file", new Blob([jsonl], { type: "application/jsonl" }), "batch.jsonl");
    const up = await fetchImpl(`${baseUrl}/files`, {
      method: "POST",
      headers: { authorization: `Bearer ${key()}` },
      body: form,
    });
    if (!up.ok) throw new Error(`mistral batch upload ${up.status}: ${(await up.text().catch(() => "")).slice(0, 200)}`);
    const fileId = ((await up.json()) as { id?: string }).id;
    // Create the batch job.
    const job = await fetchImpl(`${baseUrl}/batch/jobs`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key()}` },
      body: JSON.stringify({ input_files: [fileId], model: req.spec.model, endpoint: "/v1/chat/completions" }),
    });
    if (!job.ok) throw new Error(`mistral batch job ${job.status}: ${(await job.text().catch(() => "")).slice(0, 200)}`);
    const data = (await job.json()) as { id?: string; status?: string; total_requests?: number };
    return { jobId: data.id ?? "", status: data.status ?? "queued", total: data.total_requests };
  }

  async function batchStatus(req: { jobId: string; spec: TierSpec }): Promise<BatchJob> {
    const res = await fetchImpl(`${baseUrl}/batch/jobs/${req.jobId}`, { headers: { authorization: `Bearer ${key()}` } });
    if (!res.ok) throw new Error(`mistral batch status ${res.status}`);
    const d = (await res.json()) as { id?: string; status?: string; total_requests?: number; succeeded_requests?: number };
    return { jobId: d.id ?? req.jobId, status: d.status ?? "unknown", total: d.total_requests, completed: d.succeeded_requests };
  }

  async function batchResults(req: { jobId: string; spec: TierSpec }): Promise<BatchResultItem[]> {
    const job = await fetchImpl(`${baseUrl}/batch/jobs/${req.jobId}`, { headers: { authorization: `Bearer ${key()}` } });
    if (!job.ok) throw new Error(`mistral batch results ${job.status}`);
    const outputFile = ((await job.json()) as { output_file?: string }).output_file;
    if (!outputFile) throw new Error("mistral batch: job has no output_file yet (not finished)");
    const content = await fetchImpl(`${baseUrl}/files/${outputFile}/content`, { headers: { authorization: `Bearer ${key()}` } });
    if (!content.ok) throw new Error(`mistral batch download ${content.status}`);
    const lines = (await content.text()).trim().split("\n").filter(Boolean);
    return lines.map((line) => {
      const row = JSON.parse(line) as {
        custom_id?: string;
        response?: { body?: { model?: string; choices?: { message?: { content?: string } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } } };
      };
      const body = row.response?.body;
      const item: BatchResultItem = { customId: row.custom_id ?? "", text: body?.choices?.[0]?.message?.content ?? "" };
      // F016.1 — book the spend. Mistral bills batch at 50 % of the live rate; the result line
      // carries the token counts. No counts → no usage (unknown, not free).
      if (body?.usage && typeof body.usage.prompt_tokens === "number") {
        const usage = freshUsage({
          provider: "mistral",
          model: body.model ?? req.spec.model,
          transport: "http",
          capability: "chat",
          inputTokens: body.usage.prompt_tokens,
          outputTokens: body.usage.completion_tokens ?? 0,
          region: regionOfHost(baseUrl),
        });
        usage.costUsd *= BATCH_RATE;
        usage.batch = true;
        item.usage = usage;
      }
      return item;
    });
  }

  return { ...base, ocr, moderate, embedding, transcribe, transcribeStream, tts, image, batchSubmit, batchStatus, batchResults };
}
