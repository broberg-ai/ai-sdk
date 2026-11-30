import { afterEach, expect, test } from "bun:test";
import { microsoftDecisionAdapter, MICROSOFT_DECISION_DEFAULT_DEPLOYMENT } from "./microsoft-decision.js";
import { createAI } from "../client.js";
import { byokAdapter } from "../byok.js";
import type { JudgeQuestion } from "../types.js";
import { freshUsage } from "../cost/usage.js";

// The raw answer measured live from decision-1-eu on 2026-10-26 (trimmed).
const LIVE = {
  model: "microsoft-decision-1",
  answers: {
    refund: { noul: 0.9995, type: "noul" },
    team: { choice: "shipping", confidence: 0.36, probabilities: { billing: 0.39, shipping: 0.57, tech: 0.03 }, type: "choice" },
    urgency: { score: 0.92, confidence: 0.66, probabilities: { "0": 0.15, "1": 0.78, "2": 0.07 }, legend: { "0": "low", "1": "mid", "2": "high" }, type: "score" },
  },
  usage: { input_tokens: 104, output_tokens: 3 },
};
const QUESTIONS: Record<string, JudgeQuestion> = {
  refund: { type: "noul", instructions: "Refund?", criteria: { true: "yes", false: "no" } },
  team: { type: "choice", instructions: "Team", criteria: { billing: "B", shipping: "S", tech: "T" } },
  urgency: { type: "score", instructions: "Urgency", criteria: ["low", "mid", "high"] },
};
const spec = { provider: "microsoft-decision", model: "microsoft-decision-1-v1", transport: "http" as const };

function azureFetch(body: unknown = LIVE, headers: Record<string, string> = { "x-ms-region": "Sweden Central" }) {
  const seen: { url: string; apiKey: string | null; body: any }[] = [];
  const f = (async (url: string | URL, init?: RequestInit) => {
    seen.push({ url: String(url), apiKey: new Headers(init!.headers).get("api-key"), body: JSON.parse(String(init!.body)) });
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", ...headers } });
  }) as unknown as typeof fetch;
  return { f, seen };
}

