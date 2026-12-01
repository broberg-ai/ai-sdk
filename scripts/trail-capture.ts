// F018.4 — write ONE new model-selection lesson to the «Model Selection» Trail KB.
//   bun run scripts/trail-capture.ts --kind heuristic|concept --title "…" --body "…" \
//        --source "<where measured/read>" [--source …] [--tags a,b] [--date YYYY-MM-DD] [--dry-run]
// Lessons are narrative and DATED («measured 2026-…»), never a price row — numbers live in inventory.json.
import { trailKbClient } from "../src/catalogue/trail-kb.ts";
import { buildLesson, type LessonKind } from "../src/catalogue/trail-lesson.ts";

const args = process.argv.slice(2);
function flag(name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}
const sources = args.flatMap((a, i) => (a === "--source" ? [args[i + 1] ?? ""] : [])).filter(Boolean);
const kind = flag("kind") as LessonKind | undefined;
if (kind !== "concept" && kind !== "heuristic") {
  console.error("trail-capture: --kind must be concept or heuristic");
  process.exit(2);
}
try {
  const page = buildLesson({
    kind,
    title: flag("title") ?? "",
    body: flag("body") ?? "",
    tags: (flag("tags") ?? "model-selection").split(",").map((t) => t.trim()).filter(Boolean),
    sources,
    date: flag("date") ?? new Date().toISOString().slice(0, 10),
  });
  if (args.includes("--dry-run")) {
    console.log(page.path + "\n" + page.content);
  } else {
    const r = (await trailKbClient().wikiWrite({ command: "create", path: page.path, title: page.title, content: page.content, tags: page.tags })) as { ok?: boolean; filename?: string };
    console.log(r.ok ? `written: ${r.filename}` : JSON.stringify(r));
  }
} catch (e) {
  console.error(`trail-capture: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
