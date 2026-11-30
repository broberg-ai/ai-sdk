import { expect, test } from "bun:test";
import { openaiAdapter } from "./openai.js";

const spec = { provider: "openai", model: "gpt-image-1", transport: "http" as const };
function jsonFetch(payload: unknown, status = 200, seen?: { url?: string; body?: any }): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    if (seen) { seen.url = url; seen.body = JSON.parse(String(init.body)); }
    return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
}

test("returns a data URL and prices the reported tokens", async () => {
  const seen: { url?: string; body?: any } = {};
  const a = openaiAdapter({
    apiKey: "k",
    fetch: jsonFetch({
      data: [{ b64_json: "AAAB" }],
      usage: { input_tokens: 100, output_tokens: 1056, input_tokens_details: { text_tokens: 100, image_tokens: 0 } },
    }, 200, seen),
  });
  const { url, usage } = await a.image!({ prompt: "a logo", spec, width: 1024, height: 1024 });
  expect(url).toBe("data:image/png;base64,AAAB");
  expect(seen.url).toContain("/images/generations");
  expect(seen.body.size).toBe("1024x1024");
  expect(usage.capability).toBe("image");
  expect(usage.costUsd).toBeCloseTo((100 * 5 + 1056 * 40) / 1e6, 8);
  expect(usage.costBasis).toBe("computed");
});

test("no usage block falls back to the per-image estimate", async () => {
  const a = openaiAdapter({ apiKey: "k", fetch: jsonFetch({ data: [{ b64_json: "ZZ" }] }) });
  const { usage } = await a.image!({ prompt: "x", spec });
  expect(usage.costUsd).toBe(0.042);
  expect(usage.costBasis).toBe("estimated");
});

test("HTTP error and empty data throw clearly", async () => {
  const bad = openaiAdapter({ apiKey: "k", fetch: jsonFetch({ error: { message: "moderation_blocked" } }, 400) });
  await expect(bad.image!({ prompt: "x", spec })).rejects.toThrow(/openai image 400/);
  const empty = openaiAdapter({ apiKey: "k", fetch: jsonFetch({ data: [] }) });
  await expect(empty.image!({ prompt: "x", spec })).rejects.toThrow(/no image data/);
});

test("ai.image routes to openai via override", async () => {
  const { createAI } = await import("../client.js");
  const ai = createAI({ providers: { openai: openaiAdapter({ apiKey: "k", fetch: jsonFetch({ data: [{ b64_json: "QQ" }] }) }) } });
  const { url, usage } = await ai.image({ prompt: "logo", override: { provider: "openai", model: "gpt-image-1", transport: "http" } });
  expect(url).toBe("data:image/png;base64,QQ");
  expect(usage.provider).toBe("openai");
});
