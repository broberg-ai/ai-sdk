import { expect, test } from "bun:test";
import { getPrice } from "./pricing.js";
import { computeCost } from "./usage.js";
import { DEFAULT_TIER_MAP } from "../routing/tier-map.js";

test("pricing covers every model in DEFAULT_TIER_MAP", () => {
  for (const spec of Object.values(DEFAULT_TIER_MAP)) {
    expect(getPrice(spec.provider, spec.model)).toBeDefined();
  }
});

test("MiniMax M2.7 is priced via openrouter (catalogue rate, re-read 2026-11-28)", () => {
  // F099.1: rose from $0.3/$1.2 — found by /model-research 2026-11-28.
  expect(getPrice("openrouter", "minimax/minimax-m2.7")).toMatchObject({ inputPer1M: 0.6, outputPer1M: 1.8 });
});

test("DeepSeek V4 is priced via openrouter (catalogue rate, re-read 2026-11-28)", () => {
  // CN-hosted, non-GDPR — but a strong cheap route post-15-Jun. Must not log $0.
  expect(getPrice("openrouter", "deepseek/deepseek-v4-pro")).toBeDefined();
  expect(computeCost("openrouter", "deepseek/deepseek-v4-pro", 1_000_000, 1_000_000)).toBeCloseTo(
    2.38545, // 2026-12-11 OpenRouter live: $0.87725 in + $1.5082 out (was 1.96963 on 2026-11-28)
    6,
  );
  // F067.7: flash rose from $0.028/$0.056 (re-read 2026-10-20).
  expect(getPrice("openrouter", "deepseek/deepseek-v4-flash")).toMatchObject({ inputPer1M: 0.09, outputPer1M: 0.18 });
});

test("gemini-direct is priced under provider 'gemini' (not 'google')", () => {
  // The gemini adapter stamps usage.provider = "gemini"; the pricing key must
  // match or every gemini-direct call silently logs $0. Regression: was keyed
  // "google:" → getPrice("gemini", …) missed → cost under-counted.
  expect(getPrice("gemini", "gemini-2.5-flash")).toBeDefined();
  expect(computeCost("gemini", "gemini-2.5-flash", 1000, 500)).toBeCloseTo(0.00155, 9);
});

test("computeCost — sonnet 1M in + 1M out = $18.00", () => {
  expect(computeCost("anthropic", "claude-sonnet-4-6", 1_000_000, 1_000_000)).toBeCloseTo(
    18.0,
    6,
  );
});

test("computeCost — haiku 1000 in + 500 out = $0.0035", () => {
  // Was $0.0028, pinned against a table row that was WRONG: $0.80/$4.00 where
  // Anthropic publishes $1.00/$5.00 (F048). The test did its job — it pinned the
  // behaviour — and pinned an error, which is what a test does when the value it
  // guards was never checked against the source. 1000×$1 + 500×$5 per 1M = $0.0035.
  expect(computeCost("anthropic", "claude-haiku-4-5", 1000, 500)).toBeCloseTo(0.0035, 9);
});

test("computeCost — a DATED snapshot prices as its base model", () => {
  // The id upmetrics actually sent, 19,456 times. getPrice has handled this since F012;
  // the exported catalogue had not, which is the other half of F048.
  expect(computeCost("anthropic", "claude-haiku-4-5-20251001", 1000, 500)).toBeCloseTo(0.0035, 9);
});

test("computeCost — gpt-4o-mini 2000 in + 1000 out = $0.0009", () => {
  expect(computeCost("openai", "gpt-4o-mini", 2000, 1000)).toBeCloseTo(0.0009, 9);
});

test("computeCost — embedding 1M input = $0.02 (no output)", () => {
  expect(computeCost("openai", "text-embedding-3-small", 1_000_000, 0)).toBeCloseTo(0.02, 6);
});

test("computeCost — anthropic cache-read priced below input rate", () => {
  // sonnet: 1M cache-read tokens @ 0.3/1M = $0.30 (vs $3.00 at input rate)
  expect(computeCost("anthropic", "claude-sonnet-4-6", 0, 0, 1_000_000, 0)).toBeCloseTo(0.3, 6);
});

test("computeCost returns 0 for an unknown model (never throws)", () => {
  expect(computeCost("acme", "does-not-exist", 1000, 1000)).toBe(0);
});

test("every pricing entry carries a version", () => {
  const spec = DEFAULT_TIER_MAP.smart;
  expect(getPrice(spec.provider, spec.model)?.version).toBeString();
});

test("Mistral Large 4 is priced at its new LIST price, Large 3 unchanged (F074.1, F085.1)", () => {
  // 2026-10-08 the list was $1.36/$4.18 with a 50% preview sale we did not book. Mistral News
  // 2026-10-29: "Starting today, Mistral Large 4 is priced at $0.70 / $0.07 cached / $2.10" —
  // that is now the list price, so it is booked.
  for (const id of ["mistral-large-4", "mistral-large-4-0"]) {
    expect(computeCost("mistral", id, 1_000_000, 1_000_000)).toBeCloseTo(2.8, 9);
    expect(getPrice("mistral", id)?.cacheReadPer1M).toBe(0.07);
  }
  // F085.2 — `-latest` moved to Large 4 on 2026-11-12 (measured on /v1/models 2026-11-29);
  // the dated Large 3 id keeps its price.
  expect(computeCost("mistral", "mistral-large-latest", 1_000_000, 1_000_000)).toBeCloseTo(2.8, 9);
  expect(getPrice("mistral", "mistral-large-latest")?.cacheReadPer1M).toBe(0.07);
  expect(computeCost("mistral", "mistral-large-2512", 1_000_000, 1_000_000)).toBeCloseTo(2.0, 9);
});

