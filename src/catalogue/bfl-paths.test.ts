// F079.5 — BFL announces nothing (no newsletter, no RSS); its OpenAPI document on the EU host is
// where FLUX 3 first appeared. model-research reports paths that were not there last run.
import { expect, test } from "bun:test";
import { BFL_OPENAPI_URL, fetchBflPaths, newBflPaths, renderBflSection } from "./bfl-paths.js";

const doc = (paths: string[]) => new Response(JSON.stringify({ openapi: "3.1.0", paths: Object.fromEntries(paths.map((p) => [p, {}])) }), { status: 200 });

test("F079.5 two fixtures (old/new path list) → exactly the new paths", async () => {
  const old = ["/v1/flux-pro-1.1", "/v1/get_result"];
  const now = await fetchBflPaths((async () => doc(["/v1/get_result", "/v1/flux-3-video", "/v1/flux-pro-1.1", "/v1/flux-tools/video-upscale-v1"])) as unknown as typeof fetch);
  expect(now).toEqual(["/v1/flux-3-video", "/v1/flux-pro-1.1", "/v1/flux-tools/video-upscale-v1", "/v1/get_result"]);
  expect(newBflPaths(now, old)).toEqual(["/v1/flux-3-video", "/v1/flux-tools/video-upscale-v1"]);
  expect(newBflPaths(now, now)).toEqual([]);
  expect(newBflPaths(now, undefined)).toEqual(now); // a first run shows what it found
});

test("F079.5 a failed fetch is 'Fetch failed' — never 'no new paths'", async () => {
  await expect(fetchBflPaths((async () => new Response("boom", { status: 503 })) as unknown as typeof fetch)).rejects.toThrow(/HTTP 503/);
  await expect(fetchBflPaths((async () => new Response(JSON.stringify({ openapi: "3.1.0" }), { status: 200 })) as unknown as typeof fetch)).rejects.toThrow(/no paths/);
  const failed = renderBflSection({ error: "BFL openapi.json: HTTP 503" }).join("\n");
  expect(failed).toContain("Fetch failed");
  expect(failed).not.toContain("_None._");
  const none = renderBflSection({ paths: ["/a"], added: [] }).join("\n");
  expect(none).toContain("new since last run (0)");
  expect(none).toContain("_None._");
  expect(BFL_OPENAPI_URL).toBe("https://api.eu.bfl.ai/openapi.json");
});
