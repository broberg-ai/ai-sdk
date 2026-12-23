import { expect, test, afterEach } from "bun:test";
import { existsSync, unlinkSync } from "node:fs";
import { BudgetGuard, BudgetExceededError, BudgetStoreError } from "./budget.js";
import { sqliteBudgetStore } from "./budget-store.js";
import { createAI as realCreateAI } from "../client.js";
import { stubProviders } from "../providers/stub.js";
const createAI = (cfg: Parameters<typeof realCreateAI>[0] = {}) =>
  realCreateAI({ providers: stubProviders, ...cfg });

test("per-call ceiling: a single call over the limit throws", async () => {
  const g = new BudgetGuard({ perCallUsd: 0.001 });
  await expect(g.check(0.002)).rejects.toThrow(BudgetExceededError);
  await expect(g.check(0.0005)).resolves.toBeUndefined();
});

test("rolling ceiling accumulates: 3rd call over the limit throws, first two pass", async () => {
  const g = new BudgetGuard({ rollingUsd: 0.005 });
  await g.check(0.002);
  await g.record(0.002);
  await g.check(0.002);
  await g.record(0.002); // spent 0.004
  expect(await g.totalSpent()).toBeCloseTo(0.004, 9);
  await expect(g.check(0.002)).rejects.toThrow(BudgetExceededError); // 0.004 + 0.002 > 0.005
});

test("BudgetExceededError carries kind/limit/spent/requested", async () => {
  const g = new BudgetGuard({ rollingUsd: 0.005 });
  await g.record(0.004);
  try {
    await g.check(0.002);
    throw new Error("should have thrown");
  } catch (e) {
    expect(e).toBeInstanceOf(BudgetExceededError);
    const err = e as BudgetExceededError;
    expect(err.kind).toBe("rolling");
    expect(err.limit).toBe(0.005);
    expect(err.spent).toBeCloseTo(0.004, 9);
    expect(err.requested).toBe(0.002);
  }
});

const BUDGET_DB = "/tmp/ai-sdk-budget-test.db";
afterEach(() => {
  for (const f of [BUDGET_DB, `${BUDGET_DB}-wal`, `${BUDGET_DB}-shm`]) if (existsSync(f)) unlinkSync(f);
});

test("sqliteBudgetStore persists the rolling total across guard instances (survives 'restart')", async () => {
  for (const f of [BUDGET_DB, `${BUDGET_DB}-wal`, `${BUDGET_DB}-shm`]) if (existsSync(f)) unlinkSync(f);
  // First "process": spend 0.004 against a $0.005 rolling ceiling.
  const g1 = new BudgetGuard({ rollingUsd: 0.005, store: sqliteBudgetStore({ dbPath: BUDGET_DB }) });
  await g1.check(0.004);
  await g1.record(0.004);

  // Second "process" (new guard, same file) — sees the prior spend, blocks the next 0.002.
  const g2 = new BudgetGuard({ rollingUsd: 0.005, store: sqliteBudgetStore({ dbPath: BUDGET_DB }) });
  expect(await g2.totalSpent()).toBeCloseTo(0.004, 9);
  await expect(g2.check(0.002)).rejects.toThrow(BudgetExceededError);
});

test("no budget config → no guard (calls run freely)", async () => {
  const ai = createAI();
  const res = await ai.chat({ prompt: "no guard here" });
  expect(res.text).toContain("no guard here");
});

test("client blocks a call whose pre-flight estimate exceeds the per-call ceiling", async () => {
  // F030: default chat tier = mistral-large-latest ($0.5/$1.5 per 1M). A ~512-output
  // estimate costs ~$0.0008, well over a $0.0001 ceiling → throws before the adapter runs.
  const ai = createAI({ budget: { perCallUsd: 0.0001 } });
  await expect(ai.chat({ prompt: "x".repeat(400) })).rejects.toThrow(BudgetExceededError);
});

test("client allows a call within a generous per-call ceiling", async () => {
  const ai = createAI({ budget: { perCallUsd: 1.0 } });
  const res = await ai.chat({ prompt: "cheap enough" });
  expect(res.text).toContain("cheap enough");
});

// createAI used to drop `budget.store` (zod strips unknown keys), so the ceiling was
// in-memory whatever the caller passed. These go through createAI on purpose.
class SpentStore {
  constructor(public spent: number) {}
  getSpent() { return this.spent; }
  addSpent(usd: number) { this.spent += usd; }
}

test("createAI honours budget.store: an exhausted store blocks the call", async () => {
  const ai = createAI({ budget: { rollingUsd: 1, store: new SpentStore(999) } });
  await expect(ai.chat({ prompt: "hi" })).rejects.toThrow(BudgetExceededError);
});

test("createAI honours budget.store: a new client on the same sqlite file sees earlier spend", async () => {
  await sqliteBudgetStore({ dbPath: BUDGET_DB }).addSpent(999);
  const ai = createAI({ budget: { rollingUsd: 1, store: sqliteBudgetStore({ dbPath: BUDGET_DB }) } });
  await expect(ai.chat({ prompt: "hi" })).rejects.toThrow(BudgetExceededError);
});

test("createAI rejects a budget.store that is not a store", () => {
  expect(() => createAI({ budget: { rollingUsd: 1, store: {} as never } })).toThrow(/budget\.store must have/);
});

test("a store that fails AFTER a successful call never sends the data to a fallback route", async () => {
  const called: string[] = [];
  const usage = (model: string) => ({
    provider: "x", model, transport: "http" as const, inputTokens: 1, outputTokens: 1,
    cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0.001, latencyMs: 0, capability: "chat" as const, ts: "",
  });
  const adapter = {
    name: "x",
    async chat(req: { spec: { model: string } }) {
      called.push(req.spec.model);
      return { text: "ok", usage: usage(req.spec.model) };
    },
    async *chatStream(req: { spec: { model: string } }) {
      called.push(req.spec.model);
      yield { type: "usage" as const, costUsd: 0.001, model: req.spec.model, usage: usage(req.spec.model) };
      yield { type: "finish" as const, reason: "stop" as const };
    },
  };
  const booked: string[] = [];
  const ai = realCreateAI({
    providers: { x: adapter as never },
    costSink: { record: (u) => void booked.push(u.model) },
    budget: { rollingUsd: 1, store: { getSpent: () => 0, addSpent: () => { throw new Error("disk full"); } } },
  });
  const input = {
    prompt: "hi",
    override: { provider: "x", model: "first", transport: "http" as const },
    fallback: [{ provider: "x", model: "second", transport: "http" as const }],
  };
  await expect(ai.chat(input)).rejects.toThrow(BudgetStoreError);
  const events = [];
  for await (const e of ai.chatStream(input)) events.push(e);
  expect(events.at(-1)).toMatchObject({ type: "error", message: expect.stringContaining("disk full") });
  expect(called).toEqual(["first", "first"]);
  expect(booked).toEqual(["first", "first"]); // the money was spent, so the sink still hears it
});
