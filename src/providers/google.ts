// F106 — Google Cloud Text-to-Speech adapter (`ai.tts` via override:{ provider:"google" }).
//
// Measured 2026-12-03 against eu-texttospeech.googleapis.com with our own GCP service account:
//  - POST /v1/text:synthesize → { audioContent: base64 }. LINEAR16 comes back WRAPPED IN A WAV (RIFF) header
//    — we strip it, so a 16 kHz request yields the headerless s16le Talk wants. MP3 is raw MP3.
//  - Chirp 3 HD voices accept speakingRate but REFUSE pitch ("This voice does not support pitch parameters").
//  - ~80 chars of Danish: 0.55–0.70 s whole response for Chirp 3 HD, ~0.3–0.5 s Neural2.
//  - Streaming for Chirp 3 HD is gRPC bidirectional only — not here (F106.2).
// EU only: the host is pinned to the EU endpoint; there is no fallback to the global host.
import { freshUsage } from "../cost/usage.js";
import { regionOfHost } from "../cost/region.js";
import { getMediaPrice } from "../cost/media-pricing.js";
import { DEFAULT_BASE_URLS } from "../cost/default-hosts.js";
import { mintAccessToken, resolveCredentials } from "./vertex.js";
import { applyPronunciations, assertPronunciations } from "./pronunciation.js";
import type { ProviderAdapter, PodcastResult, TtsRequest } from "../types.js";
import { env } from "../env.js";

/** Google refuses a single request above 5000 bytes of input. */
const MAX_INPUT_BYTES = 5000;

/** Curated da-DK roster (names a caller passes as `voice`). Genders are Google's own `ssmlGender` from
 *  voices:list on the EU host, 2026-12-03. Any other full Google voice id still works (untracked = fail-open);
 *  the other 20 Chirp 3 HD da-DK voices are reachable by their id, e.g. "da-DK-Chirp3-HD-Achernar". */
export const GOOGLE_DANISH_VOICE_LIST: { name: string; voiceId: string; gender: "female" | "male" }[] = [
  { name: "aoede", voiceId: "da-DK-Chirp3-HD-Aoede", gender: "female" },
  { name: "kore", voiceId: "da-DK-Chirp3-HD-Kore", gender: "female" },
  { name: "leda", voiceId: "da-DK-Chirp3-HD-Leda", gender: "female" },
  { name: "zephyr", voiceId: "da-DK-Chirp3-HD-Zephyr", gender: "female" },
  { name: "despina", voiceId: "da-DK-Chirp3-HD-Despina", gender: "female" },
  { name: "sulafat", voiceId: "da-DK-Chirp3-HD-Sulafat", gender: "female" },
  { name: "puck", voiceId: "da-DK-Chirp3-HD-Puck", gender: "male" },
  { name: "charon", voiceId: "da-DK-Chirp3-HD-Charon", gender: "male" },
  { name: "fenrir", voiceId: "da-DK-Chirp3-HD-Fenrir", gender: "male" },
  { name: "orus", voiceId: "da-DK-Chirp3-HD-Orus", gender: "male" },
  { name: "neural2-f", voiceId: "da-DK-Neural2-F", gender: "female" },
  { name: "wavenet-f", voiceId: "da-DK-Wavenet-F", gender: "female" },
];

export type GoogleVoiceClass = "chirp3-hd" | "neural2" | "wavenet" | "standard";

/** Which price row a voice bills at, read off its id ("da-DK-Chirp3-HD-Aoede" → chirp3-hd). Unknown → refuse to price at 0. */
export function voiceClassOf(voiceId: string): GoogleVoiceClass {
  if (/-Chirp3-HD-/i.test(voiceId)) return "chirp3-hd";
  if (/-Neural2-/i.test(voiceId)) return "neural2";
  if (/-Wavenet-/i.test(voiceId)) return "wavenet";
  if (/-Standard-/i.test(voiceId)) return "standard";
  throw new Error(
    `google adapter: cannot tell the voice class of "${voiceId}" — pass a full Google voice id such as "da-DK-Chirp3-HD-Aoede" ` +
      `(Chirp3-HD, Neural2, Wavenet or Standard), or a curated name.`,
  );
}

type Encoding = { audioEncoding: "MP3" } | { audioEncoding: "LINEAR16"; sampleRateHertz: number };

/** `format` → Google audioConfig. Accepts the same Azure-style names Talk already sends to ttsStream
 *  ("raw-16khz-16bit-mono-pcm") so a route switch needs no format change. Anything else throws and lists what works. */
