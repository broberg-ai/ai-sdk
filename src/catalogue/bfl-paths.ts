// F079.5 — BFL has no newsletter and no RSS (measured 2026-10-20: bfl.ai/rss.xml 404). Its
// public OpenAPI document on the EU host IS where FLUX 3 first showed up, so model-research
// reads the path list each run and reports paths that were not there last time.
import { LOCALLY_PINNED_HOSTS } from "../cost/default-hosts.js";

/** The EU host's OpenAPI document (public, no key). */
export const BFL_OPENAPI_URL = `${LOCALLY_PINNED_HOSTS.bfl}/openapi.json`;

/** The key under which the path list is stored in catalogue-seen.json. */
export const BFL_SEEN_KEY = "bfl:openapi-paths";

/** Every path the document lists, sorted. Throws on any failure: a fetch that did not work
 *  must never read as "no new paths". */
export async function fetchBflPaths(fetchImpl: typeof fetch = fetch): Promise<string[]> {
  const res = await fetchImpl(BFL_OPENAPI_URL);
  if (!res.ok) throw new Error(`BFL openapi.json: HTTP ${res.status}`);
  const doc = (await res.json()) as { paths?: Record<string, unknown> };
  const paths = Object.keys(doc.paths ?? {});
  if (paths.length === 0) throw new Error("BFL openapi.json: no paths in the document — the format changed");
  return paths.sort();
}

/** Paths not seen last run. With no stored list, every path is new (a first run must show
 *  what it found, not silently become the baseline). */
export function newBflPaths(current: string[], previous: string[] | undefined): string[] {
  if (!previous) return [...current];
  const before = new Set(previous);
  return current.filter((p) => !before.has(p));
}

/** The report section. A failed fetch says so — never "_None._". */
export function renderBflSection(r: { paths?: string[]; added?: string[]; error?: string }): string[] {
  if (r.error !== undefined) return [`## 🧩 BFL endpoints — Fetch failed`, `- ${r.error}`, ""];
  const added = r.added ?? [];
  return [
    `## 🧩 BFL endpoints — new since last run (${added.length})`,
    `_${r.paths?.length ?? 0} path(s) in ${BFL_OPENAPI_URL}._`,
    added.length === 0 ? "_None._" : added.map((p) => `- \`${p}\``).join("\n"),
    "",
  ];
}
