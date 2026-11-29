// F089 — measured by upmetrics 5/11 2026: trail got 28x 429 on mistral-large-2512 out of ~1,250
// calls in 17 minutes, and every one became an error because the SDK gave up on the first 429.
import { afterEach, expect, test } from "bun:test";
import { createAI } from "./client.js";
import { parseRetryAfter } from "./transport/http.js";

const realFetch = globalThis.fetch;
const prevKey = process.env.MISTRAL_API_KEY;
const prevOr = process.env.OPENROUTER_API_KEY;
afterEach(() => {
  globalThis.fetch = realFetch;
  if (prevKey === undefined) delete process.env.MISTRAL_API_KEY;
  else process.env.MISTRAL_API_KEY = prevKey;
  if (prevOr === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = prevOr;
});

const ok = () => new Response(JSON.stringify({ model: "mistral-small-2603", choices: [{ message: { content: "hej" } }], usage: { prompt_tokens: 3, completion_tokens: 1 } }), { status: 200 });
const tooMany = (retryAfter?: string) =>
  new Response(JSON.stringify({ message: "Requests rate limit exceeded" }), { status: 429, headers: retryAfter ? { "retry-after": retryAfter } : {} });

/** Scripted fetch: answers in order, records the (host, model) of every chat call. */
function script(answers: (() => Response)[]) {
  const seen: { host: string; model: string }[] = [];
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
    seen.push({ host: new URL(String(url)).host, model: body.model ?? "" });
    const next = answers.shift();
    if (!next) throw new Error("no more scripted answers");
    return next();
  }) as unknown as typeof fetch;
  return seen;
}
const ai = (cfg: Record<string, unknown> = {}) => {
  process.env.MISTRAL_API_KEY = "k";
  return createAI({ agentName: "t", costSink: null, ...cfg } as never);
};

test("F089 a 429 with Retry-After: 1 then a 200 succeeds — exactly 2 requests to the SAME provider:model", async () => {
  const seen = script([() => tooMany("1"), ok]);
  const t0 = Date.now();
  const r = await ai().chat({ prompt: "x", tier: "fast" });
  expect(r.text).toBe("hej");
  expect(seen.length).toBe(2);
  expect(seen[0]).toEqual(seen[1]!);
  expect(seen[0]!.host).toBe("api.mistral.ai");
  expect(Date.now() - t0).toBeGreaterThanOrEqual(950); // it really waited what the server asked
});

test("F089 two 429s in a row fail after exactly 2 attempts on the primary — then a caller's fallback is used", async () => {
  const seen = script([() => tooMany("0"), () => tooMany("0")]);
  await expect(ai().chat({ prompt: "x", tier: "fast" })).rejects.toThrow(/429/);
  expect(seen.length).toBe(2);

  process.env.OPENROUTER_API_KEY = "k";
  const seen2 = script([() => tooMany("0"), () => tooMany("0"), ok]);
  const r = await ai().chat({ prompt: "x", tier: "fast", fallback: [{ provider: "openrouter", model: "mistralai/mistral-small", transport: "http" }] });
  expect(r.text).toBe("hej");
  expect(seen2.map((s) => s.host)).toEqual(["api.mistral.ai", "api.mistral.ai", "eu.openrouter.ai"]);
});

test("F089 Retry-After over the 10 s cap → no retry (a caller is never held for a minute)", async () => {
  const seen = script([() => tooMany("60"), ok]);
  await expect(ai().chat({ prompt: "x", tier: "fast" })).rejects.toThrow(/429/);
  expect(seen.length).toBe(1);
});

test("F089 retryOn429:false — per call and client-wide — means no retry", async () => {
  const seen = script([() => tooMany("0"), ok]);
  await expect(ai().chat({ prompt: "x", tier: "fast", retryOn429: false })).rejects.toThrow(/429/);
  expect(seen.length).toBe(1);
  const seen2 = script([() => tooMany("0"), ok]);
  await expect(ai({ retryOn429: false }).chat({ prompt: "x", tier: "fast" })).rejects.toThrow(/429/);
  expect(seen2.length).toBe(1);
});

test("F089 only 429 is retried: a 500 or a 400 goes on exactly as before (1 request)", async () => {
  for (const status of [500, 400]) {
    const seen = script([() => new Response("{}", { status }), ok]);
    await expect(ai().chat({ prompt: "x", tier: "fast" })).rejects.toThrow(String(status));
    expect(seen.length).toBe(1);
  }
});

test("F089 parseRetryAfter: seconds, HTTP date, and anything else is 'not stated'", () => {
  expect(parseRetryAfter("1")).toBe(1000);
  expect(parseRetryAfter("2.5")).toBe(2500);
  const now = Date.parse("2026-11-29T12:00:00Z");
  expect(parseRetryAfter("Sun, 29 Nov 2026 12:00:03 GMT", now)).toBe(3000);
  expect(parseRetryAfter("Sun, 29 Nov 2026 11:59:00 GMT", now)).toBeUndefined(); // in the past
  expect(parseRetryAfter("soon")).toBeUndefined();
  expect(parseRetryAfter(null)).toBeUndefined();
  expect(parseRetryAfter("")).toBeUndefined();
});
