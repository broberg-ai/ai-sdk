import { expect, test } from "bun:test";
import { mistralAdapter, type WebSocketLike } from "./mistral.js";
import type { TranscribeStreamEvent } from "../types.js";

const spec = { provider: "mistral", model: "voxtral-mini-transcribe-realtime-3-0", transport: "http" as const };

/** A scripted stand-in for the server end of the socket. */
class FakeWS implements WebSocketLike {
  static last: FakeWS;
  static script: (ws: FakeWS, sent: any) => void = () => {};
  url: string;
  init: unknown;
  sent: any[] = [];
  closed = false;
  onopen = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
  constructor(url: string, init?: unknown) {
    this.url = url;
    this.init = init;
    FakeWS.last = this;
    queueMicrotask(() => this.say({ type: "session.created", session: {} }));
  }
  say(m: unknown): void { this.onmessage?.({ data: JSON.stringify(m) }); }
  send(d: string): void { const m = JSON.parse(d); this.sent.push(m); queueMicrotask(() => FakeWS.script(this, m)); }
  close(): void { this.closed = true; }
}

async function* chunks(...parts: number[][]): AsyncIterable<Uint8Array> { for (const p of parts) { await Promise.resolve(); yield new Uint8Array(p); } }
async function collect(it: AsyncIterable<TranscribeStreamEvent>): Promise<TranscribeStreamEvent[]> { const out: TranscribeStreamEvent[] = []; for await (const e of it) out.push(e); return out; }
const adapter = () => mistralAdapter({ apiKey: "k", webSocket: FakeWS as never });

test("sends session.update first, PCM as base64, then end; deltas arrive in order; done carries text + usage", async () => {
  FakeWS.script = (ws, m) => {
    if (m.type === "input_audio.end") {
      ws.say({ type: "transcription.text.delta", text: "Hello" });
      ws.say({ type: "transcription.text.delta", text: " world" });
      ws.say({ type: "transcription.done", text: "Hello world", language: "en", usage: { prompt_audio_seconds: 6, prompt_tokens: 48, completion_tokens: 4 } });
    }
  };
  const events = await collect(adapter().transcribeStream!({ audio: chunks([1, 2], [3, 4]), language: "en", spec }));
  const ws = FakeWS.last;
  expect(ws.url).toBe("wss://api.mistral.ai/v1/audio/transcriptions/realtime?model=voxtral-mini-transcribe-realtime-3-0");
  expect((ws.init as any).headers.Authorization).toBe("Bearer k");
  expect(ws.sent.map((m) => m.type)).toEqual(["session.update", "input_audio.append", "input_audio.append", "input_audio.end"]);
  expect(ws.sent[0].session).toEqual({ audio_format: { encoding: "pcm_s16le", sample_rate: 16000 }, language: "en" });
  expect(Buffer.from(ws.sent[1].audio, "base64")).toEqual(Buffer.from([1, 2]));
  expect(events.map((e) => e.type)).toEqual(["delta", "delta", "done"]);
  const done = events[2] as Extract<TranscribeStreamEvent, { type: "done" }>;
  expect(done.text).toBe("Hello world");
  expect(done.language).toBe("en");
  expect(done.usage.costUsd).toBeCloseTo((6 / 60) * 0.008, 10);
  expect(done.usage.costBasis).toBe("computed");
  expect(done.usage.region).toBe("eu");
  expect(ws.closed).toBe(true);
});

test("no reported seconds → cost from the bytes actually sent, marked estimated", async () => {
  FakeWS.script = (ws, m) => { if (m.type === "input_audio.end") ws.say({ type: "transcription.done", text: "x", usage: {} }); };
  const one = new Array(32000).fill(0); // 1 s at 16 kHz s16le
  const events = await collect(adapter().transcribeStream!({ audio: chunks(one), spec }));
  const done = events[0] as Extract<TranscribeStreamEvent, { type: "done" }>;
  expect(done.usage.costUsd).toBeCloseTo((1 / 60) * 0.008, 10);
  expect(done.usage.costBasis).toBe("estimated");
});

test("a server error event ends the stream with an error event", async () => {
  FakeWS.script = (ws, m) => { if (m.type === "session.update") ws.say({ type: "error", error: { message: "Invalid language alpha2 code", code: 400 } }); };
  const events = await collect(adapter().transcribeStream!({ audio: chunks([1]), language: "xx", spec }));
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ type: "error", code: "400" });
  expect((events[0] as any).message).toContain("Invalid language alpha2 code");
});

test("a connection that closes before done is an error event, not a hang", async () => {
  FakeWS.script = (ws) => { ws.onclose?.({ code: 1006, reason: "gone" }); };
  const events = await collect(adapter().transcribeStream!({ audio: chunks([1]), spec }));
  expect(events.at(-1)).toMatchObject({ type: "error" });
  expect((events.at(-1) as any).message).toContain("1006");
});

test("a socket error is an error event", async () => {
  FakeWS.script = (ws) => { ws.onerror?.({ message: "ECONNRESET" }); };
  const events = await collect(adapter().transcribeStream!({ audio: chunks([1]), spec }));
  expect((events.at(-1) as any).message).toContain("ECONNRESET");
});

test("a server that goes silent after the audio ended times out as an error event", async () => {
  FakeWS.script = () => {};
  const events = await collect(adapter().transcribeStream!({ audio: chunks([1]), timeoutMs: 40, spec }));
  expect(events.at(-1)).toMatchObject({ type: "error" });
  expect((events.at(-1) as any).message).toContain("40 ms");
});

test("an audio source that throws ends the stream with an error event", async () => {
  FakeWS.script = () => {};
  async function* boom(): AsyncIterable<Uint8Array> { yield new Uint8Array([1]); throw new Error("mic lost"); }
  const events = await collect(adapter().transcribeStream!({ audio: boom(), spec }));
  expect((events.at(-1) as any).message).toContain("mic lost");
});

test("ai.transcribeStream routes to mistral, books the cost through the sink, and is EU", async () => {
  const { createAI } = await import("../client.js");
  FakeWS.script = (ws, m) => { if (m.type === "input_audio.end") ws.say({ type: "transcription.done", text: "ok", usage: { prompt_audio_seconds: 30 } }); };
  const seen: any[] = [];
  const ai = createAI({ providers: { mistral: adapter() }, costSink: { record: async (u: any) => { seen.push(u); } } } as never);
  const events = await collect(ai.transcribeStream({ audio: chunks([1]), purpose: "test" }));
  expect(events.at(-1)).toMatchObject({ type: "done", text: "ok" });
  expect(seen).toHaveLength(1);
  expect(seen[0].costUsd).toBeCloseTo(0.5 * 0.008, 10);
  expect(seen[0].region).toBe("eu");
  expect(seen[0].capability).toBe("transcribe");
});
