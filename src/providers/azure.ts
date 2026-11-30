// Azure Speech (Cognitive Services) TTS adapter (F026). Natural EU-resident
// neural Danish read-aloud behind the existing `ai.tts` capability. Azure Speech
// is NOT reachable via OpenRouter (that proxies LLM chat/completions only) — this
// is a direct SSML REST call, region-pinned to an EU host. Audio out is MP3 bytes;
// billed per character. Key + region from AZURE_SPEECH_KEY / AZURE_SPEECH_REGION.
import { freshUsage } from "../cost/usage.js";
import { classifyRegionName, type Region } from "../cost/region.js";
import { xmlEscape, applyPronunciations, assertPronunciations } from "./pronunciation.js";
import type { ProviderAdapter, TtsRequest, TtsStreamRequest, TtsStreamEvent, PodcastResult, TranscribeRequest, TranscribeResult, TranscribeStreamRequest, TranscribeStreamEvent } from "../types.js";
import type { WebSocketCtor } from "./mistral.js";
import { getMediaPrice } from "../cost/media-pricing.js";
import { alignWordTimings, type AzureWordBoundary } from "./word-timings.js";
import { readZipEntry, listZipEntries } from "./zip.js";
import { env } from "../env.js";

/** Fast-transcription REST api-version. 2025-10-15 is required for the `phraseList`
 *  biasing field (2024-11-15 rejects it as "Invalid JSON"); both serve plain
 *  transcription. Override via config.sttApiVersion. (Live-verified F029.) */
const DEFAULT_STT_API_VERSION = "2025-10-15";

/** Default region — EU/GDPR-clean. Override via config.region / AZURE_SPEECH_REGION. */
const DEFAULT_REGION = "westeurope";

/** Default MP3 output (Azure's X-Microsoft-OutputFormat). */
const DEFAULT_FORMAT = "audio-24khz-48kbitrate-mono-mp3";

/** F105.1 — two-letter code → the locale Azure's recogniser needs. Others must pass a BCP-47 locale. */
const AZURE_STT_LOCALE: Record<string, string> = { da: "da-DK", en: "en-US", de: "de-DE", sv: "sv-SE", nb: "nb-NO", no: "nb-NO", fr: "fr-FR", es: "es-ES", nl: "nl-NL", fi: "fi-FI" };
const AZURE_STT_RATE = 16000;
const AZURE_STT_DEFAULT_TIMEOUT_MS = 30000;
const AZURE_STT_FRAME = 16000; // bytes per audio frame (0.5 s) — large chunks from the caller are split

/** F104.1 — the Azure output formats `ttsStream` accepts, each with the MIME type of what it sends.
 *  Raw PCM first: a live voice wire wants s16le with no decode step. `ai.tts` still labels every
 *  answer `audio/mpeg`; the stream tells the truth per format. */
export const AZURE_STREAM_FORMATS: Record<string, string> = {
  "raw-16khz-16bit-mono-pcm": "audio/L16;rate=16000",
  "raw-24khz-16bit-mono-pcm": "audio/L16;rate=24000",
  "raw-48khz-16bit-mono-pcm": "audio/L16;rate=48000",
  "riff-16khz-16bit-mono-pcm": "audio/wav",
  "audio-16khz-32kbitrate-mono-mp3": "audio/mpeg",
  "audio-24khz-48kbitrate-mono-mp3": "audio/mpeg",
  "audio-48khz-192kbitrate-mono-mp3": "audio/mpeg",
};

/** Short language code → Azure STT locale. A full locale ("da-DK") passes through;
 *  omitted language defaults to da-DK (the EU-Danish use-case this was built for). */
const AZURE_LOCALE_MAP: Record<string, string> = {
  da: "da-DK", en: "en-US", de: "de-DE", sv: "sv-SE", nb: "nb-NO", no: "nb-NO",
  fi: "fi-FI", nl: "nl-NL", fr: "fr-FR", es: "es-ES", it: "it-IT", pt: "pt-PT",
};
function toAzureLocale(lang?: string): string {
  if (!lang) return "da-DK";
  if (lang.includes("-")) return lang;
  return AZURE_LOCALE_MAP[lang.toLowerCase()] ?? lang;
}

/** A curated Danish-speaking Azure voice, exposed so a consuming app can render a
 *  picker. `native` = a true da-DK voice (most natural); otherwise a multilingual
 *  voice that also speaks Danish (Azure has only 2 native da-DK voices). */
