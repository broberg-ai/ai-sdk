// F018.1 — thin REST client for the "Model Selection" narrative KB in Trail.
//
// The KB holds the WHY layer of model choice (rules of thumb, provider quirks) — never prices:
// numbers stay in inventory.json (F017) and the advisor never lets a Trail sentence override one.
//
// Mechanics (Trail, 2026-12-01, measured live on trail build c3350df): the key is a scope-«agent»
// key bound to ONE brain. It works on the ENGINE host, not app.trailmem.com (401 there), and it
// carries its own tenant — so NO X-Trail-Tenant header. A wiki page needs full frontmatter
// (title, type, tags, date, sources) like every Neuron; the engine adds claim anchors on write, so
// a read-back is equal in text but not byte-for-byte.
import { env } from "../env.js";

/** Where the engine lives. Override with TRAIL_ENGINE_URL; one source for the default. */
export const TRAIL_ENGINE_URL = "https://engine.trailmem.com";
/** The «Model Selection» brain (broberg-ai tenant). Override with TRAIL_KB_ID. */
export const TRAIL_MODEL_SELECTION_KB_ID = "ac5a2436-c0a6-497f-a928-b63e2e114984";

export type TrailWikiCommand = "create" | "str_replace" | "append";

export interface TrailWikiWrite {
  command: TrailWikiCommand;
  /** e.g. `/neurons/heuristics/medium-is-premium.md` — concepts under /neurons/concepts/, rules of thumb under /neurons/heuristics/. */
  path: string;
  title: string;
  content: string;
  tags?: string[];
  /** str_replace only. */
  oldStr?: string;
}

export interface TrailKbConfig {
  apiKey?: string;
  baseUrl?: string;
  kbId?: string;
  fetch?: typeof fetch;
}

export interface TrailChatResult {
  /** The engine's answer, verbatim. */
  answer: string;
  raw: unknown;
}

export function trailKbClient(config: TrailKbConfig = {}) {
  const fetchImpl = config.fetch ?? fetch;
  const baseUrl = (config.baseUrl ?? env().TRAIL_ENGINE_URL ?? TRAIL_ENGINE_URL).replace(/\/$/, "");
  const kbId = config.kbId ?? env().TRAIL_KB_ID ?? TRAIL_MODEL_SELECTION_KB_ID;

  function headers(): Record<string, string> {
    const key = config.apiKey ?? env().TRAIL_API_KEY;
    if (!key) throw new Error("trail-kb: TRAIL_API_KEY is not set (vault secret «TRAIL_API_KEY», project ai-sdk)");
    return { "content-type": "application/json", authorization: `Bearer ${key}` };
  }

  async function post(path: string, body: unknown): Promise<unknown> {
    const res = await fetchImpl(`${baseUrl}${path}`, { method: "POST", headers: headers(), body: JSON.stringify(body) });
    const text = await res.text().catch(() => "");
    if (!res.ok) throw new Error(`trail-kb ${path} ${res.status}: ${text.slice(0, 300)}`);
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  return {
    /** Write (or append to / edit) one page in the KB. */
    wikiWrite(w: TrailWikiWrite): Promise<unknown> {
      const body: Record<string, unknown> = { command: w.command, path: w.path, title: w.title, content: w.content };
      if (w.tags) body.tags = w.tags;
      if (w.oldStr !== undefined) body.old_str = w.oldStr;
      return post(`/api/v1/knowledge-bases/${kbId}/wiki-write`, body);
    },
    /** Ask the KB (RAG). The key is bound to this one brain; any other KB answers 403. */
    async chat(message: string): Promise<TrailChatResult> {
      const raw = await post(`/api/v1/chat`, { message, knowledgeBaseId: kbId });
      const r = raw as { answer?: string; message?: string; text?: string; response?: string };
      const answer = typeof raw === "string" ? raw : (r.answer ?? r.message ?? r.text ?? r.response ?? "");
      return { answer, raw };
    },
  };
}
