// F107.1 — Gemini Live on Vertex AI: one bidirectional speech-to-speech session (`ai.live`).
//
// Measured 2026-12-03 with our own service account (see docs/features/F107-ai-live-speech-to-speech.md):
//  - The catalogue publishes gemini-live-2.5-flash-native-audio in europe-west1, europe-west4 and europe-north1;
//    gemini-3.8-live in us-central1 only. Both answered Danish questions live.
//  - Without speechConfig.languageCode "da-DK" the EU model heard Danish audio as English and did not answer.
//  - With Google's automatic turn detection a pause after «Hej Airina.» ended the user's turn early; with manual
//    activityStart/activityEnd the whole question arrived. A barge-in (activityStart while the model spoke) gave an
//    `interrupted` 53 ms later. A tool call came 0.3 s after the end of speech and the model spoke the tool's result.
//  - The reply is 24 kHz s16le PCM; we can resample it to 16 kHz on request.
// Wire format: wss://<region>-aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent,
// Bearer token; first message {setup}, then {realtimeInput}, {clientContent}, {toolResponse}.
import { freshUsage } from "../cost/usage.js";
import { classifyRegionName } from "../cost/region.js";
import { liveTurnCost, type ModalityCount } from "../cost/live-pricing.js";
import type { WebSocketCtor, WebSocketLike } from "./mistral.js";
import type { LiveEvent, LiveRequest, LiveSession, LiveTool } from "../types.js";

/** Where Vertex's model catalogue publishes each live model (measured 2026-12-03). The first EU entry is the default. */
export const LIVE_MODEL_REGIONS: Record<string, string[]> = {
  "gemini-live-2.5-flash-native-audio": ["europe-west4", "europe-west1", "europe-north1"],
  "gemini-3.8-live": ["us-central1"],
};

const OUTPUT_RATE = 24000;
const SCHEDULING = { interrupt: "INTERRUPT", when_idle: "WHEN_IDLE", silent: "SILENT" } as const;

/** Pick the region: the caller's, if the model is published there; else the model's first EU region. A non-EU region is
 *  only ever used when the caller NAMES it — never chosen for them. */
export function liveRegionFor(model: string, requested: string | undefined): string {
  const regions = LIVE_MODEL_REGIONS[model];
  if (!regions) {
    throw new Error(`ai.live: model "${model}" is not a known live model — use one of ${Object.keys(LIVE_MODEL_REGIONS).join(", ")}`);
  }
  if (requested !== undefined) {
    if (!regions.includes(requested)) {
      throw new Error(`ai.live: ${model} is not published in "${requested}" — it is in ${regions.join(", ")}`);
    }
    return requested;
  }
  const eu = regions.find((r) => classifyRegionName(r) === "eu");
  if (!eu) {
    throw new Error(
      `ai.live: ${model} is published only outside the EU (${regions.join(", ")}). Name the region explicitly ` +
        `(region:"${regions[0]}") to say you mean it — personal data must not take this route (D-dfbb93).`,
    );
  }
  return eu;
}

/** Stateful linear resampler for s16le mono (24 kHz → 16 kHz for Talk's phone path). Carries the fractional position,
 *  the last sample and an odd trailing byte across chunks, so chunk boundaries leave no clicks or drift. */
export function makeResampler(inRate: number, outRate: number): (chunk: Uint8Array) => Uint8Array {
  if (inRate === outRate) return (c) => c;
  const step = inRate / outRate;
  let pos = 0;
  let prev: number | undefined;
  let carry: number | undefined;
  return (chunk) => {
    let bytes = chunk;
    if (carry !== undefined) {
      const b = new Uint8Array(chunk.length + 1);
      b[0] = carry;
      b.set(chunk, 1);
      bytes = b;
      carry = undefined;
    }
    if (bytes.length % 2 === 1) {
      carry = bytes[bytes.length - 1];
      bytes = bytes.subarray(0, bytes.length - 1);
    }
    const n = bytes.length >> 1;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const off = prev === undefined ? 0 : 1;
    const s = new Int16Array(n + off);
    if (prev !== undefined) s[0] = prev;
    for (let i = 0; i < n; i++) s[i + off] = dv.getInt16(i * 2, true);
    const out: number[] = [];
    while (pos + 1 < s.length) {
      const i = Math.floor(pos);
      const f = pos - i;
      out.push(Math.round(s[i]! * (1 - f) + s[i + 1]! * f));
      pos += step;
    }
    if (s.length > 0) {
      prev = s[s.length - 1];
      pos -= s.length - 1;
    }
    const o = new Uint8Array(out.length * 2);
    const odv = new DataView(o.buffer);
    out.forEach((v, k) => odv.setInt16(k * 2, Math.max(-32768, Math.min(32767, v)), true));
    return o;
  };
}

