import { describe, expect, test } from "bun:test";
import { createAI } from "../client.js";
import { emblaAdapter, EMBLA_DEFAULT_URL, EMBLA_MODEL } from "./embla.js";

function fake(body: unknown, status = 200) {
  const calls: { url: string; headers: Record<string, string>; body: any }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), headers: (init.headers ?? {}) as Record<string, string>, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { f, calls };
}
const spec = { provider: "embla", model: EMBLA_MODEL, transport: "http" as const };

describe("embla adapter (F110)", () => {
  test("local default URL, NO Authorization header, $0 computed, reasoning handed back separately", async () => {
    const { f, calls } = fake({ model: EMBLA_MODEL, choices: [{ message: { content: "Hej!", reasoning_content: "The user greets me." } }], usage: { prompt_tokens: 10, completion_tokens: 30 } });
    const r = await emblaAdapter({ fetch: f }).chat!({ messages: [{ role: "user", content: "Hej" }], spec } as any);
    expect(calls[0]!.url).toBe(`${EMBLA_DEFAULT_URL}/chat/completions`);
    expect(Object.keys(calls[0]!.headers).map((k) => k.toLowerCase())).not.toContain("authorization");
    expect(calls[0]!.body.model).toBe("Embla1-1-4bit");
    expect(r.text).toBe("Hej!");
    expect(r.reasoning).toBe("The user greets me.");
    expect(r.usage.costUsd).toBe(0);
    expect(r.usage.costBasis).toBe("computed");
    expect(r.usage.region).toBe("eu"); // loopback = this machine; owner 2026-12-07: fleet machines are EU/DK
  });

  test("a remote EMBLA_URL does not inherit the EU claim", async () => {
    const { f } = fake({ choices: [{ message: { content: "Hej" } }], usage: {} });
    const r = await emblaAdapter({ fetch: f, baseUrl: "http://embla.example.com/v1" }).chat!({ messages: [{ role: "user", content: "x" }], spec } as any);
    expect(r.usage.region).not.toBe("eu");
  });

  test("only thinking, empty answer → the F101 error, never an empty success", async () => {
    const { f } = fake({ choices: [{ message: { content: "", reasoning_content: "Let me think about this at length…" } }], usage: { completion_tokens: 120 } });
    await expect(emblaAdapter({ fetch: f }).chat!({ messages: [{ role: "user", content: "x" }], spec } as any)).rejects.toThrow(/whole output budget thinking/);
  });

  test("unreachable server → an error naming the address, nothing sent elsewhere", async () => {
    const f = (async () => { throw new TypeError("Unable to connect. Is the computer able to access the url?"); }) as unknown as typeof fetch;
    await expect(emblaAdapter({ fetch: f, baseUrl: "http://127.0.0.1:9/v1" }).chat!({ messages: [{ role: "user", content: "x" }], spec } as any)).rejects.toThrow(/not reachable at http:\/\/127\.0\.0\.1:9\/v1.*Nothing was sent/s);
  });

  test("through createAI: override reaches the embla adapter; the default chat route is untouched", async () => {
    const { f, calls } = fake({ choices: [{ message: { content: "Ja." } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
    const ai = createAI({ agentName: "t", costSink: null, providers: { embla: emblaAdapter({ fetch: f }) } });
    const r = await ai.chat({ prompt: "Svar ja", override: { provider: "embla", model: EMBLA_MODEL } });
    expect(r.text).toBe("Ja.");
    expect(calls.length).toBe(1);
  });
});
