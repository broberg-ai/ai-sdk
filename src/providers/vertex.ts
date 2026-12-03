// Google Cloud Vertex AI adapter (F031) — EU-resident `ai.animate` (Veo). Reuses
// the exact Veo request/poll/download shape proven live in gemini.ts (F024), but
// swaps: (a) endpoint → a region-pinned Vertex host (default europe-west1, the
// whole reason this adapter exists), (b) auth → a GCP service-account OAuth2
// Bearer token, self-minted via node:crypto (zero extra deps), not an API key.
//
// UNVERIFIED SHAPE NOTE: the inline-bytes response parsing below (`response.
// videos[].bytesBase64Encoded`) is our best-effort read of Vertex's public Veo
// docs — it has not yet been proven against a real Vertex response (F031.3's
// live smoke does that). A `gcsUri`-shaped response throws a clear error rather
// than silently mis-parsing.
import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { toInlineImage, requireAnimateImage } from "./media.js";
import { partsFrom, type GeminiPart, splitCached } from "./gemini.js";
import { freshUsage, computeCost } from "../cost/usage.js";
import { getMediaPrice, DEFAULT_CLIP_SEC } from "../cost/media-pricing.js";
import { classifyRegionName } from "../cost/region.js";
import { errorBody } from "../transport/http.js";
import type {
  ProviderAdapter,
  AnimateRequest,
  AnimateResult,
  ChatRequest,
  ChatResult,
  Message,
} from "../types.js";
import { env } from "../env.js";
import { openVertexLive } from "./vertex-live.js";
import type { WebSocketCtor } from "./mistral.js";
import type { LiveRequest, LiveSession } from "../types.js";

const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const DEFAULT_REGION = "europe-west1";
const CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";


export interface ServiceAccountCredentials {
  client_email: string;
  private_key: string;
  /** Present in a real service-account key; used as the project fallback (F038). */
  project_id?: string;
}

interface VertexOperation {
  done?: boolean;
  error?: { message?: string };
  response?: {
    videos?: { bytesBase64Encoded?: string; gcsUri?: string; mimeType?: string }[];
  };
}

function base64url(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input) : input;
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function resolveCredentials(config: { credentials?: string }): ServiceAccountCredentials {
  const inline = config.credentials ?? env().GOOGLE_VERTEX_CREDENTIALS;
  if (inline) {
    try {
      return JSON.parse(inline) as ServiceAccountCredentials;
    } catch {
      throw new Error("vertex adapter: GOOGLE_VERTEX_CREDENTIALS is not valid JSON");
    }
  }
  const path = env().GOOGLE_APPLICATION_CREDENTIALS;
  if (path) {
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (err) {
      throw new Error(`vertex adapter: failed to read GOOGLE_APPLICATION_CREDENTIALS file: ${(err as Error).message}`);
    }
    return JSON.parse(raw) as ServiceAccountCredentials;
  }
  throw new Error(
    "vertex adapter: service-account credentials not set (env GOOGLE_VERTEX_CREDENTIALS inline JSON, or GOOGLE_APPLICATION_CREDENTIALS file path)",
  );
}

/** Self-sign a JWT and exchange it for a Bearer access token — no google-auth-library dep. */
export async function mintAccessToken(
  creds: ServiceAccountCredentials,
  fetchImpl: typeof fetch,
): Promise<{ token: string; expiresAt: number }> {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const claims = {
    iss: creds.client_email,
    scope: CLOUD_PLATFORM_SCOPE,
    aud: TOKEN_ENDPOINT,
    iat: now,
    exp: now + 3600,
  };
  const unsigned = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
  const signature = createSign("RSA-SHA256").update(unsigned).sign(creds.private_key);
  const jwt = `${unsigned}.${base64url(signature)}`;

  const res = await fetchImpl(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }).toString(),
  });
  if (!res.ok) {
    throw new Error(`vertex adapter: token exchange failed ${res.status}: ${(await res.text().catch(() => "")).slice(0, 300)}`);
  }
  const data = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) throw new Error("vertex adapter: token exchange returned no access_token");
  return { token: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000 };
}

