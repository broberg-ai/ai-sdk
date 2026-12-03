import { describe, expect, test } from "bun:test";
import { googleTtsAdapter, encodingFor, stripWavHeader, voiceClassOf, GOOGLE_DANISH_VOICE_LIST } from "./google.js";
import { listVoices } from "../voices/index.js";
import { getMediaPrice } from "../cost/media-pricing.js";
import { DEFAULT_BASE_URLS } from "../cost/default-hosts.js";
import { generateKeyPairSync } from "node:crypto";
import type { TtsRequest } from "../types.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const CREDS = JSON.stringify({ client_email: "t@p.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), project_id: "p" });

function wav(pcm: Uint8Array): Uint8Array {
  const h = Buffer.alloc(44);
  h.write("RIFF"); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(16000, 24); h.writeUInt32LE(32000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  return new Uint8Array(Buffer.concat([h, pcm]));
}

/** Fake transport: the token endpoint, then text:synthesize. */
function transport(audio: Uint8Array) {
  const calls: { url: string; body?: any; auth?: string }[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    if (String(url).includes("oauth2.googleapis.com")) return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }));
    calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined, auth: (init?.headers as any)?.authorization });
    return new Response(JSON.stringify({ audioContent: Buffer.from(audio).toString("base64") }));
  }) as unknown as typeof fetch;
  return { f, calls };
}
const req = (o: Partial<TtsRequest> = {}): TtsRequest => ({ text: "Hej Airina", voiceId: "da-DK-Chirp3-HD-Aoede", spec: { provider: "google", model: "chirp3-hd", transport: "http" }, ...o });

