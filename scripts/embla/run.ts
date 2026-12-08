// F027.2 — run the Embla test pack against the LOCAL Embla server on this Mac and grade every answer.
// Usage: bun scripts/embla/run.ts [--only K3] [--pack docs/embla/proevepakke-v2.json] [--out docs/embla/results/<date>.json]
// Only localhost is called; no task data leaves the machine. Exits 0 even when tasks fail —
// a failed task is a result, not a crash.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createAI } from "../../src/index";
import { grade, type Checks, type Verdict } from "./grade";

// The one place the endpoint is named. Loopback only: the server has no auth (embla-metal README).
const EMBLA_URL = process.env.EMBLA_URL ?? "http://127.0.0.1:8080/v1";
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(EMBLA_URL)) {
  console.error(`Refusing non-local EMBLA_URL (${EMBLA_URL}): the trial must stay on this machine.`);
  process.exit(2);
}
const MODEL = "Embla1-1-4bit";
const MAX_TOKENS = 2048; // thinking eats 3–4× the answer; below ~1000 answers come back empty

type Task = { id: string; category: string; source: string; prompt: string; checks: Checks };
type Result = { id: string; category: string; source: string; verdict: Verdict; passed: string[]; failed: string[]; answer: string; reasoning: string; tokens: number | null; route?: string; region?: string | null; seconds: number; error?: string };

const args = process.argv.slice(2);
const only = args.includes("--only") ? args[args.indexOf("--only") + 1] : null;
const date = new Date().toISOString().slice(0, 10);
const out = args.includes("--out") ? args[args.indexOf("--out") + 1]! : `docs/embla/results/${date}.json`;

const packPath = args.includes("--pack") ? args[args.indexOf("--pack") + 1]! : "docs/embla/proevepakke.json";
const pack = JSON.parse(readFileSync(packPath, "utf8")) as { tasks: Task[] };
const tasks = pack.tasks.filter((t) => !only || t.category === only);

// Through @broberg/ai-sdk's embla provider (0.87.1+), which reads the same EMBLA_URL. costSink null:
// the trial records nothing anywhere else — no row, no telemetry, nothing leaves this machine.
const ai = createAI({ agentName: "ai-sdk-embla-trial", costSink: null });

async function ask(prompt: string) {
  const r = await ai.chat({ prompt, maxTokens: MAX_TOKENS, temperature: 0, override: { provider: "embla", model: MODEL } });
  return { answer: r.text, reasoning: r.reasoning ?? "", tokens: r.usage.outputTokens ?? null, route: `${r.usage.provider}/${r.usage.model}`, region: r.usage.region ?? null };
}

const results: Result[] = [];
for (const t of tasks) {
  const started = performance.now();
  try {
    const r = await ask(t.prompt);
    const g = grade(r.answer, t.checks);
    results.push({ id: t.id, category: t.category, source: t.source, ...g, ...r, seconds: +((performance.now() - started) / 1000).toFixed(1) });
  } catch (e) {
    results.push({ id: t.id, category: t.category, source: t.source, verdict: "tomt", passed: [], failed: ["kald fejlede"], answer: "", reasoning: "", tokens: null, seconds: +((performance.now() - started) / 1000).toFixed(1), error: String(e) });
  }
  const last = results.at(-1)!;
  console.log(`${last.id.padEnd(7)} ${last.verdict.padEnd(8)} ${last.failed.join("; ")}`);
}

const tally = (rs: Result[]) => Object.fromEntries((["bestod", "delvist", "faldt", "tomt"] as const).map((v) => [v, rs.filter((r) => r.verdict === v).length]));
const byCategory = Object.fromEntries([...new Set(results.map((r) => r.category))].map((c) => [c, tally(results.filter((r) => r.category === c))]));
const summary = { model: MODEL, endpoint: EMBLA_URL, date, total: results.length, ...tally(results), byCategory };

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify({ summary, results }, null, 1));
console.log(`\n${JSON.stringify(summary)}\nSaved: ${out}`);