const ENV = ["AZURE_DECISION_ENDPOINT", "AZURE_DECISION_API_KEY", "AZURE_DECISION_DEPLOYMENT", "AZURE_DECISION_1_1_DEPLOYMENT", "AI_JUDGE_PROVIDER"] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
afterEach(() => { for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

test("posts state+questions to /providers/microsoft/v1/systemone with the DEPLOYMENT as model (F081.2)", async () => {
  const { f, seen } = azureFetch();
  await microsoftDecisionAdapter({ endpoint: "https://acme.cognitiveservices.azure.com/", apiKey: "k", deployment: "dep-x", fetch: f })
    .judge!({ state: "s", questions: QUESTIONS, spec });
  expect(seen[0]!.url).toBe("https://acme.cognitiveservices.azure.com/providers/microsoft/v1/systemone");
  expect(seen[0]!.apiKey).toBe("k");
  expect(seen[0]!.body).toEqual({ model: "dep-x", state: "s", questions: QUESTIONS });
});

test("the live answer maps to the same JudgeResult shape as Jev (F081.2)", async () => {
  const { f } = azureFetch();
  const r = await microsoftDecisionAdapter({ endpoint: "https://e", apiKey: "k", fetch: f }).judge!({ state: "s", questions: QUESTIONS, spec });
  expect(r.answers.refund).toEqual({ type: "noul", noul: 0.9995 });
  expect(r.answers.team).toEqual({ type: "choice", choice: "shipping", probabilities: { billing: 0.39, shipping: 0.57, tech: 0.03 }, confidence: 0.36 });
  expect(r.answers.urgency).toEqual({ type: "score", score: 0.92, probabilities: { "0": 0.15, "1": 0.78, "2": 0.07 }, legend: { "0": "low", "1": "mid", "2": "high" }, confidence: 0.66 });
  expect(r.usage.inputTokens).toBe(104);
  expect(r.usage.costUsd).toBeCloseTo((107 / 1e6) * 0.042, 12);
  expect(r.usage.costBasis).toBe("computed");
});

test("a missing answer throws instead of arriving as undefined (F081.2)", async () => {
  const { f } = azureFetch({ ...LIVE, answers: { refund: LIVE.answers.refund } });
  await expect(microsoftDecisionAdapter({ endpoint: "https://e", apiKey: "k", fetch: f }).judge!({ state: "s", questions: QUESTIONS, spec }))
    .rejects.toThrow(/no answer returned for question "team"/);
});

test("BYOK: explicit endpoint+key win over env (F081.2)", async () => {
  process.env.AZURE_DECISION_ENDPOINT = "https://fleet.cognitiveservices.azure.com";
  process.env.AZURE_DECISION_API_KEY = "fleet-key";
  const { f, seen } = azureFetch();
  await microsoftDecisionAdapter({ endpoint: "https://customer.cognitiveservices.azure.com", apiKey: "customer-key", fetch: f })
    .judge!({ state: "s", questions: QUESTIONS, spec });
  expect(seen[0]!.url.startsWith("https://customer.")).toBe(true);
  expect(seen[0]!.apiKey).toBe("customer-key");
});

test("an explicit key without its own endpoint is refused — never the fleet endpoint with a caller's key (F081.2)", async () => {
  process.env.AZURE_DECISION_ENDPOINT = "https://fleet.cognitiveservices.azure.com";
  const { f, seen } = azureFetch();
  await expect(microsoftDecisionAdapter({ apiKey: "customer-key", fetch: f }).judge!({ state: "s", questions: QUESTIONS, spec }))
    .rejects.toThrow(/explicit apiKey needs its own endpoint/);
  expect(seen.length).toBe(0);
});

test("ships dark: no env → the error names the variables; constructing it does nothing (F081.2)", async () => {
  delete process.env.AZURE_DECISION_ENDPOINT;
  delete process.env.AZURE_DECISION_API_KEY;
  const a = microsoftDecisionAdapter({ fetch: azureFetch().f });
  await expect(a.judge!({ state: "s", questions: QUESTIONS, spec })).rejects.toThrow(/AZURE_DECISION_ENDPOINT/);
  process.env.AZURE_DECISION_ENDPOINT = "https://e";
  await expect(a.judge!({ state: "s", questions: QUESTIONS, spec })).rejects.toThrow(/AZURE_DECISION_API_KEY/);
});

test("usage.region is read off the x-ms-region header; without it, unknown — never an assumed eu (F081.3)", async () => {
  const eu = await microsoftDecisionAdapter({ endpoint: "https://e", apiKey: "k", fetch: azureFetch().f }).judge!({ state: "s", questions: QUESTIONS, spec });
  expect(eu.usage.region).toBe("eu");
  const none = await microsoftDecisionAdapter({ endpoint: "https://e", apiKey: "k", fetch: azureFetch(LIVE, {}).f }).judge!({ state: "s", questions: QUESTIONS, spec });
  expect(none.usage.region).toBe("unknown");
  const us = await microsoftDecisionAdapter({ endpoint: "https://e", apiKey: "k", fetch: azureFetch(LIVE, { "x-ms-region": "East US" }).f }).judge!({ state: "s", questions: QUESTIONS, spec });
  expect(us.usage.region).toBe("us");
});

test("AI_JUDGE_PROVIDER=microsoft-decision routes ai.judge to Decision-1.1 without an override (F081.3, F103)", async () => {
  const { f } = azureFetch({ ...LIVE, model: "microsoft-decision-1.1" });
  const ms = microsoftDecisionAdapter({ endpoint: "https://e", apiKey: "k", fetch: f });
  const ts = { name: "typesafe", judge: async () => ({ answers: {}, usage: { provider: "typesafe" } as any }) };
  process.env.AI_JUDGE_PROVIDER = "microsoft-decision";
  const r = await createAI({ providers: { "microsoft-decision": ms, typesafe: ts }, costSink: null }).judge({ state: "s", questions: QUESTIONS });
  expect(r.usage.provider).toBe("microsoft-decision");
  expect(r.usage.model).toBe("microsoft-decision-1-1-v1");
  delete process.env.AI_JUDGE_PROVIDER;
});

test("an unknown AI_JUDGE_PROVIDER fails closed at createAI and names the valid routes (F081.3)", () => {
  process.env.AI_JUDGE_PROVIDER = "mircosoft";
  expect(() => createAI({ costSink: null })).toThrow(/typesafe or microsoft-decision/);
});

test("the documented BYOK form works: createAI({ byok:true }) with byokAdapter(microsoftDecisionAdapter, …) (F081.2)", async () => {
  process.env.AZURE_DECISION_API_KEY = "fleet-key";
  const { f, seen } = azureFetch();
  const ai = createAI({
    byok: true,
    costSink: null,
    providers: { "microsoft-decision": byokAdapter(microsoftDecisionAdapter, { endpoint: "https://customer.cognitiveservices.azure.com", apiKey: "customer-key", deployment: "their-dep", fetch: f }) },
  });
  await ai.judge({ state: "s", questions: QUESTIONS, override: { provider: "microsoft-decision", model: "microsoft-decision-1-v1" } });
  expect(seen[0]!.apiKey).toBe("customer-key");
  expect(seen[0]!.body.model).toBe("their-dep");
});

test("F081.6/F103 unset AI_JUDGE_PROVIDER routes to Decision-1.1; =typesafe keeps Jev", async () => {
  const seen: string[] = [];
  const mk = (name: string) => ({
    name,
    async judge(req: { spec: { provider: string; model: string } }) {
      seen.push(`${req.spec.provider}:${req.spec.model}`);
      return { answers: { q: { type: "noul", noul: 0.9 } }, usage: freshUsage({ provider: name, model: req.spec.model, transport: "http", capability: "judge", inputTokens: 1, outputTokens: 0 }) };
    },
  });
  const providers = { "microsoft-decision": mk("microsoft-decision"), typesafe: mk("typesafe") } as never;
  delete process.env.AI_JUDGE_PROVIDER;
  await createAI({ providers, costSink: null }).judge({ state: "s", questions: { q: { type: "noul", instructions: "x" } } });
  process.env.AI_JUDGE_PROVIDER = "typesafe";
  await createAI({ providers, costSink: null }).judge({ state: "s", questions: { q: { type: "noul", instructions: "x" } } });
  delete process.env.AI_JUDGE_PROVIDER;
  expect(seen).toEqual(["microsoft-decision:microsoft-decision-1-1-v1", "typesafe:jev-1.13.0"]);
});

// ── F103 — Decision-1.1: the id names the deployment, and the answer proves it ─────────────
const spec11 = { provider: "microsoft-decision", model: "microsoft-decision-1-1-v1", transport: "http" as const };
const LIVE11 = { ...LIVE, model: "microsoft-decision-1.1" };

test("F103 each model id reaches ITS deployment by default", async () => {
  const a = azureFetch(); // answers as Decision-1
  await microsoftDecisionAdapter({ endpoint: "https://e", apiKey: "k", fetch: a.f }).judge!({ state: "s", questions: QUESTIONS, spec });
  expect(a.seen[0]!.body.model).toBe(MICROSOFT_DECISION_DEFAULT_DEPLOYMENT);
  const b = azureFetch(LIVE11);
  await microsoftDecisionAdapter({ endpoint: "https://e", apiKey: "k", fetch: b.f }).judge!({ state: "s", questions: QUESTIONS, spec: spec11 });
  expect(b.seen[0]!.body.model).toBe("decision-1-1-eu");
});

test("F103 the legacy AZURE_DECISION_DEPLOYMENT redirects only Decision-1, never the 1.1 id; AZURE_DECISION_1_1_DEPLOYMENT redirects 1.1", async () => {
  process.env.AZURE_DECISION_DEPLOYMENT = "old-dep";
  const a = azureFetch(LIVE11);
  await microsoftDecisionAdapter({ endpoint: "https://e", apiKey: "k", fetch: a.f }).judge!({ state: "s", questions: QUESTIONS, spec: spec11 });
  expect(a.seen[0]!.body.model).toBe("decision-1-1-eu"); // not "old-dep"
  process.env.AZURE_DECISION_1_1_DEPLOYMENT = "my-11";
  const b = azureFetch(LIVE11);
  await microsoftDecisionAdapter({ endpoint: "https://e", apiKey: "k", fetch: b.f }).judge!({ state: "s", questions: QUESTIONS, spec: spec11 });
  expect(b.seen[0]!.body.model).toBe("my-11");
  const c = azureFetch();
  await microsoftDecisionAdapter({ endpoint: "https://e", apiKey: "k", fetch: c.f }).judge!({ state: "s", questions: QUESTIONS, spec });
  expect(c.seen[0]!.body.model).toBe("old-dep");
});

test("F103 a deployment that answers as another model than the id names is refused (negative control)", async () => {
  const { f } = azureFetch(LIVE); // Decision-1 answers a Decision-1.1 call
  await expect(microsoftDecisionAdapter({ endpoint: "https://e", apiKey: "k", fetch: f }).judge!({ state: "s", questions: QUESTIONS, spec: spec11 }))
    .rejects.toThrow(/answered as "microsoft-decision-1" but "microsoft-decision-1-1-v1" is "microsoft-decision-1\.1"/);
});

test("F103 a customer's own model id is not checked, and 1.1 is priced at $0.05/1M total tokens", async () => {
  const { f } = azureFetch({ ...LIVE, model: "whatever-theirs" });
  await microsoftDecisionAdapter({ endpoint: "https://e", apiKey: "k", deployment: "d", fetch: f })
    .judge!({ state: "s", questions: QUESTIONS, spec: { ...spec, model: "customer-model" } });
  const { f: f2 } = azureFetch(LIVE11);
  const r = await microsoftDecisionAdapter({ endpoint: "https://e", apiKey: "k", fetch: f2 }).judge!({ state: "s", questions: QUESTIONS, spec: spec11 });
  const { computeCost } = await import("../cost/usage.js");
  expect(computeCost("microsoft-decision", "microsoft-decision-1-1-v1", r.usage.inputTokens, r.usage.outputTokens)).toBeCloseTo((107 / 1e6) * 0.05, 12);
});

// ── F103.3 — images on ai.judge (Decision-1.1 only) ──────────────────────────────────────
function imageFetch(imageReply: { status?: number; type?: string; throws?: boolean } = {}) {
  const posted: any[] = [];
  const gets: { url: string; range: string | null }[] = [];
  const f = (async (url: string | URL, init?: RequestInit) => {
    if (init?.method === "POST") {
      posted.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify(LIVE11), { status: 200, headers: { "x-ms-region": "Sweden Central" } });
    }
    gets.push({ url: String(url), range: new Headers(init?.headers).get("range") });
    if (imageReply.throws) throw new Error("getaddrinfo ENOTFOUND");
    return new Response(new Uint8Array([1, 2, 3]), { status: imageReply.status ?? 206, headers: { "content-type": imageReply.type ?? "image/png" } });
  }) as unknown as typeof fetch;
  return { f, posted, gets };
}
const SIGNED = "https://files.example/r2/sms/abc.png?X-Amz-Signature=SECRET123&X-Amz-Expires=300";

test("F103.3 images ride as image_url parts after the text; the URL is checked first with a ranged GET", async () => {
  const { f, posted, gets } = imageFetch();
  const r = await microsoftDecisionAdapter({ endpoint: "https://e", apiKey: "k", fetch: f }).judge!({ state: "Is this a receipt?", images: [SIGNED, "https://x.example/2.jpg"], questions: QUESTIONS, spec: spec11 });
  expect(gets.map((g) => g.range)).toEqual(["bytes=0-1023", "bytes=0-1023"]);
  expect(posted[0].state).toEqual([
    { type: "text", text: "Is this a receipt?" },
    { type: "image_url", image_url: { url: SIGNED } },
    { type: "image_url", image_url: { url: "https://x.example/2.jpg" } },
  ]);
  expect(r.usage.provider).toBe("microsoft-decision");
  expect(r.usage.model).toBe("microsoft-decision-1-1-v1");
  expect(r.usage.region).toBe("eu");
});

test("F103.3 a list or record state becomes the text part (one line per item / its JSON)", async () => {
  const a = imageFetch();
  await microsoftDecisionAdapter({ endpoint: "https://e", apiKey: "k", fetch: a.f }).judge!({ state: ["a", "b"], images: ["https://x.example/1.png"], questions: QUESTIONS, spec: spec11 });
  expect(a.posted[0].state[0]).toEqual({ type: "text", text: "a\nb" });
  const b = imageFetch();
  await microsoftDecisionAdapter({ endpoint: "https://e", apiKey: "k", fetch: b.f }).judge!({ state: { from: "x" }, images: ["https://x.example/1.png"], questions: QUESTIONS, spec: spec11 });
  expect(b.posted[0].state[0]).toEqual({ type: "text", text: '{"from":"x"}' });
});

test("F103.3 NEGATIVE CONTROL: no images → the wire state is exactly what the caller passed (text calls unchanged)", async () => {
  const { f, posted, gets } = imageFetch();
  await microsoftDecisionAdapter({ endpoint: "https://e", apiKey: "k", fetch: f }).judge!({ state: "plain", questions: QUESTIONS, spec: spec11 });
  expect(posted[0].state).toBe("plain");
  expect(gets).toHaveLength(0);
});

test("F103.3 a dead or non-image URL is refused BEFORE Azure is called, and the error never shows the signature", async () => {
  for (const reply of [{ status: 404 }, { status: 200, type: "text/html" }, { throws: true }]) {
    const { f, posted } = imageFetch(reply);
    const err = await microsoftDecisionAdapter({ endpoint: "https://e", apiKey: "k", fetch: f })
      .judge!({ state: "s", images: [SIGNED], questions: QUESTIONS, spec: spec11 }).catch((e) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("https://files.example/r2/sms/abc.png");
    expect((err as Error).message).not.toContain("SECRET123");
    expect(posted).toHaveLength(0);
  }
});

test("F103.3 verifyImages:false skips the check (the caller vouches for the URL)", async () => {
  const { f, posted, gets } = imageFetch({ status: 404 });
  await microsoftDecisionAdapter({ endpoint: "https://e", apiKey: "k", fetch: f }).judge!({ state: "s", images: [SIGNED], verifyImages: false, questions: QUESTIONS, spec: spec11 });
  expect(gets).toHaveLength(0);
  expect(posted).toHaveLength(1);
});

test("F103.3 Decision-1 (text only) and Jev refuse images instead of judging without them", async () => {
  const { f, posted } = imageFetch();
  await expect(microsoftDecisionAdapter({ endpoint: "https://e", apiKey: "k", fetch: f }).judge!({ state: "s", images: [SIGNED], questions: QUESTIONS, spec }))
    .rejects.toThrow(/"microsoft-decision-1-v1" reads text only/);
  expect(posted).toHaveLength(0);
  const { typesafeAdapter } = await import("./typesafe.js");
  await expect(typesafeAdapter({ apiKey: "k", fetch: f }).judge!({ state: "s", images: [SIGNED], questions: QUESTIONS, spec: { provider: "typesafe", model: "jev-1.13.0", transport: "http" } }))
    .rejects.toThrow(/images are not supported on Jev/);
});

test("F103.3 ai.judge validates images: https only (data: URLs and http are refused with the reason), max 8", async () => {
  const { f } = imageFetch();
  const ai = createAI({ providers: { "microsoft-decision": microsoftDecisionAdapter({ endpoint: "https://e", apiKey: "k", fetch: f }) }, costSink: null });
  for (const bad of ["data:image/png;base64,AAAA", "http://x.example/a.png", "ftp://x/a.png", "not a url"]) {
    await expect(ai.judge({ state: "s", questions: QUESTIONS, images: [bad] })).rejects.toThrow(/https URLs/);
  }
  await expect(ai.judge({ state: "s", questions: QUESTIONS, images: Array.from({ length: 9 }, (_, i) => `https://x.example/${i}.png`) })).rejects.toThrow();
  const r = await ai.judge({ state: "s", questions: QUESTIONS, images: [SIGNED] });
  expect(r.usage.model).toBe("microsoft-decision-1-1-v1");
});
