// F114 — key checks for BYOK (odeum-dev-F008.1). Every provider call is an injected fetch:
// no network, no waits. The leak tests search the WHOLE result for the key and its masked forms.
import { expect, test } from "bun:test";
import { verifyKey, redactKey } from "./key-check.js";
import { byokAdapter } from "./byok.js";
import { mistralAdapter } from "./providers/mistral.js";
import { deepinfraAdapter } from "./providers/deepinfra.js";
import { openrouterAdapter } from "./providers/openrouter.js";
import { openaiAdapter } from "./providers/openai.js";
import { anthropicAdapter } from "./providers/anthropic.js";
import { geminiAdapter } from "./providers/gemini.js";
import { emblaAdapter } from "./providers/embla.js";

const KEY = "fake-key-AAAA-BBBB-CCCC-DDDD"; // not a real key: a fixture whose head and tail are easy to search for

/** A fetch that records the request and answers with the given status/body. */
function fakeFetch(status: number, body: unknown) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const f = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { f, calls };
}

const leaks = (r: unknown) => {
  const s = JSON.stringify(r);
  return s.includes(KEY) || s.includes(KEY.slice(0, 6)) || s.includes(KEY.slice(-6)) || /\*{3,}/.test(s);
};

test("each of the six providers checks with its own authenticated GET, key only in a header", async () => {
  const cases = [
    { make: (f: typeof fetch) => mistralAdapter({ apiKey: KEY, fetch: f }), url: "https://api.mistral.ai/v1/models", header: "Authorization" },
    { make: (f: typeof fetch) => deepinfraAdapter({ apiKey: KEY, fetch: f }), url: "https://api.deepinfra.com/v1/openai/models", header: "Authorization" },
    { make: (f: typeof fetch) => openrouterAdapter({ apiKey: KEY, fetch: f }), url: "https://eu.openrouter.ai/api/v1/key", header: "Authorization" },
    { make: (f: typeof fetch) => openaiAdapter({ apiKey: KEY, fetch: f }), url: "https://api.openai.com/v1/models", header: "Authorization" },
    { make: (f: typeof fetch) => anthropicAdapter({ apiKey: KEY, fetch: f }), url: "https://api.anthropic.com/v1/models", header: "x-api-key" },
    { make: (f: typeof fetch) => geminiAdapter({ apiKey: KEY, fetch: f }), url: "https://generativelanguage.googleapis.com/v1beta/models", header: "x-goog-api-key" },
  ];
  for (const c of cases) {
    const { f, calls } = fakeFetch(200, { data: [] });
    const r = await verifyKey(c.make(f));
    expect(r.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(c.url);
    expect(calls[0]!.url.includes(KEY)).toBe(false); // never in the URL (gemini's ?key= is the trap)
    expect(String(calls[0]!.headers[c.header])).toContain(KEY);
  }
});

test("OpenRouter checks /key, not /models — /models answers 200 to any key (measured 2026-12-15)", async () => {
  const { f, calls } = fakeFetch(200, {});
  await verifyKey(openrouterAdapter({ apiKey: KEY, fetch: f }));
  expect(calls[0]!.url.endsWith("/key")).toBe(true);
});

test("a rejected key returns the provider's status, code and words — with every form of the key removed", async () => {
  // OpenAI's real shape on a bad key echoes a masked key with its TAIL visible.
  const masked = `${KEY.slice(0, 8)}******${KEY.slice(-4)}`;
  const { f } = fakeFetch(401, { error: { message: `Incorrect API key provided: ${masked}. You can find your API key at https://platform.openai.com/account/api-keys.`, type: "invalid_request_error", code: "invalid_api_key" } });
  const r = await verifyKey(byokAdapter(openaiAdapter, { apiKey: KEY, fetch: f }));
  expect(r).toMatchObject({ ok: false, provider: "openai", status: 401, code: "invalid_api_key" });
  expect(r.ok === false && r.message).toContain("Incorrect API key provided: [redacted]");
  expect(leaks(r)).toBe(false);
});

test("the shapes measured 2026-12-15: mistral detail, anthropic error.type, gemini status", async () => {
  const m = await verifyKey(mistralAdapter({ apiKey: KEY, fetch: fakeFetch(401, { detail: "Invalid API Key" }).f }));
  expect(m).toEqual({ ok: false, provider: "mistral", status: 401, code: "401", message: "Invalid API Key" });
  const a = await verifyKey(anthropicAdapter({ apiKey: KEY, fetch: fakeFetch(401, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }).f }));
  expect(a).toEqual({ ok: false, provider: "anthropic", status: 401, code: "authentication_error", message: "invalid x-api-key" });
  const g = await verifyKey(geminiAdapter({ apiKey: KEY, fetch: fakeFetch(400, { error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT" } }).f }));
  expect(g).toEqual({ ok: false, provider: "gemini", status: 400, code: "INVALID_ARGUMENT", message: "API key not valid. Please pass a valid API key." });
});

test("a network failure that names the key is redacted, never thrown", async () => {
  const f = (async () => { throw new Error(`connect failed for ${KEY}`); }) as unknown as typeof fetch;
  const r = await verifyKey(mistralAdapter({ apiKey: KEY, fetch: f }));
  expect(r).toMatchObject({ ok: false, status: 0, code: "network" });
  expect(leaks(r)).toBe(false);
});

test("no key check where there is no key: embla (local, no auth) and an adapter without verifyKey", async () => {
  expect(await verifyKey(emblaAdapter())).toMatchObject({ ok: false, code: "unsupported" });
  expect(await verifyKey({ name: "stub" })).toMatchObject({ ok: false, provider: "stub", code: "unsupported" });
});

test("redactKey: full key, masked echo, head and tail — and leaves ordinary words alone", () => {
  expect(redactKey(`key ${KEY} bad`, KEY)).toBe("key [redacted] bad");
  expect(redactKey("provided: sk-****wxyz.", KEY)).toBe("provided: [redacted]");
  expect(redactKey(`starts ${KEY.slice(0, 6)}XXXX`, KEY)).toBe("starts [redacted]");
  expect(redactKey(`ends XXXX${KEY.slice(-6)}`, KEY)).toBe("ends [redacted]");
  expect(redactKey("Invalid API Key", KEY)).toBe("Invalid API Key"); // negative control
});