export interface AzureVoiceInfo {
  /** Friendly name a caller passes as `voice` (e.g. "christel"). */
  name: string;
  /** Full Azure voice name (e.g. "da-DK-ChristelNeural"). */
  voiceId: string;
  gender: "female" | "male";
  /** Display label for a UI picker. */
  display: string;
  /** True for the 2 native da-DK voices; false for multilingual voices speaking Danish. */
  native: boolean;
  /** Per-voice default speaking rate, applied when a call passes no explicit `rate`
   *  (e.g. Christel reads a touch fast, so her natural default is 0.85). Omitted = 1 (normal). */
  defaultRate?: number;
}

/** Curated da-DK roster (F026) — 2 native + 4 multilingual, 3 of each gender.
 *  Verified against Azure's voices/list (only Christel + Jeppe are native da-DK). */
export const AZURE_DANISH_VOICE_LIST: AzureVoiceInfo[] = [
  { name: "christel", voiceId: "da-DK-ChristelNeural", gender: "female", display: "Christel", native: true, defaultRate: 0.85 },
  { name: "seraphina", voiceId: "de-DE-SeraphinaMultilingualNeural", gender: "female", display: "Seraphina", native: false },
  { name: "ava", voiceId: "en-US-AvaMultilingualNeural", gender: "female", display: "Ava", native: false },
  { name: "jeppe", voiceId: "da-DK-JeppeNeural", gender: "male", display: "Jeppe", native: true },
  { name: "florian", voiceId: "de-DE-FlorianMultilingualNeural", gender: "male", display: "Florian", native: false },
  { name: "andrew", voiceId: "en-US-AndrewMultilingualNeural", gender: "male", display: "Andrew", native: false },
];

/** Friendly name → full Azure voice name. Distinct from ELEVENLABS_DANISH_VOICES so
 *  the client's resolveVoice passes these through unchanged to this adapter. */
export const AZURE_DANISH_VOICES: Record<string, string> = Object.fromEntries(
  AZURE_DANISH_VOICE_LIST.map((v) => [v.name, v.voiceId]),
);

/** The curated Danish voice roster, for a consuming app to present in a picker. */
export function listAzureDanishVoices(): AzureVoiceInfo[] {
  return AZURE_DANISH_VOICE_LIST;
}

/** Resolve a curated friendly name to its full Azure voice; pass a full voice name
 *  (e.g. "da-DK-ChristelNeural") through unchanged. */
export function resolveAzureVoice(nameOrVoice: string): string {
  return AZURE_DANISH_VOICES[nameOrVoice] ?? nameOrVoice;
}

// F051 — one escaper, shared with the pronunciation engine. Two escapers would
// eventually disagree, and a disagreement between them is a hole, not a cosmetic
// difference: the dictionary writes ATTRIBUTE values into the same document.


/** Derive the BCP-47 locale from a voice name: "da-DK-ChristelNeural" → "da-DK".
 *  Exported so the F037 voice registry derives locales from this one implementation
 *  instead of keeping a second copy of the rule. */
export function localeOf(voice: string): string {
  const parts = voice.split("-");
  return parts.length >= 2 ? `${parts[0]}-${parts[1]}` : "en-US";
}

