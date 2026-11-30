// F104.1 — ai.ttsStream: Azure audio as it arrives, raw PCM for a live wire.
import { expect, test } from "bun:test";
import { azureAdapter } from "./azure.js";
import { createAI } from "../client.js";
import type { TtsStreamEvent } from "../types.js";

const spec = { provider: "azure", model: "neural", transport: "http" as const };
const req = { text: "Hej, hvordan kan jeg hjælpe dig?", voiceId: "christel", spec };

/** A fake Azure that answers with the given chunks (optionally dying mid-body). */
function chunked(chunks: number[][], opts: { status?: number; dieAfter?: number } = {}) {
  const sent: { url: string; headers: Headers; body: string }[] = [];
  const f = (async (url: string | URL, init?: RequestInit) => {
    sent.push({ url: String(url), headers: new Headers(init!.headers), body: String(init!.body) });
    if (opts.status && opts.status !== 200) return new Response("denied", { status: opts.status });
    let i = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (opts.dieAfter !== undefined && i >= opts.dieAfter) return c.error(new Error("socket hang up"));
        if (i < chunks.length) c.enqueue(new Uint8Array(chunks[i++]!));
        else c.close();
      },
    });
    return new Response(body, { status: 200 });
  }) as unknown as typeof fetch;
  return { f, sent };
}
async function collect(it: AsyncIterable<TtsStreamEvent>): Promise<TtsStreamEvent[]> { const o: TtsStreamEvent[] = []; for await (const e of it) o.push(e); return o; }

test("chunks arrive in order, their concatenation is the whole body, done carries usage + format + bytes", async () => {
  const { f } = chunked([[1, 2], [3], [4, 5, 6]]);
  const ev = await collect(azureAdapter({ apiKey: "k", fetch: f }).ttsStream!(req));
  expect(ev.map((e) => e.type)).toEqual(["audio", "audio", "audio", "done"]); // NEGATIVE CONTROL: no error on the happy path
  const audio = ev.filter((e): e is Extract<TtsStreamEvent, { type: "audio" }> => e.type === "audio").flatMap((e) => [...e.chunk]);
  expect(audio).toEqual([1, 2, 3, 4, 5, 6]);
  const done = ev.at(-1) as Extract<TtsStreamEvent, { type: "done" }>;
  expect(done.bytes).toBe(6);
  expect(done.format).toBe("audio-24khz-48kbitrate-mono-mp3");
  expect(done.mimeType).toBe("audio/mpeg");
  expect(done.usage.costUsd).toBeCloseTo((req.text.length / 1000) * 0.015, 10); // priced like ai.tts, per character
  expect(done.usage.capability).toBe("tts");
});

test("the SSML sent is byte-identical to what ai.tts sends for the same input (one builder)", async () => {
  const s = chunked([[1]]);
  await collect(azureAdapter({ apiKey: "k", fetch: s.f }).ttsStream!({ ...req, rate: 0.9, pronunciations: [{ word: "hjælpe", alias: "hjelpe" }] }));
  const t = chunked([[1]]);
  await azureAdapter({ apiKey: "k", fetch: t.f }).tts!({ ...req, rate: 0.9, pronunciations: [{ word: "hjælpe", alias: "hjelpe" }] } as never);
  expect(s.sent[0]!.body).toBe(t.sent[0]!.body);
  expect(s.sent[0]!.body).toContain("<sub alias='hjelpe'>hjælpe</sub>");
});

test("raw 16 kHz PCM is sent as the output format and labelled audio/L16, not audio/mpeg; an unlisted format is refused BEFORE any bytes leave", async () => {
  const a = chunked([[0, 0, 1, 1]]);
  const ev = await collect(azureAdapter({ apiKey: "k", fetch: a.f }).ttsStream!({ ...req, format: "raw-16khz-16bit-mono-pcm" }));
  expect(a.sent[0]!.headers.get("x-microsoft-outputformat")).toBe("raw-16khz-16bit-mono-pcm");
  expect((ev.at(-1) as Extract<TtsStreamEvent, { type: "done" }>).mimeType).toBe("audio/L16;rate=16000");
  const b = chunked([[1]]);
  const bad = await collect(azureAdapter({ apiKey: "k", fetch: b.f }).ttsStream!({ ...req, format: "ogg-weird" }));
  expect(bad).toHaveLength(1);
  expect(bad[0]).toMatchObject({ type: "error" });
  expect((bad[0] as any).message).toContain("raw-16khz-16bit-mono-pcm"); // names the allowed list
  expect(b.sent).toHaveLength(0);
});

test("every failure ends the stream with an error event: HTTP error, body dying midway, throwing fetch, empty body, abort", async () => {
  const http = await collect(azureAdapter({ apiKey: "k", fetch: chunked([[1]], { status: 401 }).f }).ttsStream!(req));
  expect(http).toEqual([{ type: "error", message: expect.stringContaining("azure ttsStream 401") }]);

  const mid = await collect(azureAdapter({ apiKey: "k", fetch: chunked([[1], [2], [3]], { dieAfter: 1 }).f }).ttsStream!(req));
  expect(mid.map((e) => e.type)).toEqual(["audio", "error"]); // what arrived is kept, the break is reported
  expect((mid[1] as any).message).toContain("socket hang up");

  const boom = (async () => { throw new Error("ECONNRESET"); }) as unknown as typeof fetch;
  expect((await collect(azureAdapter({ apiKey: "k", fetch: boom }).ttsStream!(req))).at(-1)).toMatchObject({ type: "error" });

  const empty = await collect(azureAdapter({ apiKey: "k", fetch: chunked([]).f }).ttsStream!(req));
  expect(empty).toEqual([{ type: "error", message: expect.stringContaining("no audio") }]);

  const ac = new AbortController();
  const hang = ((_u: string, init?: RequestInit) => new Promise((_r, rej) => init!.signal!.addEventListener("abort", () => rej(new Error("The operation was aborted"))))) as unknown as typeof fetch;
  const p = collect(azureAdapter({ apiKey: "k", fetch: hang }).ttsStream!({ ...req, signal: ac.signal }));
  ac.abort();
  expect((await p).at(-1)).toMatchObject({ type: "error", message: expect.stringContaining("aborted by the caller") });
});

test("ai.ttsStream defaults to Azure (not the ElevenLabs default of ai.tts), books the cost once at done, region eu", async () => {
  const { f } = chunked([[1, 2], [3]]);
  const seen: any[] = [];
  const ai = createAI({
    providers: { azure: azureAdapter({ apiKey: "k", region: "westeurope", fetch: f }) },
    costSink: { record: async (u: any) => { seen.push(u); } },
  } as never);
  const ev = await collect(ai.ttsStream({ text: "Hej", voice: "christel", format: "raw-16khz-16bit-mono-pcm", purpose: "test" }));
  expect(ev.map((e) => e.type)).toEqual(["audio", "audio", "done"]);
  expect(seen).toHaveLength(1);
  expect(seen[0].provider).toBe("azure");
  expect(seen[0].region).toBe("eu");
  expect(seen[0].purpose).toBe("test");
});

test("a route without streaming (ElevenLabs/Mistral) is refused with the way out — never a silent whole buffer", async () => {
  const ai = createAI({ costSink: null, providers: { elevenlabs: { name: "elevenlabs", tts: async () => { throw new Error("must not run"); } } as never } });
  await expect((async () => { for await (const _ of ai.ttsStream({ text: "Hej", voice: "christel", override: { provider: "elevenlabs", model: "eleven_multilingual_v2" } })) { /* drain */ } })())
    .rejects.toThrow(/does not support ttsStream — streaming speech is Azure only/);
});
