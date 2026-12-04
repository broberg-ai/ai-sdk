import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { createAI } from "../client.js";
import { vertexAdapter } from "./vertex.js";
import { liveRegionFor, makeResampler, LIVE_MODEL_REGIONS } from "./vertex-live.js";
import { liveTurnCost } from "../cost/live-pricing.js";
import type { LiveEvent } from "../types.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const CREDS = JSON.stringify({ client_email: "t@p.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), project_id: "proj" });
const tokenFetch = (async () => new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }))) as unknown as typeof fetch;

/** A fake socket the test drives: it records what the client sent and lets the test play the server. */
class FakeWS {
  static last: FakeWS;
  sent: any[] = [];
  onopen: ((e: unknown) => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onclose: ((e: { code?: number; reason?: string }) => void) | null = null;
  constructor(public url: string, public init: any) { FakeWS.last = this; queueMicrotask(() => this.onopen?.({})); }
  send(d: string) { this.sent.push(JSON.parse(d)); }
  close() { queueMicrotask(() => this.onclose?.({ code: 1000 })); }
  server(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }); }
}

function ai() {
  return createAI({ agentName: "test", costSink: null, providers: { vertex: vertexAdapter({ credentials: CREDS, fetch: tokenFetch, webSocket: FakeWS as any }) } });
}
const tick = () => new Promise((r) => setTimeout(r, 5));
async function collect(it: AsyncIterable<LiveEvent>, n = 50) { const out: LiveEvent[] = []; for await (const e of it) { out.push(e); if (out.length >= n) break; } return out; }

