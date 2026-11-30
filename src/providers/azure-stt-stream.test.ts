// F105.1 — streaming speech-to-text over Azure's Speech WebSocket. The wire format here is the one
// MEASURED live on 2026-11-30 (see the comment in azure.ts), played back by a fake server.
import { expect, test } from "bun:test";
import { azureAdapter } from "./azure.js";
import { createAI } from "../client.js";
import type { WebSocketLike } from "./mistral.js";
import type { TranscribeStreamEvent } from "../types.js";

const spec = { provider: "azure", model: "continuous-recognition", transport: "http" as const };

class FakeAzureWS implements WebSocketLike {
  static last: FakeAzureWS;
  static script: (ws: FakeAzureWS, frame: { path: string; first: boolean; body: Uint8Array }) => void = () => {};
  url: string;
  init: any;
  frames: { path: string; headers: string; body: Uint8Array }[] = [];
  closed = false;
  binaryType?: string;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
  constructor(url: string, init?: unknown) {
    this.url = url;
    this.init = init;
    FakeAzureWS.last = this;
    queueMicrotask(() => { this.onopen?.({}); this.say({ context: { serviceTag: "x" } }, "turn.start"); });
  }
  /** A server frame as Azure sends it: headers WITHOUT a space after the colon, then a JSON body (measured 2026-11-30). */
  say(m: unknown, path?: string): void {
    const p = path ?? (m && typeof m === "object" && "RecognitionStatus" in (m as object) ? "speech.phrase" : m && typeof m === "object" && "Text" in (m as object) ? "speech.hypothesis" : "speech.startDetected");
    this.onmessage?.({ data: `X-RequestId:ABC\r\nPath:${p}\r\nContent-Type:application/json; charset=utf-8\r\n\r\n${JSON.stringify(m)}` });
  }
  send(d: string | Uint8Array): void {
    const b = typeof d === "string" ? new TextEncoder().encode(d) : d;
    const hl = new DataView(b.buffer, b.byteOffset).getUint16(0, false);
    const headers = new TextDecoder().decode(b.subarray(2, 2 + hl));
    const frame = { path: /Path: (\S+)/.exec(headers)![1]!, headers, body: b.subarray(2 + hl) };
    this.frames.push(frame);
    queueMicrotask(() => FakeAzureWS.script(this, { path: frame.path, first: headers.includes("Content-Type"), body: frame.body }));
  }
  close(): void { this.closed = true; }
}
async function* pcm(...parts: number[]): AsyncIterable<Uint8Array> { for (const n of parts) { await Promise.resolve(); yield new Uint8Array(n).fill(1); } }
async function collect(it: AsyncIterable<TranscribeStreamEvent>): Promise<TranscribeStreamEvent[]> { const o: TranscribeStreamEvent[] = []; for await (const e of it) o.push(e); return o; }
const adapter = () => azureAdapter({ apiKey: "KEY-SECRET", region: "westeurope", webSocket: FakeAzureWS as never });

test("frames: binary, header length first, WAV header on the first frame only, empty frame ends the audio; the key travels only in the upgrade header", async () => {
  FakeAzureWS.script = (ws, f) => {
    if (f.path === "audio" && f.body.length === 0) ws.say({ RecognitionStatus: "EndOfDictation", Offset: 1, Duration: 0 });
  };
  const ev = await collect(adapter().transcribeStream!({ audio: pcm(3200, 3200), language: "da", spec }));
  const ws = FakeAzureWS.last;
  expect(ws.url).toBe("wss://westeurope.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=da-DK&format=simple");
  expect(ws.init.headers["Ocp-Apim-Subscription-Key"]).toBe("KEY-SECRET");
  expect(JSON.stringify(ws.frames.map((f) => f.headers))).not.toContain("KEY-SECRET");
  expect(ws.frames).toHaveLength(3); // two PCM frames + the empty end frame
  expect(ws.frames[0]!.headers).toContain("Content-Type: audio/x-wav");
  expect(ws.frames[1]!.headers).not.toContain("Content-Type");
  expect(new TextDecoder().decode(ws.frames[0]!.body.subarray(0, 4))).toBe("RIFF");
  expect(ws.frames[0]!.body.length).toBe(44 + 3200); // WAV header + first PCM
  expect(ws.frames[1]!.body.length).toBe(3200);
  expect(ws.frames[2]!.body.length).toBe(0);
  expect(ev.map((e) => e.type)).toEqual(["done"]); // NEGATIVE CONTROL: no error on the happy path
  expect(ws.closed).toBe(true);
});

