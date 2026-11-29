// F101 — reported by cardmem 2026-11-29 (intercom #57420): chatStream on OpenRouter with
// deepseek-v4-flash-0731 came back as a successful, EMPTY stream — the model spent the whole
// max_tokens budget thinking (every delta carried `reasoning`, `content` stayed ""). The SSE
// shape below is the one cardmem measured on prod.
import { expect, test } from "bun:test";
import { buildChatBody } from "./openai-compatible.js";
import { openrouterAdapter } from "./openrouter.js";

const or = { name: "openrouter", reasoningObject: true, costFromResponseField: true } as const;
const msg = [{ role: "user" as const, content: "hej" }];
const spec = (model: string) => ({ provider: "openrouter", model, transport: "http" as const });

test("F101 reasoningEffort reaches OpenRouter as body.reasoning, never as Mistral's reasoning_effort", () => {
  const low = buildChatBody({ messages: msg, spec: spec("anthropic/claude-sonnet-5.5"), reasoningEffort: "low" } as never, or);
  expect(low.reasoning).toEqual({ effort: "low" });
  expect(low.reasoning_effort).toBeUndefined();
  const none = buildChatBody({ messages: msg, spec: spec("anthropic/claude-sonnet-5.5"), reasoningEffort: "none" } as never, or);
  expect(none.reasoning).toEqual({ enabled: false });
});

test("F101 DeepSeek V4 flash on OpenRouter defaults to thinking OFF (measured: 'low' still left 7/10 empty); others send nothing", () => {
  for (const m of ["deepseek/deepseek-v4-flash-0731", "deepseek/deepseek-v4.1-flash-1017", "deepseek/deepseek-v4-flash"]) {
    expect(buildChatBody({ messages: msg, spec: spec(m) } as never, or).reasoning).toEqual({ enabled: false });
  }
  // pro is unmeasured and left alone; a non-reasoning model gets nothing
  expect(buildChatBody({ messages: msg, spec: spec("deepseek/deepseek-v4-pro") } as never, or).reasoning).toBeUndefined();
  expect(buildChatBody({ messages: msg, spec: spec("openai/gpt-6.1-sol") } as never, or).reasoning).toBeUndefined();
  // an explicit choice always wins over the default
  expect(buildChatBody({ messages: msg, spec: spec("deepseek/deepseek-v4-flash-0731"), reasoningEffort: "high" } as never, or).reasoning).toEqual({ effort: "high" });
});

test("F101 Mistral is unchanged: flat reasoning_effort, no reasoning object; a provider with neither still refuses", () => {
  const m = buildChatBody({ messages: msg, spec: { provider: "mistral", model: "mistral-large-4-0", transport: "http" }, reasoningEffort: "low" } as never, { name: "mistral", supportsReasoningEffort: true });
  expect(m.reasoning_effort).toBe("low");
  expect(m.reasoning).toBeUndefined();
  expect(() => buildChatBody({ messages: msg, spec: spec("x/y"), reasoningEffort: "low" } as never, { name: "deepinfra" })).toThrow(/not supported here/);
});

const sse = (chunks: object[]) =>
  chunks.map((c) => `data: ${JSON.stringify({ id: "x", model: "deepseek/deepseek-v4-flash-0731", ...c })}\n\n`).join("") + "data: [DONE]\n\n";
const stream = (body: string) => (async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;
async function run(a: ReturnType<typeof openrouterAdapter>) {
  const ev: { type: string; delta?: string; reason?: string }[] = [];
  for await (const e of a.chatStream!({ messages: msg, spec: spec("deepseek/deepseek-v4-flash-0731") } as never)) ev.push(e as never);
  return ev;
}

test("F101 a stream of only thoughts ends in finish 'length' with no text — never a 'stop' that reads as an empty answer", async () => {
  const body = sse([
    { choices: [{ index: 0, delta: { role: "assistant", content: "", reasoning: "The user asks about" } }] },
    { choices: [{ index: 0, delta: { content: "", reasoning: " the fleet and I should list", reasoning_details: [{ type: "reasoning.text", text: "x" }] } }] },
    { choices: [{ index: 0, delta: { content: "" }, finish_reason: "stop" }] },
    { choices: [], usage: { prompt_tokens: 300, completion_tokens: 900, cost: 0.0004 } },
  ]);
  const ev = await run(openrouterAdapter({ apiKey: "k", fetch: stream(body) }));
  expect(ev.filter((e) => e.type === "text")).toEqual([]);
  expect(ev.find((e) => e.type === "finish")?.reason).toBe("length");
});

test("F101 a stream with text after the thinking is untouched ('stop', text delivered)", async () => {
  const body = sse([
    { choices: [{ index: 0, delta: { content: "", reasoning: "thinking" } }] },
    { choices: [{ index: 0, delta: { content: "Fly " } }] },
    { choices: [{ index: 0, delta: { content: "hosts." }, finish_reason: "stop" }] },
  ]);
  const ev = await run(openrouterAdapter({ apiKey: "k", fetch: stream(body) }));
  expect(ev.filter((e) => e.type === "text").map((e) => e.delta).join("")).toBe("Fly hosts.");
  expect(ev.find((e) => e.type === "finish")?.reason).toBe("stop");
});

test("F101 chat(): reasoning but empty content and no tool call throws a clear error; a normal answer is untouched", async () => {
  const resp = (message: object, completion = 900) =>
    (async () => new Response(JSON.stringify({ model: "deepseek/deepseek-v4-flash-0731", choices: [{ message }], usage: { prompt_tokens: 300, completion_tokens: completion } }), { status: 200 })) as unknown as typeof fetch;
  const empty = openrouterAdapter({ apiKey: "k", fetch: resp({ content: "", reasoning: "long thoughts", reasoning_details: [{ type: "reasoning.text" }] }) });
  await expect(empty.chat!({ messages: msg, spec: spec("deepseek/deepseek-v4-flash-0731") } as never)).rejects.toThrow(/spent its whole output budget thinking/);
  const ok = openrouterAdapter({ apiKey: "k", fetch: resp({ content: "Hej!", reasoning: "brief" }, 20) });
  expect((await ok.chat!({ messages: msg, spec: spec("deepseek/deepseek-v4-flash-0731") } as never)).text).toBe("Hej!");
  // a plain empty reply with NO reasoning is not this defect and stays as it was
  const plain = openrouterAdapter({ apiKey: "k", fetch: resp({ content: "" }, 1) });
  expect((await plain.chat!({ messages: msg, spec: spec("openai/gpt-6.1-sol") } as never)).text).toBe("");
});
