// F102 — what Azure mis-hears (measured 2026-11-29): «Upmetrics» → «umetrix», «Broberg ID» →
// «broberg iid», «cardmem» → «carteen» (da-DK) / «cardamom» (en-US). `phrases` did not move any
// of them, so the consumer states its own fixes and the SDK applies them after the provider answers.
import { afterEach, expect, test } from "bun:test";
import { createAI } from "../client.js";
import { applyTranscriptCorrections } from "./transcribe.js";
import type { TranscribeResult, Usage } from "../types.js";

const usage = { provider: "azure", model: "fast-transcription", region: "eu", transport: "http", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0, latencyMs: 0, capability: "transcribe", ts: "" } as Usage;
const r = (text: string, extra: Partial<TranscribeResult> = {}): TranscribeResult => ({ text, usage, ...extra });
const fix = (text: string, c: Parameters<typeof applyTranscriptCorrections>[1], extra: Partial<TranscribeResult> = {}) => applyTranscriptCorrections(r(text, extra), c);
const cm = [{ from: ["carteen", "cardamom"], to: "cardmem" }];

test("F102 whole words only, any case: 'cardamoms' and 'excarteen' are other words and stay", () => {
  expect(fix("Vi bruger carteen og Carteen.", cm).text).toBe("Vi bruger cardmem og cardmem.");
  expect(fix("the cardamom fleet", cm).text).toBe("the cardmem fleet");
  expect(fix("cardamoms and excarteen", cm).text).toBe("cardamoms and excarteen");
});

test("F102 a hyphen is a boundary (Danish compounds), æøå are letters (not boundaries)", () => {
  expect(fix("cardamom-agenter kører", cm).text).toBe("cardmem-agenter kører");
  expect(fix("carteens æble", cm).text).toBe("carteens æble"); // 's' is a letter: not this word
  expect(fix("kærteen", [{ from: "rteen", to: "X" }]).text).toBe("kærteen");
  expect(fix("på cardamomø", cm).text).toBe("på cardamomø"); // ø after the word is a letter
});

test("F102 one pass, longest first, no chain; first entry wins on a repeated spelling", () => {
  expect(fix("a", [{ from: "a", to: "b" }, { from: "b", to: "c" }]).text).toBe("b");
  expect(fix("broberg iid", [{ from: "broberg", to: "X" }, { from: "broberg iid", to: "Broberg ID" }]).text).toBe("Broberg ID");
  expect(fix("x", [{ from: "x", to: "first" }, { from: "X", to: "second" }]).text).toBe("first");
});

test("F102 `from` is literal: regex characters cannot inject a pattern", () => {
  expect(fix("c++ and cxx", [{ from: "c++", to: "C++" }]).text).toBe("C++ and cxx");
  expect(fix("axb a.b", [{ from: "a.b", to: "Y" }]).text).toBe("axb Y");
  expect(fix("anything", [{ from: ".*", to: "Z" }]).text).toBe("anything");
});

test("F102 applies to segments and (single-word) words, and says what it did; no change → the SAME object, no new field", () => {
  const base = r("Vi bruger carteen", { segments: [{ text: "Vi bruger carteen", start: 0, end: 2 }], words: [{ word: "Vi", start: 0, end: 0.2 }, { word: "carteen", start: 1, end: 2 }] });
  const out = applyTranscriptCorrections(base, cm);
  expect(out.segments![0]!.text).toBe("Vi bruger cardmem");
  expect(out.words!.map((w) => w.word)).toEqual(["Vi", "cardmem"]);
  expect(out.correctionsApplied).toEqual([{ to: "cardmem", count: 1 }]);
  expect(applyTranscriptCorrections(base, [{ from: "findes ikke", to: "X" }])).toBe(base);
  expect(applyTranscriptCorrections(base, undefined)).toBe(base);
  expect("correctionsApplied" in base).toBe(false);
});

const realFetch = globalThis.fetch;
const prevKey = process.env.OPENAI_API_KEY;
afterEach(() => {
  globalThis.fetch = realFetch;
  if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = prevKey;
});

test("F102 ai.transcribe applies the list on the facade (client side, so every provider gets it) and validates it", async () => {
  process.env.OPENAI_API_KEY = "sk-test";
  globalThis.fetch = (async () => new Response(JSON.stringify({ text: "Vi bruger umetrix og broberg iid" }), { status: 200 })) as unknown as typeof fetch;
  const ai = createAI();
  const res = await ai.transcribe({ audio: new Uint8Array([1, 2, 3]), corrections: [{ from: "umetrix", to: "Upmetrics" }, { from: "broberg iid", to: "Broberg ID" }] });
  expect(res.text).toBe("Vi bruger Upmetrics og Broberg ID");
  expect(res.correctionsApplied).toEqual([{ to: "Upmetrics", count: 1 }, { to: "Broberg ID", count: 1 }]);
  await expect(ai.transcribe({ audio: new Uint8Array([1]), corrections: [{ from: "", to: "x" }] })).rejects.toThrow();
  await expect(ai.transcribe({ audio: new Uint8Array([1]), corrections: [{ from: "x", to: "" }] })).rejects.toThrow();
  // no corrections → the shape is exactly what it was
  const plain = await ai.transcribe({ audio: new Uint8Array([1, 2, 3]) });
  expect("correctionsApplied" in plain).toBe(false);
});
