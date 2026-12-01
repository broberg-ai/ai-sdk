import { describe, expect, test } from "bun:test";
import { trailKbClient, TRAIL_ENGINE_URL, TRAIL_MODEL_SELECTION_KB_ID } from "./trail-kb.js";

function fakeFetch(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe("trail-kb client (F018.1)", () => {
  test("wikiWrite posts to the KB's wiki-write on the engine host, Bearer key, NO tenant header", async () => {
    const { f, calls } = fakeFetch(200, { ok: true });
    await trailKbClient({ apiKey: "k", fetch: f }).wikiWrite({ command: "create", path: "/neurons/heuristics/x.md", title: "X", content: "c", tags: ["a"] });
    expect(calls[0]!.url).toBe(`${TRAIL_ENGINE_URL}/api/v1/knowledge-bases/${TRAIL_MODEL_SELECTION_KB_ID}/wiki-write`);
    const h = calls[0]!.init.headers as Record<string, string>;
    expect(h.authorization).toBe("Bearer k");
    expect(Object.keys(h).map((k) => k.toLowerCase())).not.toContain("x-trail-tenant");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ command: "create", path: "/neurons/heuristics/x.md", title: "X", content: "c", tags: ["a"] });
  });
  test("chat sends message + knowledgeBaseId and returns the answer", async () => {
    const { f, calls } = fakeFetch(200, { answer: "premium tier" });
    const r = await trailKbClient({ apiKey: "k", fetch: f }).chat("mistral medium 3.5?");
    expect(calls[0]!.url).toBe(`${TRAIL_ENGINE_URL}/api/v1/chat`);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ message: "mistral medium 3.5?", knowledgeBaseId: TRAIL_MODEL_SELECTION_KB_ID });
    expect(r.answer).toBe("premium tier");
  });
  test("a refused call throws with status and body, not an empty answer", async () => {
    const { f } = fakeFetch(403, { error: "kb_not_granted" });
    await expect(trailKbClient({ apiKey: "k", fetch: f }).chat("x")).rejects.toThrow(/403.*kb_not_granted/);
  });
  test("no key → a named error before any network call", async () => {
    const saved = process.env.TRAIL_API_KEY; delete process.env.TRAIL_API_KEY;
    const { f, calls } = fakeFetch(200, {});
    await expect(trailKbClient({ fetch: f }).chat("x")).rejects.toThrow(/TRAIL_API_KEY/);
    expect(calls.length).toBe(0);
    if (saved) process.env.TRAIL_API_KEY = saved;
  });
});
