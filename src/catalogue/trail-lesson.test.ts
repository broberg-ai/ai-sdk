import { describe, expect, test } from "bun:test";
import { buildLesson, slugify } from "./trail-lesson.js";

const base = { kind: "heuristic" as const, title: "Medium 3.5 is premium", body: "text", tags: ["a", "b"], sources: ["F018"], date: "2026-12-01" };

describe("trail-lesson (F018.4)", () => {
  test("heuristic → /neurons/heuristics/, concept → /neurons/concepts/, full frontmatter", () => {
    const h = buildLesson(base);
    expect(h.path).toBe("/neurons/heuristics/medium-3-5-is-premium.md");
    expect(h.content).toStartWith("---\ntitle: Medium 3.5 is premium\ntype: heuristic\ntags: [a, b]\ndate: 2026-12-01\nsources: [F018]\n---\n");
    expect(buildLesson({ ...base, kind: "concept" }).path).toStartWith("/neurons/concepts/");
  });
  test("refuses a lesson with no source, no body, a bad date or an empty slug — a lesson without a date or origin is the stale-note failure", () => {
    expect(() => buildLesson({ ...base, sources: [] })).toThrow(/source/);
    expect(() => buildLesson({ ...base, body: "  " })).toThrow(/body/);
    expect(() => buildLesson({ ...base, date: "1/12/2026" })).toThrow(/YYYY-MM-DD/);
    expect(() => slugify("!!!")).toThrow(/no letters/);
  });
});
