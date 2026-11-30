import { expect, test } from "bun:test";
import { falAdapter } from "./fal.js";
import { createAI } from "../client.js";

const spec = { provider: "fal", model: "fal-ai/recraft/v4.1/text-to-image", transport: "http" as const };
function capture(seen: { body?: any }): typeof fetch {
  return (async (_u: string, init: RequestInit) => {
    seen.body = JSON.parse(String(init.body));
    return new Response(JSON.stringify({ images: [{ url: "https://x/y.png" }] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
}

test("extra shallow-merges into the fal body and wins over named fields", async () => {
  const seen: { body?: any } = {};
  const a = falAdapter({ apiKey: "k", fetch: capture(seen) });
  await a.image!({ prompt: "logo", spec, width: 512, height: 512, extra: { style: "vector_illustration", negative_prompt: "text", prompt: "override" } });
  expect(seen.body.style).toBe("vector_illustration");
  expect(seen.body.negative_prompt).toBe("text");
  expect(seen.body.prompt).toBe("override");
  expect(seen.body.image_size).toEqual({ width: 512, height: 512 });
});

test("fal-recraft has a real non-zero price", async () => {
  const a = falAdapter({ apiKey: "k", fetch: capture({}) });
  const { usage } = await a.image!({ prompt: "x", spec });
  expect(usage.costUsd).toBe(0.035);
  expect(usage.costBasis).toBe("estimated");
});

test("extra on a non-fal route is refused, not silently dropped", async () => {
  const ai = createAI({ providers: { openai: { name: "openai", image: async () => { throw new Error("must not run"); } } as any } });
  await expect(ai.image({ prompt: "x", extra: { a: 1 }, override: { provider: "openai", model: "gpt-image-1", transport: "http" } })).rejects.toThrow(/only supported on the fal route/);
});