describe("google TTS adapter (F106)", () => {
  test("posts to the EU host only, Bearer token, voice + language from the voice id", async () => {
    const { f, calls } = transport(new Uint8Array([1, 2, 3]));
    await googleTtsAdapter({ credentials: CREDS, fetch: f }).tts!(req());
    expect(calls[0]!.url).toBe("https://eu-texttospeech.googleapis.com/v1/text:synthesize");
    expect(calls[0]!.url).not.toContain("//texttospeech.");
    expect(DEFAULT_BASE_URLS.google).toStartWith("https://eu-");
    expect(calls[0]!.auth).toBe("Bearer tok");
    expect(calls[0]!.body.voice).toEqual({ languageCode: "da-DK", name: "da-DK-Chirp3-HD-Aoede" });
    expect(calls[0]!.body.audioConfig).toEqual({ audioEncoding: "MP3" });
  });

  test("raw-16khz-16bit-mono-pcm → LINEAR16 @16000 and the WAV header is STRIPPED (headerless s16le), mime says L16;rate=16000", async () => {
    const pcm = new Uint8Array([10, 0, 20, 0, 30, 0]);
    const { f, calls } = transport(wav(pcm));
    const r = await googleTtsAdapter({ credentials: CREDS, fetch: f }).tts!(req({ format: "raw-16khz-16bit-mono-pcm" }));
    expect(calls[0]!.body.audioConfig).toEqual({ audioEncoding: "LINEAR16", sampleRateHertz: 16000 });
    expect(Array.from(r.audio)).toEqual(Array.from(pcm));
    expect(r.mimeType).toBe("audio/L16;rate=16000");
  });

  test("usage: region eu from the host, cost per CHARACTER at the voice class's row", async () => {
    const { f } = transport(new Uint8Array([1]));
    const text = "x".repeat(1000);
    const r = await googleTtsAdapter({ credentials: CREDS, fetch: f }).tts!(req({ text }));
    expect(r.usage.region).toBe("eu");
    expect(r.usage.costUsd).toBeCloseTo(0.03, 10); // 1000 chars Chirp 3 HD = $0.03
    const n2 = await googleTtsAdapter({ credentials: CREDS, fetch: f }).tts!(req({ text, voiceId: "da-DK-Neural2-F" }));
    expect(n2.usage.costUsd).toBeCloseTo(0.016, 10);
  });

  test("credentials: config wins, then GOOGLE_TTS_CREDENTIALS, else the shared Vertex key", async () => {
    const other = JSON.stringify({ ...JSON.parse(CREDS), client_email: "tts-only@p.iam.gserviceaccount.com" });
    const seen: string[] = [];
    const f = (async (url: string, init?: RequestInit) => {
      if (String(url).includes("oauth2")) {
        const jwt = new URLSearchParams(String(init!.body)).get("assertion")!;
        seen.push(JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString()).iss);
        return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }));
      }
      return new Response(JSON.stringify({ audioContent: "AQ==" }));
    }) as unknown as typeof fetch;
    const saved = { tts: process.env.GOOGLE_TTS_CREDENTIALS, vx: process.env.GOOGLE_VERTEX_CREDENTIALS };
    try {
      process.env.GOOGLE_VERTEX_CREDENTIALS = CREDS;
      process.env.GOOGLE_TTS_CREDENTIALS = other;
      await googleTtsAdapter({ fetch: f }).tts!(req());
      await googleTtsAdapter({ fetch: f, credentials: CREDS }).tts!(req());
      delete process.env.GOOGLE_TTS_CREDENTIALS;
      await googleTtsAdapter({ fetch: f }).tts!(req());
    } finally {
      if (saved.tts === undefined) delete process.env.GOOGLE_TTS_CREDENTIALS; else process.env.GOOGLE_TTS_CREDENTIALS = saved.tts;
      if (saved.vx === undefined) delete process.env.GOOGLE_VERTEX_CREDENTIALS; else process.env.GOOGLE_VERTEX_CREDENTIALS = saved.vx;
    }
    expect(seen).toEqual(["tts-only@p.iam.gserviceaccount.com", "t@p.iam.gserviceaccount.com", "t@p.iam.gserviceaccount.com"]);
  });

  test("a call pointed at the GLOBAL host never claims eu", async () => {
    const { f } = transport(new Uint8Array([1]));
    const r = await googleTtsAdapter({ credentials: CREDS, fetch: f, baseUrl: "https://texttospeech.googleapis.com/v1" }).tts!(req());
    expect(r.usage.region).not.toBe("eu");
  });

  test("speakingRate is passed; pitch-like/unsupported things are refused, never ignored", async () => {
    const { f, calls } = transport(new Uint8Array([1]));
    await googleTtsAdapter({ credentials: CREDS, fetch: f }).tts!(req({ rate: 1.15 }));
    expect(calls[0]!.body.audioConfig.speakingRate).toBe(1.15);
    await expect(googleTtsAdapter({ credentials: CREDS, fetch: f }).tts!(req({ wordTimings: true }))).rejects.toThrow(/Azure only/);
    await expect(googleTtsAdapter({ credentials: CREDS, fetch: f }).tts!(req({ pronunciations: [{ word: "AI", ipa: "eɪ aɪ" }] as any }))).rejects.toThrow(/ipa/);
    await expect(googleTtsAdapter({ credentials: CREDS, fetch: f }).tts!(req({ format: "ogg" }))).rejects.toThrow(/not supported/);
  });

  test("an alias pronunciation is applied to the text", async () => {
    const { f, calls } = transport(new Uint8Array([1]));
    await googleTtsAdapter({ credentials: CREDS, fetch: f }).tts!(req({ text: "Vi bruger AI.", pronunciations: [{ word: "AI", alias: "ej aj" }] as any }));
    expect(calls[0]!.body.input.text).toBe("Vi bruger ej aj.");
  });

  test("over 5000 bytes is refused with the fix named", async () => {
    const { f } = transport(new Uint8Array([1]));
    await expect(googleTtsAdapter({ credentials: CREDS, fetch: f }).tts!(req({ text: "a".repeat(5001) }))).rejects.toThrow(/5000-byte/);
  });

  test("a provider error carries status and body", async () => {
    const f = (async (url: string) =>
      String(url).includes("oauth2") ? new Response(JSON.stringify({ access_token: "t", expires_in: 3600 })) : new Response('{"error":"nope"}', { status: 403 })) as unknown as typeof fetch;
    await expect(googleTtsAdapter({ credentials: CREDS, fetch: f }).tts!(req())).rejects.toThrow(/google tts 403.*nope/);
  });

  test("voice class and price rows line up; an unknown voice id cannot be booked at $0", () => {
    expect(voiceClassOf("da-DK-Chirp3-HD-Kore")).toBe("chirp3-hd");
    expect(voiceClassOf("da-DK-Wavenet-F")).toBe("wavenet");
    expect(() => voiceClassOf("da-DK-Mystery-X")).toThrow(/voice class/);
    for (const c of ["chirp3-hd", "neural2", "wavenet", "standard"]) expect(getMediaPrice("google", `tts-${c}`)?.usd).toBeGreaterThan(0);
  });

  test("encodingFor / stripWavHeader edge cases", () => {
    expect(encodingFor(undefined).enc).toEqual({ audioEncoding: "MP3" });
    expect(encodingFor("raw-24khz-16bit-mono-pcm").enc).toEqual({ audioEncoding: "LINEAR16", sampleRateHertz: 24000 });
    expect(() => stripWavHeader(new Uint8Array([1, 2, 3]))).toThrow(/not a WAV/);
  });

  test("the curated roster is in the shared voice registry as provider google, with a date", () => {
    const g = listVoices({ provider: "google" });
    expect(g.map((v) => v.id).sort()).toEqual(GOOGLE_DANISH_VOICE_LIST.map((v) => v.voiceId).sort());
    expect(g.every((v) => v.locale === "da-DK" && /^\d{4}-\d{2}-\d{2}$/.test(v.checkedAt))).toBe(true);
  });
});