describe("ai.live on Vertex (F107.1)", () => {
  test("EU by default: europe-west4 host, Bearer token, setup with da-DK, transcripts both ways, tools declared", async () => {
    const s = await ai().live({ system: "Du er Airina.", voice: "Kore", hints: ["Airina", "cardmem"], tools: [{ name: "get_weather", parameters: { type: "OBJECT" } }] });
    await tick();
    const ws = FakeWS.last;
    expect(ws.url).toBe("wss://europe-west4-aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent");
    expect(ws.init.headers.authorization).toBe("Bearer tok");
    const setup = ws.sent[0].setup;
    expect(setup.model).toBe("projects/proj/locations/europe-west4/publishers/google/models/gemini-live-2.5-flash-native-audio");
    expect(setup.generationConfig.speechConfig.languageCode).toBe("da-DK");
    expect(setup.systemInstruction.parts[0].text).toContain("Airina, cardmem");
    expect(setup.tools[0].functionDeclarations[0].name).toBe("get_weather");
    expect(setup.realtimeInputConfig).toBeUndefined(); // auto turn detection by default
    // F107.4 — the language is pinned on the INPUT transcription too, not only on the output voice.
    expect(setup.inputAudioTranscription).toEqual({ languageCodes: ["da-DK"] });
    s.sendAudio(new Uint8Array([1, 0])); // queued until setupComplete
    expect(ws.sent.length).toBe(1);
    ws.server({ setupComplete: {} });
    expect(ws.sent[1].realtimeInput.audio.mimeType).toBe("audio/pcm;rate=16000");
    ws.server({ serverContent: { inputTranscription: { text: "Hej" } } });
    ws.server({ serverContent: { modelTurn: { parts: [{ inlineData: { data: Buffer.from([0, 0, 1, 0]).toString("base64") } }] }, outputTranscription: { text: "Hej igen" } } });
    ws.server({ toolCall: { functionCalls: [{ id: "c1", name: "get_weather", args: { city: "Aarhus" } }] } });
    s.sendToolResult("c1", { temp: 4 }, "get_weather");
    expect(ws.sent[2].toolResponse.functionResponses[0]).toEqual({ id: "c1", name: "get_weather", response: { result: { temp: 4 } } });
    ws.server({ serverContent: { interrupted: true } });
    ws.server({ serverContent: { turnComplete: true }, usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, promptTokensDetails: [{ modality: "AUDIO", tokenCount: 100 }], candidatesTokensDetails: [{ modality: "AUDIO", tokenCount: 50 }] } });
    s.close();
    const evs = await collect(s.events);
    expect(evs.map((e) => e.type)).toEqual(["inputTranscript", "outputTranscript", "audio", "toolCall", "interrupted", "turnComplete", "done"]);
    const done = evs.at(-1) as Extract<LiveEvent, { type: "done" }>;
    expect(done.usage.region).toBe("eu");
    expect(done.usage.costUsd).toBeCloseTo((100 / 1e6) * 3 + (50 / 1e6) * 12, 12);
    expect((evs[2] as any).sampleRate).toBe(24000);
  });

  test("region:'us' is an explicit opt-in to the US model, reported as us — never chosen for you", async () => {
    const s = await ai().live({ region: "us" });
    await tick();
    expect(FakeWS.last.url).toContain("wss://us-central1-aiplatform");
    expect(FakeWS.last.sent[0].setup.model).toContain("/locations/us-central1/publishers/google/models/gemini-3.8-live");
    s.close();
    const evs = await collect(s.events);
    expect((evs.at(-1) as any).usage.region).toBe("us");
    expect(() => liveRegionFor("gemini-3.8-live", undefined)).toThrow(/only outside the EU/);
  });

  test("a region the model is not published in is refused; no fallback region exists", () => {
    expect(() => liveRegionFor("gemini-live-2.5-flash-native-audio", "europe-west3")).toThrow(/not published in "europe-west3"/);
    expect(() => liveRegionFor("gemini-live-2.5-flash-native-audio", "us-central1")).toThrow(/not published/);
    expect(LIVE_MODEL_REGIONS["gemini-live-2.5-flash-native-audio"]!.every((r) => r.startsWith("europe-"))).toBe(true);
  });

  test("manual turns send activityStart/End and disable automatic detection", async () => {
    const s = await ai().live({ turnDetection: "manual" });
    await tick();
    const ws = FakeWS.last;
    expect(ws.sent[0].setup.realtimeInputConfig).toEqual({ automaticActivityDetection: { disabled: true } });
    ws.server({ setupComplete: {} });
    s.startTurn(); s.endTurn();
    expect(ws.sent.slice(1)).toEqual([{ realtimeInput: { activityStart: {} } }, { realtimeInput: { activityEnd: {} } }]);
    s.close();
    await collect(s.events);
  });

  test("server error, a server-side close and an idle timeout all END the iterator with an error — no hang", async () => {
    for (const play of [
      (ws: FakeWS) => ws.server({ error: { code: 400, message: "bad setup" } }),
      (ws: FakeWS) => ws.onclose?.({ code: 1011, reason: "internal" }),
    ]) {
      const s = await ai().live({});
      await tick();
      play(FakeWS.last);
      const evs = await collect(s.events);
      expect(evs.at(-1)!.type).toBe("error");
    }
    const s = await ai().live({ idleTimeoutMs: 20 });
    const evs = await collect(s.events);
    expect((evs.at(-1) as any).message).toMatch(/no message from the server/);
  });

  test("16 kHz output: the 24 kHz reply is resampled (2 output samples per 3 input), across chunk boundaries", () => {
    const r = makeResampler(24000, 16000);
    const mk = (vals: number[]) => { const b = new Uint8Array(vals.length * 2); const dv = new DataView(b.buffer); vals.forEach((v, i) => dv.setInt16(i * 2, v, true)); return b; };
    const total = r(mk(Array.from({ length: 300 }, (_, i) => i))).length + r(mk(Array.from({ length: 300 }, (_, i) => 300 + i))).length;
    expect(Math.abs(total / 2 - 400)).toBeLessThanOrEqual(1);
  });

  test("cost: unknown model → undefined (never a silent 0); per-modality rates from the pricing table", () => {
    expect(liveTurnCost("nope", [], [])).toBeUndefined();
    expect(liveTurnCost("gemini-3.8-live", [{ modality: "TEXT", tokenCount: 1e6 }], [{ modality: "TEXT", tokenCount: 1e6 }])).toBeCloseTo(0.75 + 4.5, 10);
  });
  test("F107.3: nonBlocking → behavior NON_BLOCKING on the declaration; scheduling → WHEN_IDLE/INTERRUPT/SILENT on the response; sendText → a complete user turn", async () => {
    const s = await ai().live({ tools: [{ name: "ask_central", nonBlocking: true }, { name: "plain" }] });
    await tick();
    const ws = FakeWS.last;
    const decls = ws.sent[0].setup.tools[0].functionDeclarations;
    expect(decls[0]).toEqual({ name: "ask_central", behavior: "NON_BLOCKING" });
    expect(decls[1]).toEqual({ name: "plain" });
    ws.server({ setupComplete: {} });
    s.sendToolResult("a", { ok: 1 }, "ask_central", { scheduling: "when_idle" });
    s.sendToolResult("b", { ok: 2 }, "ask_central", { scheduling: "interrupt" });
    s.sendToolResult("c", { ok: 3 }, "ask_central", { scheduling: "silent" });
    s.sendToolResult("d", { ok: 4 });
    expect(ws.sent.slice(1, 5).map((m: any) => m.toolResponse.functionResponses[0].scheduling)).toEqual(["WHEN_IDLE", "INTERRUPT", "SILENT", undefined]);
    s.sendText("Sen besked");
    expect(ws.sent[5]).toEqual({ clientContent: { turns: [{ role: "user", parts: [{ text: "Sen besked" }] }], turnComplete: true } });
    s.close();
    await collect(s.events);
  });
});

