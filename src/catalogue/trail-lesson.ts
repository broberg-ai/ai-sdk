// F018.4 — build the wiki page for one new model-selection lesson (pure, so it is testable
// without the network). The write itself is scripts/trail-capture.ts → trail-kb client.
export type LessonKind = "concept" | "heuristic";

export interface LessonInput {
  kind: LessonKind;
  title: string;
  body: string;
  tags: string[];
  sources: string[];
  /** YYYY-MM-DD; the caller passes today's date so the page carries WHEN it was measured. */
  date: string;
}

export function slugify(title: string): string {
  const s = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
  if (!s) throw new Error("trail-lesson: the title has no letters or digits to build a path from");
  return s;
}

export function buildLesson(l: LessonInput): { path: string; title: string; content: string; tags: string[] } {
  if (!l.title.trim()) throw new Error("trail-lesson: title is required");
  if (!l.body.trim()) throw new Error("trail-lesson: body is required");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(l.date)) throw new Error("trail-lesson: date must be YYYY-MM-DD");
  if (l.sources.length === 0) throw new Error("trail-lesson: at least one source (where this was measured or read) is required");
  const dir = l.kind === "heuristic" ? "heuristics" : "concepts";
  const content =
    `---\ntitle: ${l.title}\ntype: ${l.kind}\ntags: [${l.tags.join(", ")}]\ndate: ${l.date}\nsources: [${l.sources.join(", ")}]\n---\n\n${l.body.trim()}\n`;
  return { path: `/neurons/${dir}/${slugify(l.title)}.md`, title: l.title, content, tags: l.tags };
}
