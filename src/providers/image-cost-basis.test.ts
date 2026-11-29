// F033.5 — measured 2026-11-29 in F033.2's live run: gemini-2.5-flash-image booked costUsd 0.039 with
// costBasis "unpriced". Upmetrics reads costBasis, so a known price read as unknown.
import { expect, test } from "bun:test";
import { geminiAdapter } from "./gemini.js";
import { openrouterAdapter } from "./openrouter.js";

const png = "iVBORw0KGgo=";
const geminiFetch = (async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: png } }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1290 } }), { status: 200 })) as unknown as typeof fetch;
const orFetch = (usage?: object) => (async () => new Response(JSON.stringify({ data: [{ b64_json: png }], ...(usage ? { usage } : {}) }), { status: 200 })) as unknown as typeof fetch;
const g = { provider: "gemini", model: "gemini-2.5-flash-image", transport: "http" as const };
const o = (model: string) => ({ provider: "openrouter", model, transport: "http" as const });

test("F033.5 gemini image: list price → 'estimated', configured rate → 'computed', never 'unpriced' with a price", async () => {
  const listed = await geminiAdapter({ apiKey: "k", fetch: geminiFetch }).image!({ prompt: "x", spec: g } as never);
  expect(listed.usage.costUsd).toBe(0.039);
  expect(listed.usage.costBasis).toBe("estimated");
  const own = await geminiAdapter({ apiKey: "k", fetch: geminiFetch, pricePerImage: 0.05 } as never).image!({ prompt: "x", spec: g } as never);
  expect([own.usage.costUsd, own.usage.costBasis]).toEqual([0.05, "computed"]);
});

test("F033.5 openrouter image: provider's own cost → 'reported'; nothing known → $0 and 'unpriced' (the honest pair)", async () => {
  const rep = await openrouterAdapter({ apiKey: "k", fetch: orFetch({ cost: 0.08 }) }).image!({ prompt: "x", spec: o("recraft/recraft-v4.1-vector") } as never);
  expect([rep.usage.costUsd, rep.usage.costBasis]).toEqual([0.08, "reported"]);
  const unknown = await openrouterAdapter({ apiKey: "k", fetch: orFetch() }).image!({ prompt: "x", spec: o("some/unpriced-image-model") } as never);
  expect([unknown.usage.costUsd, unknown.usage.costBasis]).toEqual([0, "unpriced"]);
});