function systemText(req: LiveRequest): string | undefined {
  const parts: string[] = [];
  if (req.system) parts.push(req.system);
  if (req.hints?.length) parts.push(`Words and names you will hear and must recognise and spell exactly like this: ${req.hints.join(", ")}.`);
  return parts.length ? parts.join("\n\n") : undefined;
}

function toolDecls(tools: LiveTool[] | undefined) {
  if (!tools?.length) return undefined;
  return [{ functionDeclarations: tools.map((t) => ({ name: t.name, ...(t.description ? { description: t.description } : {}), ...(t.parameters ? { parameters: t.parameters } : {}), ...(t.nonBlocking ? { behavior: "NON_BLOCKING" } : {}) })) }];
}

/** Open the session. `token` and `project` come from the vertex adapter (same service-account machinery). */
export async function openVertexLive(
  req: LiveRequest,
  deps: { token: () => Promise<string>; project: () => string; webSocket?: WebSocketCtor },
): Promise<LiveSession> {
  const model = req.spec.model;
  const region = liveRegionFor(model, req.region);
  const WS = deps.webSocket ?? (globalThis as { WebSocket?: WebSocketCtor }).WebSocket;
  if (!WS) throw new Error("ai.live: no WebSocket implementation available in this runtime");
  const host = `${region}-aiplatform.googleapis.com`;
  const url = `wss://${host}/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent`;
  const ws: WebSocketLike = new WS(url, { headers: { authorization: `Bearer ${await deps.token()}` } });

  // ── event queue ──
  const queue: LiveEvent[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  const push = (ev: LiveEvent) => {
    if (ended) return;
    queue.push(ev);
    if (ev.type === "error" || ev.type === "done") ended = true;
    wake?.();
  };

  // ── usage across turns ──
  let inTokens = 0;
  let outTokens = 0;
  let costUsd: number | undefined = 0;
  const usage = () => {
    const u = freshUsage({ provider: "vertex", model, region: classifyRegionName(region), transport: "http", capability: "live", inputTokens: inTokens, outputTokens: outTokens });
    if (costUsd !== undefined) u.costUsd = costUsd;
    return u;
  };

  const resample = makeResampler(OUTPUT_RATE, req.outputSampleRate);
  let ready = false;
  const pending: string[] = [];
  const send = (msg: unknown) => {
    const s = JSON.stringify(msg);
    if (ended) return;
    if (!ready) pending.push(s);
    else ws.send(s);
  };

  let idle: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => {
      push({ type: "error", message: `ai.live: no message from the server for ${req.idleTimeoutMs} ms` });
      try { ws.close(); } catch { /* the error event above is the report */ }
    }, req.idleTimeoutMs);
  };
  const disarm = () => { if (idle) clearTimeout(idle); };

  ws.onopen = () => {
    arm();
    const speechConfig: Record<string, unknown> = { languageCode: req.language };
    if (req.voice) speechConfig.voiceConfig = { prebuiltVoiceConfig: { voiceName: req.voice } };
    const sys = systemText(req);
    ws.send(JSON.stringify({
      setup: {
        model: `projects/${deps.project()}/locations/${region}/publishers/google/models/${model}`,
        generationConfig: { responseModalities: ["AUDIO"], speechConfig },
        ...(sys ? { systemInstruction: { parts: [{ text: sys }] } } : {}),
        ...(toolDecls(req.tools) ? { tools: toolDecls(req.tools) } : {}),
        ...(req.turnDetection === "manual" ? { realtimeInputConfig: { automaticActivityDetection: { disabled: true } } } : {}),
        // F107.4 — pin the user's language on the INPUT transcription too. Without it Vertex guessed per utterance and
        // the owner's short Danish turns came back as Korean/Hindi/English (Talk log 2026-12-03). Field name measured
        // 2026-12-04: `languageCodes` is accepted; `languageCode` is refused («Unknown name … input_audio_transcription»).
        inputAudioTranscription: { languageCodes: [req.language] },
        outputAudioTranscription: {},
      },
    }));
  };
  ws.onerror = (e) => {
    disarm();
    push({ type: "error", message: `ai.live: connection error${(e as { message?: string })?.message ? ` — ${(e as { message?: string }).message}` : ""}` });
  };
  ws.onclose = (e) => {
    disarm();
    if (closedByUs) push({ type: "done", usage: usage() });
    else push({ type: "error", message: `ai.live: the server closed the session (code ${e?.code ?? "?"}${e?.reason ? `: ${String(e.reason).slice(0, 200)}` : ""})` });
  };
  ws.onmessage = (m) => {
    arm();
    let j: Record<string, any>;
    try {
      const d = m.data;
      j = JSON.parse(typeof d === "string" ? d : Buffer.from(d as ArrayBuffer).toString("utf8"));
    } catch {
      push({ type: "error", message: "ai.live: the server sent a message that is not JSON" });
      try { ws.close(); } catch { /* reported above */ }
      return;
    }
    if (j.setupComplete) {
      ready = true;
      for (const s of pending.splice(0)) ws.send(s);
      return;
    }
    if (j.error) {
      push({ type: "error", message: `ai.live: ${JSON.stringify(j.error).slice(0, 300)}` });
      return;
    }
    if (j.toolCall?.functionCalls) {
      for (const f of j.toolCall.functionCalls) push({ type: "toolCall", id: String(f.id), name: String(f.name), args: (f.args ?? {}) as Record<string, unknown> });
    }
    const sc = j.serverContent;
    if (sc) {
      if (sc.inputTranscription?.text) push({ type: "inputTranscript", text: String(sc.inputTranscription.text) });
      if (sc.outputTranscription?.text) push({ type: "outputTranscript", text: String(sc.outputTranscription.text) });
      for (const p of sc.modelTurn?.parts ?? []) {
        if (p.inlineData?.data) {
          const chunk = resample(new Uint8Array(Buffer.from(p.inlineData.data, "base64")));
          if (chunk.length) push({ type: "audio", chunk, sampleRate: req.outputSampleRate });
        }
      }
      if (sc.interrupted) push({ type: "interrupted" });
      if (sc.turnComplete) push({ type: "turnComplete" });
    }
    const um = j.usageMetadata as { promptTokenCount?: number; candidatesTokenCount?: number; promptTokensDetails?: ModalityCount[]; candidatesTokensDetails?: ModalityCount[] } | undefined;
    if (um) {
      inTokens += um.promptTokenCount ?? 0;
      outTokens += um.candidatesTokenCount ?? 0;
      const c = liveTurnCost(model, um.promptTokensDetails, um.candidatesTokensDetails);
      costUsd = c === undefined || costUsd === undefined ? undefined : costUsd + c;
    }
  };

  let closedByUs = false;
  const audio = (pcm: Uint8Array) => ({ realtimeInput: { audio: { data: Buffer.from(pcm).toString("base64"), mimeType: "audio/pcm;rate=16000" } } });

  return {
    events: {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          while (queue.length) {
            const ev = queue.shift()!;
            yield ev;
            if (ev.type === "error" || ev.type === "done") return;
          }
          await new Promise<void>((r) => (wake = r));
          wake = undefined;
        }
      },
    },
    sendAudio: (pcm) => send(audio(pcm)),
    startTurn: () => {
      if (req.turnDetection !== "manual") throw new Error('ai.live: startTurn needs turnDetection:"manual"');
      send({ realtimeInput: { activityStart: {} } });
    },
    endTurn: () => {
      if (req.turnDetection !== "manual") throw new Error('ai.live: endTurn needs turnDetection:"manual"');
      send({ realtimeInput: { activityEnd: {} } });
    },
    sendText: (text) => send({ clientContent: { turns: [{ role: "user", parts: [{ text }] }], turnComplete: true } }),
    sendToolResult: (id, result, name, opts) =>
      send({ toolResponse: { functionResponses: [{ id, ...(name ? { name } : {}), response: { result }, ...(opts?.scheduling ? { scheduling: SCHEDULING[opts.scheduling] } : {}) }] } }),
    close: () => {
      closedByUs = true;
      disarm();
      try { ws.close(1000); } catch { push({ type: "done", usage: usage() }); }
    },
  };
}