export function encodingFor(format: string | undefined): { enc: Encoding; mimeType: string; stripWav: boolean } {
  const f = (format ?? "mp3").toLowerCase();
  const raw = /^raw-(\d+)khz-16bit-mono-pcm$/.exec(f);
  if (raw) {
    const hz = Number(raw[1]) * 1000;
    return { enc: { audioEncoding: "LINEAR16", sampleRateHertz: hz }, mimeType: `audio/L16;rate=${hz}`, stripWav: true };
  }
  if (f === "mp3" || /mp3$/.test(f)) return { enc: { audioEncoding: "MP3" }, mimeType: "audio/mpeg", stripWav: false };
  throw new Error(
    `google adapter: format "${format}" is not supported — use "mp3" or a raw PCM name like "raw-16khz-16bit-mono-pcm" ` +
      `(raw-8khz / 16khz / 24khz / 48khz). Headerless s16le mono is what is returned for the raw names.`,
  );
}

/** LINEAR16 from Google is a RIFF/WAVE file; return only the sample bytes (the `data` chunk). */
export function stripWavHeader(wav: Uint8Array): Uint8Array {
  const dv = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const tag = (o: number) => String.fromCharCode(wav[o]!, wav[o + 1]!, wav[o + 2]!, wav[o + 3]!);
  if (wav.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") {
    throw new Error("google adapter: LINEAR16 response is not a WAV file — refusing to hand back unknown bytes as PCM");
  }
  let o = 12;
  while (o + 8 <= wav.length) {
    const size = dv.getUint32(o + 4, true);
    if (tag(o) === "data") return wav.subarray(o + 8, Math.min(wav.length, o + 8 + size));
    o += 8 + size + (size % 2);
  }
  throw new Error("google adapter: WAV response has no data chunk");
}

function ttsText(req: TtsRequest): string {
  assertPronunciations(req.pronunciations, "google");
  for (const p of req.pronunciations ?? []) {
    if (p.lang !== undefined || p.ipa !== undefined) {
      throw new Error(
        `google adapter: pronunciation "${p.word}" uses ${p.lang !== undefined ? "lang" : "ipa"}, which needs SSML — the Chirp 3 HD ` +
          `route here sends plain text. Use { alias } (it is applied to the text), or route this call to azure.`,
      );
    }
  }
  return applyPronunciations(req.text, req.pronunciations, (p) => p.alias!);
}

export function googleTtsAdapter(
  config: { credentials?: string; baseUrl?: string; fetch?: typeof fetch } = {},
): ProviderAdapter {
  const fetchImpl = config.fetch ?? fetch;
  const baseUrl = (config.baseUrl ?? DEFAULT_BASE_URLS.google).replace(/\/$/, "");
  let cached: { token: string; expiresAt: number } | undefined;

  async function token(): Promise<string> {
    if (cached && cached.expiresAt - 60_000 > Date.now()) return cached.token;
    // A key of its own for speech: config.credentials, else GOOGLE_TTS_CREDENTIALS (a service account with ONLY the
    // role it needs for Text-to-Speech), else the shared Vertex service account (GOOGLE_VERTEX_CREDENTIALS).
    cached = await mintAccessToken(resolveCredentials({ credentials: config.credentials ?? env().GOOGLE_TTS_CREDENTIALS }), fetchImpl);
    return cached.token;
  }

  async function tts(req: TtsRequest): Promise<PodcastResult> {
    if (req.wordTimings) {
      throw new Error("google adapter: wordTimings is Azure only — Google's synthesize route returns no word boundaries here");
    }
    const text = ttsText(req);
    if (Buffer.byteLength(text, "utf8") > MAX_INPUT_BYTES) {
      throw new Error(`google adapter: input is over Google's ${MAX_INPUT_BYTES}-byte limit per request — split the text into sentences`);
    }
    const cls = voiceClassOf(req.voiceId);
    const { enc, mimeType, stripWav } = encodingFor(req.format);
    const languageCode = req.lang ?? req.voiceId.split("-").slice(0, 2).join("-");
    const audioConfig: Record<string, unknown> = { ...enc };
    if (req.rate !== undefined) audioConfig.speakingRate = req.rate;

    const res = await fetchImpl(`${baseUrl}/text:synthesize`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${await token()}` },
      body: JSON.stringify({ input: { text }, voice: { languageCode, name: req.voiceId }, audioConfig }),
    });
    if (!res.ok) {
      throw new Error(`google tts ${res.status}: ${(await res.text().catch(() => "")).slice(0, 300)}`);
    }
    const data = (await res.json()) as { audioContent?: string };
    if (!data.audioContent) throw new Error("google tts: response contained no audioContent");
    const bytes = new Uint8Array(Buffer.from(data.audioContent, "base64"));
    const audio = stripWav ? stripWavHeader(bytes) : bytes;

    const usage = freshUsage({
      provider: "google",
      model: req.spec.model,
      region: regionOfHost(baseUrl),
      transport: "http",
      capability: "tts",
      inputTokens: 0,
      outputTokens: 0,
    });
    const price = getMediaPrice("google", `tts-${cls}`);
    if (!price) throw new Error(`google adapter: no price row for voice class ${cls} — refusing to book this call at $0`);
    usage.costUsd = (text.length / 1000) * price.usd; // billed per character sent, SSML tags counted (none here)
    usage.costBasis = "estimated";
    return { audio, mimeType, usage };
  }

  return { name: "google", tts };
}