export function azureAdapter(
  config: {
    apiKey?: string;
    region?: string;
    fetch?: typeof fetch;
    pricePer1kChars?: number;
    /** F105.1 — injectable WebSocket for the streaming STT route (tests); default the global one. */
    webSocket?: WebSocketCtor;
    /** USD per audio-minute for transcribe (overrides AZURE_STT_PRICE_PER_MIN). */
    sttPricePerMin?: number;
    /** STT base URL override (e.g. a resource custom domain). */
    sttBaseUrl?: string;
    /** Resource name → custom-domain host `{resource}.cognitiveservices.azure.com`
     *  (or env AZURE_SPEECH_RESOURCE).
     *
     *  **STT works without it** — the regional host is a legitimate route for
     *  `speechtotext/transcriptions` and is the tested default (F029).
     *
     *  **BATCH SYNTHESIS REQUIRES IT.** Every example in Microsoft's batch-synthesis
     *  docs uses the resource host; the regional host is shown nowhere, and cms measured
     *  it answering 401 with a valid key (F055.3). Without this set, `wordTimings` fails
     *  before the call rather than spending your time on Azure's "invalid subscription
     *  key or wrong API endpoint" — which names the key first and sends you the wrong way. */
    resource?: string;
    /** Fast-transcription api-version (overrides the GA default). */
    sttApiVersion?: string;
    /** F055 — how long to wait for a batch synthesis job. Default 180s (Microsoft's own
     *  95th percentile is 120s). */
    batchTimeoutMs?: number;
    /** F055 — poll interval for batch synthesis. Default 3s. */
    batchPollMs?: number;
    /** phraseList biasing weight (0–2) applied when a call passes `phrases`. Default 1.5. */
    sttBiasingWeight?: number;
  } = {},
): ProviderAdapter {
  const fetchImpl = config.fetch ?? fetch;

  function key(): string {
    const k = config.apiKey ?? env().AZURE_SPEECH_KEY;
    if (!k) throw new Error("azure adapter: API key not set (env AZURE_SPEECH_KEY)");
    return k;
  }
  function region(): string {
    return config.region ?? env().AZURE_SPEECH_REGION ?? DEFAULT_REGION;
  }
  /** STT host. Default = regional cognitive host; a resource name (config/env) →
   *  the custom-domain host (some resources require it). Live-verified per resource. */
  /** Residency of the STT host we will ACTUALLY call. sttBaseUrl() may come from a
   *  custom URL or a resource name, neither of which derives from region() — so
   *  reading region() here reported "eu" for a call to a US resource whenever
   *  AZURE_SPEECH_REGION was left at its default. Exactly the failure F042 exists to
   *  prevent, found in review of F042. A resource host carries no region in its name,
   *  so it is honestly "unknown" unless an explicit region says otherwise. */
  function sttRegion(): Region {
    if (config.sttBaseUrl || config.resource || env().AZURE_SPEECH_RESOURCE) {
      // An explicitly-set region still wins — the caller told us where the resource is.
      return config.region ?? env().AZURE_SPEECH_REGION
        ? classifyRegionName(region())
        : "unknown";
    }
    return classifyRegionName(region());
  }

  /** The host AND how we arrived at it. The second half is load-bearing: batch synthesis
   *  must refuse the regional host, and STT must not — so a caller cannot be judged on the
   *  URL string alone. "explicit" means the caller named it and owns where it forwards. */
  function sttHost(): { url: string; source: "explicit" | "resource" | "regional-fallback" } {
    if (config.sttBaseUrl) return { url: config.sttBaseUrl.replace(/\/$/, ""), source: "explicit" };
    const resource = config.resource ?? env().AZURE_SPEECH_RESOURCE;
    if (resource) return { url: `https://${resource}.cognitiveservices.azure.com`, source: "resource" };
    return { url: `https://${region()}.api.cognitive.microsoft.com`, source: "regional-fallback" };
  }

  function sttBaseUrl(): string {
    return sttHost().url;
  }

  function priceFor(chars: number, model: string): ReturnType<typeof freshUsage> {
    const usage = freshUsage({
      provider: "azure",
      model,
      // Same region() that picked the host. westeurope by default, but
      // config.region / AZURE_SPEECH_REGION can point this at eastus.
      region: classifyRegionName(region()),
      transport: "http",
      capability: "tts",
      inputTokens: 0,
      outputTokens: 0,
    });
    usage.costUsd = (chars / 1000) * (config.pricePer1kChars ?? getMediaPrice("azure", "tts")?.usd ?? 0);
    return usage;
  }

  /** The SSML both TTS routes send. ONE builder: the real-time and batch routes must
   *  speak the same thing, or a word list would describe audio the other route produced.
   *  It also keeps F051's escaping reasoning in one place rather than in two. */
  function buildSsml(req: TtsRequest): string {
    const voice = resolveAzureVoice(req.voiceId);
    const lang = req.lang ?? localeOf(voice);
    // F051 — the dictionary applies AFTER escaping, on purpose. Before it, our tags
    // would be escaped away; on the raw text field, `text` would become a way INTO the
    // SSML. `pronunciations` is the controlled door, and the door is escaped too:
    // alias/ipa are attribute values, so an unescaped `alias: '" onload="'` would make
    // the dictionary the injection route the field exists to close.
    assertPronunciations(req.pronunciations, "azure");
    const escaped = applyPronunciations(
      xmlEscape(req.text),
      req.pronunciations,
      (p, matched) =>
        p.lang !== undefined
          ? `<lang xml:lang='${xmlEscape(p.lang)}'>${matched}</lang>` // F051.2 — validated BCP-47 AND escaped
          : p.ipa !== undefined
            ? `<phoneme alphabet='ipa' ph='${xmlEscape(p.ipa)}'>${matched}</phoneme>`
            : `<sub alias='${xmlEscape(p.alias!)}'>${matched}</sub>`,
      xmlEscape,
    );
    // Speaking rate via SSML <prosody>: a multiplier of the default (1 = normal,
    // 0.9 = 10% slower). An explicit req.rate wins; else the voice's own defaultRate.
    const effRate = req.rate ?? AZURE_DANISH_VOICE_LIST.find((v) => v.voiceId === voice)?.defaultRate;
    const inner =
      effRate != null && effRate !== 1 ? `<prosody rate='${effRate}'>${escaped}</prosody>` : escaped;
    return `<speak version='1.0' xml:lang='${lang}'>` + `<voice name='${voice}'>${inner}</voice></speak>`;
  }

  // Single-voice TTS. POST .../cognitiveservices/v1 with an SSML body.
  async function tts(req: TtsRequest): Promise<PodcastResult> {
    if (req.wordTimings) return ttsBatch(req);
    const format = req.format ?? DEFAULT_FORMAT;
    // F055.4 — built ONCE and both sent and returned. Calling buildSsml a second time
    // for the result would be a rebuild, and a rebuild can diverge from what was sent:
    // the consumer would then hold markup describing audio they do not have.
    const ssml = buildSsml(req);
    const res = await fetchImpl(
      `https://${region()}.tts.speech.microsoft.com/cognitiveservices/v1`,
      {
        method: "POST",
        headers: {
          "Ocp-Apim-Subscription-Key": key(),
          "Content-Type": "application/ssml+xml",
          "X-Microsoft-OutputFormat": format,
        },
        body: ssml,
      },
    );
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`azure tts ${res.status}: ${body.slice(0, 300)}`);
    }
    const audio = new Uint8Array(await res.arrayBuffer());
    return { audio, mimeType: "audio/mpeg", ssml, usage: priceFor(req.text.length, req.spec.model) };
  }

  // F105.1 — streaming speech-to-text over Azure's Speech WebSocket (continuous recognition).
  // Wire format MEASURED 2026-11-30 against Azure Sweden Central with a Danish clip (no speech.config needed):
  //  - upgrade: wss://<region>.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1
  //    ?language=da-DK&format=simple, header Ocp-Apim-Subscription-Key. A bad key or locale is refused AT the
  //    upgrade (no HTTP detail in the browser-style API: close 1002 "Expected 101").
  //  - client frames are BINARY: 2-byte big-endian header length + "Path: audio\r\nX-RequestId: …\r\nX-Timestamp: …\r\n"
  //    (+ "Content-Type: audio/x-wav" on the first frame, whose body starts with a 44-byte WAV header) + PCM.
  //    An audio frame with an EMPTY body ends the audio.
  //  - server frames are text: HTTP-style headers WITHOUT a space after the colon ("X-RequestId:…\r\nPath:speech.phrase
  //    \r\nContent-Type:application/json; charset=utf-8\r\n\r\n") then a JSON body. Paths: turn.start,
  //    speech.startDetected, speech.hypothesis {"Text":…} (volatile, lower-case, no punctuation), speech.phrase
  //    {"RecognitionStatus":"Success","DisplayText":"Hej, …"} per utterance (several per stream when the speaker
  //    pauses), speech.endDetected, then {"RecognitionStatus":"EndOfDictation"} and turn.end {}.
  //    Silence only gives "InitialSilenceTimeout" with an empty DisplayText. (My first probe printed only the
  //    bodies and I wrote "bare JSON" — Node exposed it; Bun's first probe never ran the adapter.)
  // Events: hypothesis → `partial` (REPLACES the last), final → `delta` (append-only, joined with a space),
  // EndOfDictation → `done`. Every failure ends as an `error` event.
  async function* transcribeStream(req: TranscribeStreamRequest): AsyncIterable<TranscribeStreamEvent> {
    const events: TranscribeStreamEvent[] = [];
    let wake: (() => void) | undefined;
    let finished = false;
    const push = (ev: TranscribeStreamEvent): void => {
      if (finished) return;
      events.push(ev);
      if (ev.type === "done" || ev.type === "error") finished = true;
      wake?.();
    };
    let ws: ReturnType<typeof makeSocket> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutMs = req.timeoutMs ?? AZURE_STT_DEFAULT_TIMEOUT_MS;
    const arm = (what: string): void => {
      clearTimeout(timer);
      timer = setTimeout(() => push({ type: "error", message: `azure transcribeStream: no server message ${what} within ${timeoutMs} ms` }), timeoutMs);
    };
    const onAbort = (): void => push({ type: "error", message: "azure transcribeStream: aborted by the caller" });
    try {
      // Refusals first, before a socket exists — never silently ignored.
      if (req.phrases?.length) throw new Error("azure transcribeStream: phrases are not supported on the stream route (Azure's phrase list measured no effect on da-DK, F029.3) — use the Voxtral route or drop them");
      if (req.delayMs !== undefined) throw new Error("azure transcribeStream: delayMs does not exist on Azure's recogniser — it is a Voxtral setting");
      const rate = req.sampleRate ?? AZURE_STT_RATE;
      if (rate !== AZURE_STT_RATE) throw new Error(`azure transcribeStream: only ${AZURE_STT_RATE} Hz PCM is supported and measured (got ${rate}) — resample before sending`);
      const lang = !req.language ? "da-DK" : req.language.includes("-") ? req.language : AZURE_STT_LOCALE[req.language];
      if (!lang) throw new Error(`azure transcribeStream: language "${req.language}" has no default locale — pass a BCP-47 locale such as "da-DK"`);
      const WS = config.webSocket ?? (globalThis as { WebSocket?: WebSocketCtor }).WebSocket;
      if (!WS) throw new Error("azure transcribeStream: no global WebSocket in this runtime (needs Bun or Node >= 22)");
      const connectionId = crypto.randomUUID().replace(/-/g, "").toUpperCase();
      const requestId = crypto.randomUUID().replace(/-/g, "").toUpperCase();
      const url = `wss://${region()}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=${encodeURIComponent(lang)}&format=simple`;
      ws = makeSocket(WS, url, { "Ocp-Apim-Subscription-Key": key(), "X-ConnectionId": connectionId });
      ws.binaryType = "arraybuffer";
      req.signal?.addEventListener("abort", onAbort, { once: true });
      arm("at connect");

      let bytes = 0;
      let text = "";
      const frame = (first: boolean, body: Uint8Array): Uint8Array => {
        const head = new TextEncoder().encode(
          `Path: audio\r\nX-RequestId: ${requestId}\r\nX-Timestamp: ${new Date().toISOString()}\r\n` + (first ? "Content-Type: audio/x-wav\r\n" : ""),
        );
        const out = new Uint8Array(2 + head.length + body.length);
        new DataView(out.buffer).setUint16(0, head.length, false);
        out.set(head, 2);
        out.set(body, 2 + head.length);
        return out;
      };
      const wav = (): Uint8Array => {
        const b = new Uint8Array(44);
        const v = new DataView(b.buffer);
        b.set(new TextEncoder().encode("RIFF"), 0); v.setUint32(4, 0x7fffffff - 36, true);
        b.set(new TextEncoder().encode("WAVEfmt "), 8); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
        v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
        b.set(new TextEncoder().encode("data"), 36); v.setUint32(40, 0x7fffffff - 36, true); // length unknown: a large dummy
        return b;
      };

      const pump = async (): Promise<void> => {
        try {
          let first = true;
          for await (const chunk of req.audio) {
            for (let i = 0; i < chunk.length; i += AZURE_STT_FRAME) {
              if (finished) return;
              const part = chunk.subarray(i, i + AZURE_STT_FRAME);
              bytes += part.length;
              ws!.send(frame(first, first ? new Uint8Array([...wav(), ...part]) : part));
              first = false;
            }
          }
          if (finished) return;
          if (first) { ws!.send(frame(true, wav())); } // no audio at all: still a valid (empty) turn
          ws!.send(frame(false, new Uint8Array(0))); // empty frame = end of audio
          arm("after the audio ended");
        } catch (e) {
          push({ type: "error", message: `azure transcribeStream: sending audio failed — ${e instanceof Error ? e.message : String(e)}` });
        }
      };

      ws.onopen = () => { clearTimeout(timer); arm("after connect"); void pump(); };
      ws.onmessage = (ev) => {
        arm(finished ? "" : "since the last message");
        const raw = typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer);
        const split = raw.indexOf("\r\n\r\n");
        const path = split >= 0 ? /Path:\s*(\S+)/.exec(raw.slice(0, split))?.[1] : undefined;
        let m: Record<string, any>;
        try {
          m = JSON.parse(split >= 0 ? raw.slice(split + 4) || "{}" : raw);
        } catch {
          push({ type: "error", message: "azure transcribeStream: server sent a message whose body is not JSON" });
          return;
        }
        if (path === "turn.end" && !finished) {
          // End of the turn without an EndOfDictation first: finish with what we have.
          m = { RecognitionStatus: "EndOfDictation" };
        }
        const status = m.RecognitionStatus as string | undefined;
        if (status === "Success") {
          const t = String(m.DisplayText ?? "").trim();
          if (t) { const d = text ? ` ${t}` : t; text += d; push({ type: "delta", text: d }); }
        } else if (status === "EndOfDictation") {
          const seconds = bytes / (2 * rate);
          const usage = freshUsage({ provider: "azure", model: req.spec.model, region: classifyRegionName(region()), transport: "http", capability: "transcribe", inputTokens: 0, outputTokens: 0 });
          const price = config.sttPricePerMin ?? getMediaPrice("azure", "stt-stream")?.usd;
          usage.costUsd = price === undefined ? 0 : (seconds / 60) * price;
          usage.costBasis = price === undefined ? "unpriced" : "computed";
          push({ type: "done", text, usage, language: lang });
        } else if (status && status !== "InitialSilenceTimeout" && status !== "NoMatch") {
          push({ type: "error", message: `azure transcribeStream: recogniser answered ${status}`, code: status });
        } else if (!status && typeof m.Text === "string" && m.Text) {
          push({ type: "partial", text: m.Text });
        }
      };
      ws.onerror = (ev) => push({ type: "error", message: `azure transcribeStream: connection error${(ev as { message?: string })?.message ? ` — ${(ev as { message?: string }).message}` : ""} (a refused upgrade means a wrong key, region or locale)` });
      ws.onclose = (ev) => push({ type: "error", message: `azure transcribeStream: connection closed (${ev?.code ?? "?"}${ev?.reason ? ` ${ev.reason}` : ""}) before the recognition finished` });

      for (;;) {
        while (events.length > 0) {
          const ev = events.shift()!;
          yield ev;
          if (ev.type === "done" || ev.type === "error") return;
        }
        if (finished) return;
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    } catch (e) {
      yield { type: "error", message: e instanceof Error ? e.message : String(e) };
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener("abort", onAbort);
      finished = true;
      try { ws?.close(1000); } catch { /* already closed */ }
    }
  }

  function makeSocket(WS: WebSocketCtor, url: string, headers: Record<string, string>) {
    return new WS(url, { headers });
  }

  // F104.1 — the real-time route, yielded chunk by chunk. SAME buildSsml and priceFor as `tts`, so
  // a streamed sentence is exactly the sentence `ai.tts` would have returned whole. Every failure
  // (bad format, bad pronunciation, HTTP error, dead body, abort) ends as an `error` event.
  async function* ttsStream(req: TtsStreamRequest): AsyncIterable<TtsStreamEvent> {
    try {
      const format = req.format ?? DEFAULT_FORMAT;
      const mimeType = AZURE_STREAM_FORMATS[format];
      if (!mimeType) {
        throw new Error(`azure ttsStream: format "${format}" is not one the stream supports — use ${Object.keys(AZURE_STREAM_FORMATS).join(", ")}`);
      }
      const ssml = buildSsml({ ...req, wordTimings: undefined });
      const res = await fetchImpl(`https://${region()}.tts.speech.microsoft.com/cognitiveservices/v1`, {
        method: "POST",
        headers: { "Ocp-Apim-Subscription-Key": key(), "Content-Type": "application/ssml+xml", "X-Microsoft-OutputFormat": format },
        body: ssml,
        signal: req.signal,
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`azure ttsStream ${res.status}: ${body.slice(0, 300)}`);
      }
      if (!res.body) throw new Error("azure ttsStream: the response had no body");
      const reader = res.body.getReader();
      let bytes = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          bytes += value.byteLength;
          yield { type: "audio", chunk: value };
        }
      }
      if (bytes === 0) throw new Error("azure ttsStream: Azure answered 200 but sent no audio");
      yield { type: "done", usage: priceFor(req.text.length, req.spec.model), format, mimeType, bytes };
    } catch (e) {
      yield { type: "error", message: req.signal?.aborted ? "azure ttsStream: aborted by the caller" : e instanceof Error ? e.message : String(e) };
    }
  }

  /** F055 — TTS via BATCH synthesis, the only Azure route that reports word boundaries.
   *
   *  NOT the same call shape as the real-time route: submit → poll → fetch a ZIP.
   *  Microsoft quotes 10-20s for half of all jobs and up to 120s for 95%, so this is
   *  for pre-generated, cached audio — not for a user waiting on a page.
   *
   *  **NOT RUNTIME-VERIFIED in this repo (11 September 2026).** There is no Azure key
   *  in ai-sdk's .env and none in its vault, so this path is written against Microsoft's
   *  own documented request/response examples and has never been run against the live
   *  service. The ZIP reader and the alignment ARE proven offline; what is unproven is
   *  the network round-trip. cms holds the key and runs the first real call. */
  async function ttsBatch(req: TtsRequest): Promise<PodcastResult> {
    // NOT simply sttBaseUrl(): that falls back to the REGIONAL host, and batch synthesis
    // does not answer there. Microsoft's docs use {resource}.cognitiveservices.azure.com in
    // all four examples and list no 401 at all — so the 401 cms measured comes from the
    // gateway before the API, and Azure's own wording ("invalid subscription key or wrong
    // API endpoint") names the key first and costs the reader the twenty minutes it cost
    // them. Refuse the IMPLICIT fallback only: STT is legitimately regional (F029), and an
    // explicit sttBaseUrl is the caller's own decision about their own gateway.
    // F055.4 — same rule as the real-time route: built once, sent and returned.
    const ssml = buildSsml(req);
    const picked = sttHost();
    if (picked.source === "regional-fallback") {
      throw new Error(
        `azure batch synthesis (wordTimings) needs the resource's custom subdomain, not the ` +
          `regional host ${picked.url}. Set AZURE_SPEECH_RESOURCE (or config.resource) to your ` +
          `Speech resource name so the call goes to {resource}.cognitiveservices.azure.com, and ` +
          `make sure custom subdomain is enabled on that resource. Azure answers 401 here with a ` +
          `VALID key, and its message blames the key — measured by cms 11 September 2026.`,
      );
    }
    const host = picked.url;
    const api = "api-version=2024-04-01";
    const id = `wt-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const headers = { "Ocp-Apim-Subscription-Key": key(), "Content-Type": "application/json" };

    const put = await fetchImpl(`${host}/texttospeech/batchsyntheses/${id}?${api}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        inputKind: "SSML",
        inputs: [{ content: ssml }],
        properties: {
          wordBoundaryEnabled: true,
          // ONE audio file and ONE word list for the whole text. Without it a chunked
          // input yields per-chunk offsets that somebody has to re-base — the kind of
          // arithmetic that looks right and is 40 ms wrong by the end.
          concatenateResult: true,
          ...(req.format ? { outputFormat: req.format } : {}),
        },
      }),
    });
    if (!put.ok) {
      const body = await put.text().catch(() => "");
      throw new Error(`azure batch synthesis submit ${put.status}: ${body.slice(0, 300)}`);
    }

    // Poll. The ceiling is Microsoft's own 95th percentile (120s) with headroom, and it
    // FAILS rather than returning a half-answer: a timeout that resolved with no audio
    // would look like a text that produced none.
    const deadline = Date.now() + (config.batchTimeoutMs ?? 180_000);
    let resultUrl = "";
    for (;;) {
      const get = await fetchImpl(`${host}/texttospeech/batchsyntheses/${id}?${api}`, {
        headers: { "Ocp-Apim-Subscription-Key": key() },
      });
      if (!get.ok) {
        const body = await get.text().catch(() => "");
        throw new Error(`azure batch synthesis poll ${get.status}: ${body.slice(0, 300)}`);
      }
      const job = (await get.json()) as { status?: string; outputs?: { result?: string } };
      if (job.status === "Succeeded") {
        resultUrl = job.outputs?.result ?? "";
        break;
      }
      if (job.status === "Failed") throw new Error(`azure batch synthesis ${id} failed`);
      if (Date.now() > deadline) {
        throw new Error(
          `azure batch synthesis ${id} still "${job.status}" after ` +
            `${Math.round((config.batchTimeoutMs ?? 180_000) / 1000)}s`,
        );
      }
      await new Promise((r) => setTimeout(r, config.batchPollMs ?? 3000));
    }
    if (!resultUrl) throw new Error(`azure batch synthesis ${id} succeeded without a result URL`);

    const zipRes = await fetchImpl(resultUrl, { headers: { "Ocp-Apim-Subscription-Key": key() } });
    if (!zipRes.ok) {
      throw new Error(`azure batch synthesis results ${zipRes.status}`);
    }
    const zip = new Uint8Array(await zipRes.arrayBuffer());

    const audio = readZipEntry(zip, "0001.wav");
    if (!audio) {
      throw new Error(`azure batch synthesis: no 0001.wav in results; archive holds ${listZipEntries(zip).join(", ")}`);
    }
    const wordsRaw = readZipEntry(zip, "0001.word.json");
    if (!wordsRaw) {
      // Names what WAS there, so "boundaries were never generated" and "I looked in the
      // wrong place" are distinguishable from the message alone.
      throw new Error(
        `azure batch synthesis: wordTimings was requested but the archive has no ` +
          `0001.word.json; it holds ${listZipEntries(zip).join(", ")}`,
      );
    }
    const boundaries = JSON.parse(new TextDecoder().decode(wordsRaw)) as AzureWordBoundary[];

    return {
      audio,
      // Batch defaults to riff PCM, not mp3 — saying audio/mpeg here would be a lie the
      // browser would act on.
      mimeType: req.format?.includes("mp3") ? "audio/mpeg" : "audio/wav",
      ssml,
      // Aligned against the ORIGINAL text, with the dictionary, so the offsets index the
      // manuscript rather than the SSML we sent.
      wordTimings: alignWordTimings(req.text, boundaries, { pronunciations: req.pronunciations }),
      usage: priceFor(req.text.length, req.spec.model),
    };
  }

  // Speech-to-text (F029) via Azure fast transcription. Synchronous multipart POST
  // → { combinedPhrases:[{text}], durationMilliseconds }. da-DK forced (Voxtral can't).
  // Cost is per audio-minute from the response's real duration. EU-resident.
  async function transcribe(req: TranscribeRequest): Promise<TranscribeResult> {
    const locale = toAzureLocale(req.language);
    const definition: Record<string, unknown> = { locales: [locale] };
    // Bias toward known brand/jargon terms (F029.3) — lifts accuracy on names the
    // model wouldn't otherwise know (e.g. "cardmem", "Pins"). Other STTs ignore phrases.
    if (req.phrases && req.phrases.length > 0) {
      definition.phraseList = { phrases: req.phrases, biasingWeight: config.sttBiasingWeight ?? 1.5 };
    }
    const form = new FormData();
    form.append("audio", new Blob([req.audio]), "audio");
    form.append("definition", JSON.stringify(definition));
    const url = `${sttBaseUrl()}/speechtotext/transcriptions:transcribe?api-version=${config.sttApiVersion ?? DEFAULT_STT_API_VERSION}`;
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "Ocp-Apim-Subscription-Key": key() },
      body: form,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`azure transcribe ${res.status}: ${body.slice(0, 300)}`);
    }
    const data = (await res.json()) as {
      combinedPhrases?: { text?: string }[];
      durationMilliseconds?: number;
      // Fast-transcription phrases carry ms offsets + per-word timing (F036.1).
      phrases?: {
        text?: string;
        offsetMilliseconds?: number;
        durationMilliseconds?: number;
        words?: { text?: string; offsetMilliseconds?: number; durationMilliseconds?: number }[];
      }[];
    };
    const text = data.combinedPhrases?.[0]?.text ?? "";
    // Prefer the API's real duration; fall back to a caller-supplied durationSec.
    const minutes =
      data.durationMilliseconds != null
        ? data.durationMilliseconds / 60000
        : (req.durationSec ?? 0) / 60;
    const usage = freshUsage({
      provider: "azure",
      model: req.spec.model,
      region: sttRegion(),
      transport: "http",
      capability: "transcribe",
      inputTokens: 0,
      outputTokens: 0,
    });
    usage.costUsd = minutes * (config.sttPricePerMin ?? getMediaPrice("azure", "stt")?.usd ?? 0);
    const result: TranscribeResult = { text, usage };
    // Timestamps (F036.1) — Azure fast-transcription already returns phrases+words
    // with ms offsets; surface them on the same TranscribeResult shape as Whisper.
    // "word" granularity → words[]; any timestamps request → segments[].
    if (req.timestamps && req.timestamps.length > 0 && data.phrases) {
      const toSec = (ms?: number) => (ms ?? 0) / 1000;
      if (req.timestamps.includes("word")) {
        const words = data.phrases.flatMap((p) => p.words ?? []);
        if (words.length > 0) {
          result.words = words.map((w) => ({
            word: w.text ?? "",
            start: toSec(w.offsetMilliseconds),
            end: toSec((w.offsetMilliseconds ?? 0) + (w.durationMilliseconds ?? 0)),
          }));
        }
      }
      result.segments = data.phrases.map((p) => ({
        text: p.text ?? "",
        start: toSec(p.offsetMilliseconds),
        end: toSec((p.offsetMilliseconds ?? 0) + (p.durationMilliseconds ?? 0)),
      }));
    }
    return result;
  }

  return { name: "azure", tts, ttsStream, transcribe, transcribeStream };
}