export function vertexAdapter(
  config: {
    /** Inline service-account JSON; else env GOOGLE_VERTEX_CREDENTIALS or GOOGLE_APPLICATION_CREDENTIALS (file path). */
    credentials?: string;
    /** GCP project id; else env GOOGLE_VERTEX_PROJECT. Required — never guessed. */
    project?: string;
    /** Vertex region; default "europe-west1" (EU by default — this adapter's reason to exist). */
    region?: string;
    fetch?: typeof fetch;
    pricePerSecond?: number;
    pollIntervalMs?: number;
    videoTimeoutMs?: number;
    /** F107.1 — injectable for tests; defaults to the runtime's WebSocket. */
    webSocket?: WebSocketCtor;
  } = {},
): ProviderAdapter {
  const fetchImpl = config.fetch ?? fetch;
  let cached: { token: string; expiresAt: number } | null = null;

  function region(): string {
    return config.region ?? env().GOOGLE_VERTEX_REGION ?? DEFAULT_REGION;
  }
  function project(): string {
    // The service-account JSON already carries project_id, so falling back to it
    // spares every consumer a second env var whose value is sitting in the first
    // one — and spares them a "project not set" error that looks like a bug.
    const p =
      config.project ?? env().GOOGLE_VERTEX_PROJECT ?? resolveCredentials(config).project_id;
    if (!p) throw new Error("vertex adapter: project not set (config.project, env GOOGLE_VERTEX_PROJECT, or project_id in the credentials)");
    return p;
  }
  async function accessToken(): Promise<string> {
    if (cached && cached.expiresAt - 60_000 > Date.now()) return cached.token;
    const creds = resolveCredentials(config);
    cached = await mintAccessToken(creds, fetchImpl);
    return cached.token;
  }

  async function animate(req: AnimateRequest): Promise<AnimateResult> {
    const image = requireAnimateImage("vertex", req.image); // before auth: a missing image is not a credentials problem
    const token = await accessToken();
    const proj = project();
    const reg = region();
    const pollIntervalMs = config.pollIntervalMs ?? 5000;
    const deadline = Date.now() + (config.videoTimeoutMs ?? 300000);
    const baseUrl = `https://${reg}-aiplatform.googleapis.com/v1`;

    const { data, mimeType } = await toInlineImage(image, fetchImpl);
    const parameters: Record<string, unknown> = {};
    if (req.durationSec !== undefined) parameters.durationSeconds = req.durationSec;
    if (req.resolution !== undefined) parameters.resolution = req.resolution;
    const body = {
      instances: [{ prompt: req.prompt ?? "", image: { bytesBase64Encoded: data, mimeType } }],
      ...(Object.keys(parameters).length ? { parameters } : {}),
    };

    const submit = await fetchImpl(
      `${baseUrl}/projects/${proj}/locations/${reg}/publishers/google/models/${req.spec.model}:predictLongRunning`,
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      },
    );
    if (!submit.ok) {
      throw new Error(`vertex animate ${submit.status}: ${(await submit.text().catch(() => "")).slice(0, 300)}`);
    }
    const op = (await submit.json()) as { name?: string };
    if (!op.name) throw new Error("vertex animate: no operation name in submit response");

    let videoB64: string | undefined;
    let videoMime = "video/mp4";
    for (;;) {
      const poll = await fetchImpl(`${baseUrl}/${op.name}`, { headers: { authorization: `Bearer ${token}` } });
      if (!poll.ok) throw new Error(`vertex animate poll ${poll.status}`);
      const opData = (await poll.json()) as VertexOperation;
      if (opData.error) throw new Error(`vertex animate: ${opData.error.message ?? "operation error"}`);
      if (opData.done) {
        const video = opData.response?.videos?.[0];
        if (!video) {
          throw new Error(`vertex animate: done but no video in response: ${errorBody(opData.response)}`);
        }
        if (!video.bytesBase64Encoded) {
          if (video.gcsUri) {
            throw new Error(
              `vertex animate: response returned a gcsUri ("${video.gcsUri}") — GCS download not yet supported (F031.x); this build only handles inline bytes`,
            );
          }
          throw new Error(`vertex animate: done but no bytesBase64Encoded in response: ${errorBody(opData.response)}`);
        }
        videoB64 = video.bytesBase64Encoded;
        videoMime = video.mimeType ?? "video/mp4";
        break;
      }
      if (Date.now() >= deadline) throw new Error("vertex animate: timed out");
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }

    const usage = freshUsage({
      provider: "vertex",
      model: req.spec.model,
      // Read from the SAME region() that built the URL above — this adapter is EU by
      // default, but config.region / GOOGLE_VERTEX_REGION can move it, and a residency
      // field that ignores the override is worse than none.
      region: classifyRegionName(region()),
      transport: "http",
      capability: "animate",
      inputTokens: 0,
      outputTokens: 0,
    });
    const perSec = config.pricePerSecond ?? getMediaPrice("vertex", req.spec.model)?.usd ?? 0;
    // No durationSec means we bill an ASSUMED clip length — say so in the data.
    usage.costUsd = perSec * (req.durationSec ?? DEFAULT_CLIP_SEC);
    usage.costBasis = req.durationSec === undefined ? "estimated" : "computed";
    return { url: `vertex://${op.name}`, bytes: Buffer.from(videoB64, "base64"), mimeType: videoMime, usage };
  }

  // EU-resident image + VIDEO analysis (F038). Vertex speaks the same
  // generateContent shape as the Gemini API, so the message→parts mapping is
  // imported rather than copied. The URL is region-pinned exactly like animate:
  // personal data (faces, EXIF geo) must not leave the EU, and there is NO
  // fallback to another region — an EU error propagates to the caller.
  async function vision(req: ChatRequest): Promise<ChatResult> {
    const token = await accessToken();
    const proj = project();
    const reg = region();

    const systemParts: GeminiPart[] = [];
    const contents: { role: string; parts: GeminiPart[] }[] = [];
    for (const m of req.messages as Message[]) {
      if (m.role === "system") systemParts.push(...partsFrom(m.content));
      else contents.push({ role: m.role === "assistant" ? "model" : "user", parts: partsFrom(m.content) });
    }
    const body: Record<string, unknown> = { contents };
    if (systemParts.length > 0) body.systemInstruction = { parts: systemParts };
    const genConfig: Record<string, unknown> = {};
    if (req.maxTokens !== undefined) genConfig.maxOutputTokens = req.maxTokens;
    if (req.temperature !== undefined) genConfig.temperature = req.temperature;
    if (Object.keys(genConfig).length > 0) body.generationConfig = genConfig;

    const url =
      `https://${reg}-aiplatform.googleapis.com/v1/projects/${proj}` +
      `/locations/${reg}/publishers/google/models/${req.spec.model}:generateContent`;
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`vertex vision ${res.status}: ${(await res.text().catch(() => "")).slice(0, 300)}`);
    }
    const data = (await res.json()) as {
      candidates?: { content?: { parts?: GeminiPart[] } }[];
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; cachedContentTokenCount?: number };
    };
    const text = (data.candidates?.[0]?.content?.parts ?? [])
      .map((p) => p.text ?? "")
      .join("")
      .trim();

    // F040: Vertex serves the same Gemini models and the same usageMetadata shape,
    // so it reuses gemini.ts's splitter rather than keeping a second copy of the
    // subtraction rule. promptTokenCount INCLUDES cachedContentTokenCount.
    const { inputTokens, cacheReadTokens } = splitCached(data.usageMetadata);
    const outputTokens = data.usageMetadata?.candidatesTokenCount ?? 0;
    const usage = freshUsage({
      provider: "vertex",
      model: req.spec.model,
      // Read from the SAME region() that built the URL above — this adapter is EU by
      // default, but config.region / GOOGLE_VERTEX_REGION can move it, and a residency
      // field that ignores the override is worse than none.
      region: classifyRegionName(region()),
      transport: "http",
      capability: "vision",
      inputTokens,
      outputTokens,
      ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    });
    usage.costUsd = computeCost("vertex", req.spec.model, inputTokens, outputTokens, cacheReadTokens ?? 0);
    return { text, usage };
  }

  // F107.1 — its own token: a live session may run on a dedicated service account. Order: config.credentials →
  // GOOGLE_LIVE_CREDENTIALS → GOOGLE_TTS_CREDENTIALS (Talk's one key for speech) → the shared GOOGLE_VERTEX_CREDENTIALS.
  let liveCached: { token: string; expiresAt: number } | null = null;
  async function liveToken(): Promise<string> {
    if (liveCached && liveCached.expiresAt - 60_000 > Date.now()) return liveCached.token;
    const e = env();
    liveCached = await mintAccessToken(
      resolveCredentials({ credentials: config.credentials ?? e.GOOGLE_LIVE_CREDENTIALS ?? e.GOOGLE_TTS_CREDENTIALS }),
      fetchImpl,
    );
    return liveCached.token;
  }
  function liveProject(): string {
    const e = env();
    const p = config.project ?? e.GOOGLE_VERTEX_PROJECT ??
      resolveCredentials({ credentials: config.credentials ?? e.GOOGLE_LIVE_CREDENTIALS ?? e.GOOGLE_TTS_CREDENTIALS }).project_id;
    if (!p) throw new Error("vertex adapter: project not set for ai.live (config.project, env GOOGLE_VERTEX_PROJECT, or project_id in the credentials)");
    return p;
  }
  function live(req: LiveRequest): Promise<LiveSession> {
    return openVertexLive(req, { token: liveToken, project: liveProject, webSocket: config.webSocket });
  }

  return { name: "vertex", animate, vision, live };
}
