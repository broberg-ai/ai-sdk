// F027.2 — machine grading of one Embla answer against the checks in docs/embla/proevepakke.json.
// Verdicts: bestod (all checks met) · delvist (some met) · faldt (none met) · tomt (no answer at all).
// An empty answer is never a pass, whatever the checks say.

export type Checks = {
  danish?: boolean;
  maxWords?: number;
  maxLines?: number;
  mustInclude?: string[][];
  mustNotInclude?: string[];
  exact?: string;
  alsoAccept?: string[];
  json?: { equals?: Record<string, unknown>; keys?: string[]; length?: number };
};

export type Verdict = "bestod" | "delvist" | "faldt" | "tomt";
export type Grade = { verdict: Verdict; passed: string[]; failed: string[] };

const DA = ["og", "at", "det", "er", "en", "til", "på", "med", "ikke", "der", "som", "for", "har", "kan", "den", "af", "vi", "du", "så", "nu", "ved", "blev", "skal", "eller", "fra"];
const EN = ["the", "and", "is", "are", "to", "of", "with", "not", "this", "that", "for", "has", "can", "was", "it", "be", "will", "from", "you", "we"];

/** Rough language check: Danish markers must outnumber English ones. */
export function isDanish(text: string): boolean {
  const words = text.toLowerCase().match(/[a-zæøå]+/g) ?? [];
  const da = words.filter((w) => DA.includes(w)).length + (/[æøå]/i.test(text) ? 2 : 0);
  const en = words.filter((w) => EN.includes(w)).length;
  return da > en;
}

/** Pull the first JSON value out of an answer (tolerates ```json fences and leading prose). */
export function extractJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = (fenced ? fenced[1] : text).trim();
  const start = body.search(/[[{]/);
  if (start < 0) throw new Error("no JSON");
  for (let end = body.length; end > start; end--) {
    const slice = body.slice(start, end).trim();
    if (!/[\]}]$/.test(slice)) continue;
    try {
      return JSON.parse(slice);
    } catch {
      // try a shorter slice
    }
  }
  throw new Error("invalid JSON");
}

function at(value: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((v, k) => (v != null && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined), value);
}

const norm = (s: string) => s.toLowerCase().trim().replace(/[.!«»"']/g, "").trim();

export function grade(answer: string, checks: Checks): Grade {
  const text = answer.trim();
  if (!text) return { verdict: "tomt", passed: [], failed: ["tomt svar"] };
  const passed: string[] = [];
  const failed: string[] = [];
  const check = (name: string, ok: boolean) => (ok ? passed : failed).push(name);
  const lower = text.toLowerCase();

  if (checks.danish) check("dansk", isDanish(text));
  if (checks.maxWords != null) check(`højst ${checks.maxWords} ord`, (text.match(/\S+/g) ?? []).length <= checks.maxWords);
  if (checks.maxLines != null) check(`højst ${checks.maxLines} linjer`, text.split("\n").filter((l) => l.trim()).length <= checks.maxLines);
  for (const group of checks.mustInclude ?? []) check(`indeholder ${group.join("/")}`, group.some((w) => lower.includes(w.toLowerCase())));
  for (const w of checks.mustNotInclude ?? []) check(`uden «${w}»`, !lower.includes(w.toLowerCase()));
  if (checks.exact != null) {
    const ok = [checks.exact, ...(checks.alsoAccept ?? [])].some((e) => norm(text) === norm(e));
    check(`præcis «${checks.exact}»`, ok);
  }
  if (checks.json) {
    let parsed: unknown;
    try {
      parsed = extractJson(text);
      check("gyldig JSON", true);
    } catch {
      check("gyldig JSON", false);
    }
    if (parsed !== undefined) {
      for (const [path, want] of Object.entries(checks.json.equals ?? {})) {
        check(`${path} = ${JSON.stringify(want)}`, JSON.stringify(at(parsed, path)) === JSON.stringify(want));
      }
      for (const key of checks.json.keys ?? []) check(`har ${key}`, at(parsed, key) !== undefined);
      if (checks.json.length != null) check(`${checks.json.length} elementer`, Array.isArray(parsed) && parsed.length === checks.json.length);
    }
  }

  const verdict: Verdict = failed.length === 0 ? "bestod" : passed.length === 0 ? "faldt" : "delvist";
  return { verdict, passed, failed };
}