test("hypotheses are partial (replace), finals are delta (append, space-joined), EndOfDictation gives done with the whole text + usage", async () => {
  FakeAzureWS.script = (ws, f) => {
    if (f.path === "audio" && f.body.length === 0) {
      ws.say({ Offset: 700000 });
      ws.say({ Text: "hej det", Offset: 700000, Duration: 7200000 });
      ws.say({ Text: "hej det her er", Offset: 700000, Duration: 9200000 });
      ws.say({ RecognitionStatus: "Success", DisplayText: "Hej, det her er en test.", Offset: 700000, Duration: 20000000 });
      ws.say({ Text: "og nu", Offset: 30000000, Duration: 4000000 });
      ws.say({ RecognitionStatus: "Success", DisplayText: "Og nu en til.", Offset: 30000000, Duration: 9000000 });
      ws.say({ RecognitionStatus: "EndOfDictation", Offset: 40000000, Duration: 0 });
    }
  };
  const ev = await collect(adapter().transcribeStream!({ audio: pcm(32000), spec }));
  expect(ev.map((e) => (e.type === "partial" || e.type === "delta" ? `${e.type}:${e.text}` : e.type))).toEqual([
    "partial:hej det", "partial:hej det her er", "delta:Hej, det her er en test.", "partial:og nu", "delta: Og nu en til.", "done",
  ]);
  const done = ev.at(-1) as Extract<TranscribeStreamEvent, { type: "done" }>;
  expect(done.text).toBe("Hej, det her er en test. Og nu en til."); // the deltas concatenated
  expect(done.language).toBe("da-DK");
  expect(done.usage.region).toBe("eu");
  expect(done.usage.costBasis).toBe("computed");
  expect(done.usage.costUsd).toBeCloseTo(1 / 3600, 10); // 1 s of audio at $1/hour = $0.000278
});

test("silence only (InitialSilenceTimeout) is not an error and not text: done with an empty text", async () => {
  FakeAzureWS.script = (ws, f) => {
    if (f.path === "audio" && f.body.length === 0) {
      ws.say({ RecognitionStatus: "InitialSilenceTimeout", DisplayText: "", Offset: 0, Duration: 50000000 });
      ws.say({ RecognitionStatus: "EndOfDictation", Offset: 50000000, Duration: 0 });
    }
  };
  const ev = await collect(adapter().transcribeStream!({ audio: pcm(32000), spec }));
  expect(ev).toHaveLength(1);
  expect(ev[0]).toMatchObject({ type: "done", text: "" });
});

test("every failure ends the stream with an error event: refused upgrade, server error status, close before the end, silence timeout, audio source that throws, abort", async () => {
  // refused upgrade (bad key / locale): onclose before anything
  FakeAzureWS.script = () => {};
  class Refused extends FakeAzureWS { constructor(u: string, i?: unknown) { super(u, i); queueMicrotask(() => this.onclose?.({ code: 1002, reason: "Expected 101 status code" })); } }
  const refused = await collect(azureAdapter({ apiKey: "k", region: "westeurope", webSocket: Refused as never }).transcribeStream!({ audio: pcm(10), spec }));
  expect(refused.at(-1)).toMatchObject({ type: "error" });
  expect((refused.at(-1) as any).message).toContain("1002");

  FakeAzureWS.script = (ws, f) => { if (f.path === "audio" && f.body.length === 0) ws.say({ RecognitionStatus: "Error" }); };
  const bad = await collect(adapter().transcribeStream!({ audio: pcm(10), spec }));
  expect(bad.at(-1)).toMatchObject({ type: "error", code: "Error" });

  FakeAzureWS.script = (ws) => { ws.onclose?.({ code: 1006, reason: "gone" }); };
  const closed = await collect(adapter().transcribeStream!({ audio: pcm(10), spec }));
  expect((closed.at(-1) as any).message).toContain("1006");

  FakeAzureWS.script = () => {};
  const quiet = await collect(adapter().transcribeStream!({ audio: pcm(10), timeoutMs: 40, spec }));
  expect((quiet.at(-1) as any).message).toContain("40 ms");

  async function* boom(): AsyncIterable<Uint8Array> { yield new Uint8Array(4); throw new Error("mic lost"); }
  const mic = await collect(adapter().transcribeStream!({ audio: boom(), spec }));
  expect((mic.at(-1) as any).message).toContain("mic lost");

  const ac = new AbortController();
  const p = collect(adapter().transcribeStream!({ audio: pcm(10), signal: ac.signal, timeoutMs: 5000, spec }));
  ac.abort();
  expect((await p).at(-1)).toMatchObject({ type: "error", message: expect.stringContaining("aborted by the caller") });
});

