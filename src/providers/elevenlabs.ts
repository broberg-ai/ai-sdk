// ElevenLabs adapter (F020). Text-to-Dialogue (eleven_v3) turns a manuscript of
// {text, voice_id} turns into ONE cohesive multi-voice audio episode — the
// "instant podcast" primitive. Also single-voice TTS + voice listing. Audio out
// is MP3 bytes; billed per character. Key from ELEVENLABS_API_KEY.
import { DEFAULT_BASE_URLS } from "../cost/default-hosts.js";
import { freshUsage } from "../cost/usage.js";
import { applyPronunciations, assertPronunciations } from "./pronunciation.js";
import type { Pronunciation } from "./pronunciation.js";
import type { ProviderAdapter, DialogueRequest, TtsRequest, PodcastResult } from "../types.js";
import { getMediaPrice } from "../cost/media-pricing.js";
import { env } from "../env.js";

/** Curated Danish voices (F020.3) — friendly name → ElevenLabs voiceId. Apps can
 *  pass these names to `ai.podcast`/`ai.tts` instead of raw IDs. */
export const ELEVENLABS_DANISH_VOICES: Record<string, string> = {
  soren: "xj6X4BCUsv9oxohm1E8o",
  jesper: "Bl1YwS3uJac5zEOSNESn",
  mads: "BIWC0507fYMfhPcAEIRP",
  noam: "V34B5u5UbLdNJVEkcgXp",
  camilla: "4RklGmuxoAskAbGXplXN",
};

/** Resolve a curated voice name to its voiceId; pass a raw voiceId through unchanged. */
export function resolveVoice(nameOrId: string): string {
  return ELEVENLABS_DANISH_VOICES[nameOrId] ?? nameOrId;
}

export interface ElevenLabsVoice {
  voiceId: string;
  name: string;
  language?: string;
}

/** F051 — ElevenLabs has no SSML, so only `alias` can be honoured here.
 *
 *  An `ipa`-only entry THROWS rather than being skipped. A silent drop is the shape
 *  this package removed in F049 (a prefix ignored by the wrong provider): the call
 *  succeeds, the word is still mispronounced, and the caller believes it was fixed. */
function ttsText(req: { text: string; pronunciations?: Pronunciation[] }): string {
  assertPronunciations(req.pronunciations, "elevenlabs");
  for (const p of req.pronunciations ?? []) {
    if (p.lang !== undefined) {
      throw new Error(
        `elevenlabs adapter: pronunciation "${p.word}" uses lang, which switches the speech engine inside the ` +
          `utterance — ElevenLabs cannot. Use { alias } here, or route this call to azure.`,
      );
    }
    if (p.ipa !== undefined) {
      throw new Error(
        `elevenlabs adapter: pronunciation "${p.word}" uses ipa, which needs SSML — ` +
          `ElevenLabs has none. Use { alias } here, or route this call to azure.`,
      );
    }
  }
  return applyPronunciations(req.text, req.pronunciations, (p) => p.alias!);
}

export function elevenlabsAdapter(
  config: { apiKey?: string; baseUrl?: string; fetch?: typeof fetch; pricePer1kChars?: number } = {},
): ProviderAdapter & {
  listVoices(): Promise<ElevenLabsVoice[]>;
} {
  const baseUrl = config.baseUrl ?? DEFAULT_BASE_URLS.elevenlabs;
  const fetchImpl = config.fetch ?? fetch;

  function key(): string {
    const k = config.apiKey ?? env().ELEVENLABS_API_KEY;
    if (!k) throw new Error("elevenlabs adapter: API key not set (env ELEVENLABS_API_KEY)");
    return k;
  }

  function priceFor(chars: number, model: string): ReturnType<typeof freshUsage> {
    const usage = freshUsage({
      provider: "elevenlabs",
      model,
      transport: "http",
      capability: "podcast",
      inputTokens: 0,
      outputTokens: 0,
    });
    usage.costUsd = (chars / 1000) * (config.pricePer1kChars ?? getMediaPrice("elevenlabs", "tts")?.usd ?? 0);
    usage.costBasis = config.pricePer1kChars !== undefined ? "computed" : "estimated";
    return usage;
  }

  // Multi-voice dialogue → one episode. POST /text-to-dialogue.
  async function dialogue(req: DialogueRequest): Promise<PodcastResult> {
    const res = await fetchImpl(`${baseUrl}/text-to-dialogue`, {
      method: "POST",
      headers: { "xi-api-key": key(), "content-type": "application/json", accept: "audio/mpeg" },
      body: JSON.stringify({
        model_id: req.spec.model,
        // F051.4 — PER LINE. The endpoint takes each turn's text separately, so the
        // dictionary applies exactly as it does in tts; composing the script into one
        // string first would let a replacement run across a speaker boundary.
        inputs: req.inputs.map((t) => ({
          text: ttsText({ text: t.text, pronunciations: req.pronunciations }),
          voice_id: t.voiceId,
        })),
        ...(req.format ? { output_format: req.format } : {}),
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`elevenlabs dialogue ${res.status}: ${body.slice(0, 300)}`);
    }
    const audio = new Uint8Array(await res.arrayBuffer());
    const chars = req.inputs.reduce((n, t) => n + t.text.length, 0);
    return { audio, mimeType: "audio/mpeg", usage: priceFor(chars, req.spec.model) };
  }

  // Single-voice TTS. POST /text-to-speech/{voice_id}.
  async function tts(req: TtsRequest): Promise<PodcastResult> {
    const model = req.spec.model;
    const res = await fetchImpl(`${baseUrl}/text-to-speech/${req.voiceId}`, {
      method: "POST",
      headers: { "xi-api-key": key(), "content-type": "application/json", accept: "audio/mpeg" },
      body: JSON.stringify({ text: ttsText(req), model_id: model }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`elevenlabs tts ${res.status}: ${body.slice(0, 300)}`);
    }
    const audio = new Uint8Array(await res.arrayBuffer());
    return { audio, mimeType: "audio/mpeg", usage: priceFor(req.text.length, model) };
  }

  async function listVoices(): Promise<ElevenLabsVoice[]> {
    const res = await fetchImpl(`${baseUrl}/voices`, { headers: { "xi-api-key": key() } });
    if (!res.ok) throw new Error(`elevenlabs voices ${res.status}`);
    const data = (await res.json()) as { voices?: { voice_id: string; name: string; labels?: { language?: string } }[] };
    return (data.voices ?? []).map((v) => ({ voiceId: v.voice_id, name: v.name, language: v.labels?.language }));
  }

  return { name: "elevenlabs", dialogue, tts, listVoices };
}
