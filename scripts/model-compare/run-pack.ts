// F118 — run the fleet's Danish task pack (F111/F112) against Mistral models through ai.chat and grade every answer.
// Usage: bun scripts/model-compare/run-pack.ts <model> [<model> …] [--pack docs/embla/proevepakke-v2.json] [--out docs/model-compare/<date>.json]
// EU only: every call is Mistral (api.mistral.ai); usage.region is recorded per answer.
// Mistral 5 refuses any temperature but 1.0 (400 «temperature is controlled by reasoning_effort», 2026-12-17), so it runs without one.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createAI } from "../../src/index";
import { grade, type Checks, type Verdict } from "../embla/grade";

const args = process.argv.slice(2);
const flag = (n: string) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const packPath = flag("--pack") ?? "docs/embla/proevepakke-v2.json";
const date = new Date().toISOString().slice(0, 10);
const out = flag("--out") ?? `docs/model-compare/${date}.json`;
const models = args.filter((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1]!.startsWith("--")));
if (models.length === 0) {
  console.error("name at least one model");
  process.exit(2);
}

type Task = { id: string; category: string; prompt: string; checks: Checks };
const tasks = (JSON.parse(readFileSync(packPath, "utf8")) as { tasks: Task[] }).tasks;
const ai = createAI({ agentName: "ai-sdk-f118-model-compare", costSink: null });

const results: Record<string, unknown>[] = [];
for (const model of models) {
  for (const t of tasks) {
    const started = performance.now();
    try {
      const r = await ai.chat({ prompt: t.prompt, maxTokens: 2048, ...(model.startsWith("mistral-5") ? {} : { temperature: 0 }), override: { provider: "mistral", model } });
      const g = grade(r.text, t.checks);
      results.push({ model, id: t.id, category: t.category, ...g, answer: r.text, seconds: +((performance.now() - started) / 1000).toFixed(2), costUsd: r.usage.costUsd, outTokens: r.usage.outputTokens, region: r.usage.region });
    } catch (e) {
      results.push({ model, id: t.id, category: t.category, verdict: "tomt" as Verdict, passed: [], failed: ["kald fejlede"], answer: "", seconds: +((performance.now() - started) / 1000).toFixed(2), error: String(e).slice(0, 300) });
    }
  }
  const mine = results.filter((r) => r.model === model);
  const n = (v: string) => mine.filter((r) => r.verdict === v).length;
  const secs = mine.map((r) => r.seconds as number).sort((a, b) => a - b);
  const cost = mine.reduce((s, r) => s + ((r.costUsd as number) ?? 0), 0);
  console.log(`${model}: bestod ${n("bestod")} · delvist ${n("delvist")} · faldt ${n("faldt")} · tomt ${n("tomt")} · cost $${cost.toFixed(4)} · median ${secs[Math.floor(secs.length / 2)]} s · regions ${[...new Set(mine.map((r) => r.region))].join(",")}`);
}
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify({ date, pack: packPath, models, results }, null, 1));
console.log(`Saved: ${out}`);