test("phrases, delayMs and other sample rates are REFUSED (never silently ignored); a bare locale-less language needs a known code", async () => {
  FakeAzureWS.script = () => {};
  const a = adapter();
  expect((await collect(a.transcribeStream!({ audio: pcm(1), phrases: ["x"], spec }))).at(-1)).toMatchObject({ type: "error", message: expect.stringContaining("phrases are not supported") });
  expect((await collect(a.transcribeStream!({ audio: pcm(1), delayMs: 480, spec }))).at(-1)).toMatchObject({ type: "error", message: expect.stringContaining("delayMs") });
  expect((await collect(a.transcribeStream!({ audio: pcm(1), sampleRate: 24000, spec }))).at(-1)).toMatchObject({ type: "error", message: expect.stringContaining("16000") });
  expect((await collect(a.transcribeStream!({ audio: pcm(1), language: "zz", spec }))).at(-1)).toMatchObject({ type: "error", message: expect.stringContaining("BCP-47") });
});

test("ai.transcribeStream routes to Azure with override:{provider:'azure'}, books the cost once through the sink; the DEFAULT route stays Voxtral", async () => {
  FakeAzureWS.script = (ws, f) => {
    if (f.path === "audio" && f.body.length === 0) { ws.say({ RecognitionStatus: "Success", DisplayText: "Hej.", Offset: 0, Duration: 1 }); ws.say({ RecognitionStatus: "EndOfDictation", Offset: 1, Duration: 0 }); }
  };
  const seen: any[] = [];
  const ai = createAI({ providers: { azure: adapter() }, costSink: { record: async (u: any) => { seen.push(u); } } } as never);
  const ev = await collect(ai.transcribeStream({ audio: pcm(32000), language: "da", override: { provider: "azure" }, purpose: "test" }));
  expect(ev.map((e) => e.type)).toEqual(["delta", "done"]);
  expect(seen).toHaveLength(1);
  expect(seen[0].provider).toBe("azure");
  expect(seen[0].model).toBe("continuous-recognition");
  expect(seen[0].region).toBe("eu");
  expect(seen[0].capability).toBe("transcribe");
  // no override → Mistral/Voxtral is the route (it is absent here, so the call must say so, not fall to Azure)
  await expect(collect(createAI({ providers: { azure: adapter() }, costSink: null } as never).transcribeStream({ audio: pcm(1) })))
    .rejects.toThrow(/no provider adapter registered for "mistral"/);
});

test("turn.end without a preceding EndOfDictation still finishes with the text so far; a body that is not JSON is an error event", async () => {
  FakeAzureWS.script = (ws, f) => {
    if (f.path === "audio" && f.body.length === 0) { ws.say({ RecognitionStatus: "Success", DisplayText: "Hej.", Offset: 0, Duration: 1 }); ws.say({}, "turn.end"); }
  };
  const ev = await collect(adapter().transcribeStream!({ audio: pcm(32000), spec }));
  expect(ev.map((e) => e.type)).toEqual(["delta", "done"]);
  expect((ev.at(-1) as any).text).toBe("Hej.");
  FakeAzureWS.script = (ws) => { ws.onmessage?.({ data: "X-RequestId:A\r\nPath:speech.phrase\r\n\r\n{not json" }); };
  const bad = await collect(adapter().transcribeStream!({ audio: pcm(10), spec }));
  expect(bad.at(-1)).toMatchObject({ type: "error", message: expect.stringContaining("not JSON") });
});