test("every model Anthropic lists for our key is priced (F075, list read 2026-10-08)", () => {
  const listed = [
    "claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-1", "claude-opus-5",
    "claude-sonnet-5", "claude-fable-5", "claude-opus-4-8", "claude-opus-4-7", "claude-sonnet-4-6",
    "claude-opus-4-6", "claude-opus-4-5-20251101", "claude-haiku-4-5-20251001", "claude-sonnet-4-5-20250929",
  ];
  expect(listed.filter((m) => !getPrice("anthropic", m))).toEqual([]);
});

test("cache-read is not 0.1x everywhere: Opus/Sonnet 5.5 at 0.05x, Fable 5.1 at 0.025x (F075)", () => {
  expect(getPrice("anthropic", "claude-opus-5-5")?.cacheReadPer1M).toBe(0.2);
  expect(getPrice("anthropic", "claude-sonnet-5-5")?.cacheReadPer1M).toBe(0.1);
  expect(getPrice("anthropic", "claude-fable-5-1")?.cacheReadPer1M).toBe(0.25);
});

test("claude-fable-5-2 is priced, not booked $0 (F099.1, provider list price read 2026-11-28)", () => {
  expect(getPrice("anthropic", "claude-fable-5-2")).toMatchObject({ inputPer1M: 8, outputPer1M: 40, cacheReadPer1M: 0.2 });
  expect(computeCost("anthropic", "claude-fable-5-2", 1_000_000, 1_000_000)).toBeCloseTo(48, 9);
});

test("the four OpenRouter rows that drifted carry the 2026-11-28 catalogue prices (F099.1)", () => {
  const p = (m: string) => getPrice("openrouter", m);
  expect([p("minimax/minimax-m2.7")?.inputPer1M, p("minimax/minimax-m2.7")?.outputPer1M]).toEqual([0.6, 1.8]);
  expect([p("deepseek/deepseek-v4-pro")?.inputPer1M, p("deepseek/deepseek-v4-pro")?.outputPer1M]).toEqual([0.87725, 1.5082]); // v4-pro re-read 2026-12-11 (upmetrics price_drift); the other rows are the 2026-11-28 snapshot
  expect([p("deepseek/deepseek-v4-flash-0731")?.inputPer1M, p("deepseek/deepseek-v4-flash-0731")?.outputPer1M]).toEqual([0.0456, 0.3]);
  expect([p("deepseek/deepseek-v4-flash")?.inputPer1M, p("deepseek/deepseek-v4-flash")?.outputPer1M]).toEqual([0.09, 0.18]);
});

test("Haiku 5.5 is priced by prompt length: 5x above 100k tokens (F075)", () => {
  // 50k in + 1k out at $0.10/$0.50 = 0.005 + 0.0005
  expect(computeCost("anthropic", "claude-haiku-5-5", 50_000, 1_000)).toBeCloseTo(0.0055, 12);
  // 150k in + 1k out at $0.50/$2.50 = 0.075 + 0.0025
  expect(computeCost("anthropic", "claude-haiku-5-5", 150_000, 1_000)).toBeCloseTo(0.0775, 12);
  // Cached parts count toward the prompt: 60k fresh + 60k cache-read crosses the line.
  expect(computeCost("anthropic", "claude-haiku-5-5", 60_000, 0, 60_000)).toBeCloseTo(0.03 + 0.003, 12);
  // Exactly at the line is still the low tier ("over 100,000").
  expect(computeCost("anthropic", "claude-haiku-5-5", 100_000, 0)).toBeCloseTo(0.01, 12);
});

test("Mistral Small 4 (the fast/cheap tiers) is $0.15/$0.60, not Small 3's $0.10/$0.30 (F076.1)", () => {
  for (const id of ["mistral-small-latest", "mistral-small-2603"]) {
    const p = getPrice("mistral", id);
    expect({ in: p?.inputPer1M, cache: p?.cacheReadPer1M, out: p?.outputPer1M }).toEqual({ in: 0.15, cache: 0.015, out: 0.6 });
  }
  for (const tier of ["fast", "cheap"] as const) {
    const spec = DEFAULT_TIER_MAP[tier];
    expect(computeCost(spec.provider, spec.model, 1_000_000, 1_000_000)).toBeCloseTo(0.75, 9);
  }
});

test("Z.ai GLM 5.3 via Mistral is priced from Mistral's 2026-10-30 mail, all three ids (F085.4)", () => {
  for (const id of ["zai-glm-5-3", "zai-glm-5", "zai-glm-latest"]) {
    expect(computeCost("mistral", id, 1_000_000, 1_000_000)).toBeCloseTo(5.8, 9);
    expect(getPrice("mistral", id)?.cacheReadPer1M).toBe(0.14);
  }
});

test("F117 Mistral 5 is priced at Mistral's official preview prices (2026-12-17), ids and aliases alike", () => {
  for (const m of ["mistral-5-flash", "mistral-5-0-flash"]) {
    expect(computeCost("mistral", m, 1_000_000, 1_000_000)).toBeCloseTo(0.81, 6);
  }
  for (const m of ["mistral-5-nano", "mistral-5-0-nano"]) {
    expect(computeCost("mistral", m, 1_000_000, 1_000_000)).toBeCloseTo(0.405, 6);
  }
});
