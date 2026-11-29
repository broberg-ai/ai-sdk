// Transcribe capability. No tier in the tier map (provider-specific, like image)
// — defaults to OpenAI Whisper, overridable per call. Synergy: cctalk Danish
// dictation. costUsd is 0 for v1 (Whisper is priced per minute, not per token).
import type { TierSpec, TranscribeResult, TranscriptCorrection } from "../types.js";

export const DEFAULT_TRANSCRIBE_SPEC: TierSpec = {
  provider: "openai",
  model: "whisper-1",
  transport: "http",
};

/** Fetch a URL to raw bytes; pass through bytes unchanged. */
export async function resolveAudio(
  audio: string | Uint8Array,
  fetchImpl: typeof fetch = fetch,
): Promise<Uint8Array> {
  if (typeof audio !== "string") return audio;
  if (!/^https?:\/\//.test(audio)) {
    throw new Error("transcribe: string audio must be an http(s) URL (or pass raw bytes)");
  }
  const res = await fetchImpl(audio);
  if (!res.ok) throw new Error(`transcribe: failed to fetch audio (${res.status})`);
  return new Uint8Array(await res.arrayBuffer());
}

/** F102 — apply a consumer's corrections to a transcript. Pure; the provider is not involved.
 *
 *  - WHOLE words, case-insensitive. A letter or digit (any script — æ, ø, å count) on either
 *    side means "not this word"; a hyphen does NOT, so "cardamom-agenter" is caught (F051.3's
 *    lesson: a Danish compound is exactly where jargon lives).
 *  - ONE pass, longest `from` first, so an output is never corrected again (A→B plus B→C gives
 *    B for A, not C) and "a b" beats "a".
 *  - `from` is matched literally (regex characters are escaped), never as a pattern.
 *  - The first entry wins when two list the same spelling.
 *  Returns the SAME object when nothing changed, so the result shape is untouched. */
export function applyTranscriptCorrections(result: TranscribeResult, corrections: TranscriptCorrection[] | undefined): TranscribeResult {
  if (!corrections || corrections.length === 0) return result;
  const to = new Map<string, string>();
  for (const c of corrections) {
    for (const f of Array.isArray(c.from) ? c.from : [c.from]) {
      const k = f.toLowerCase();
      if (!to.has(k)) to.set(k, c.to);
    }
  }
  const keys = [...to.keys()].sort((a, b) => b.length - a.length);
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?<![\\p{L}\\p{N}])(?:${keys.map(esc).join("|")})(?![\\p{L}\\p{N}])`, "giu");
  const counts = new Map<string, number>();
  const fix = (s: string, count: boolean): string =>
    s.replace(re, (m) => {
      const out = to.get(m.toLowerCase()) ?? m;
      if (count) counts.set(out, (counts.get(out) ?? 0) + 1);
      return out;
    });
  const text = fix(result.text, true);
  if (counts.size === 0) return result;
  const out: TranscribeResult = { ...result, text };
  if (result.segments) out.segments = result.segments.map((s) => ({ ...s, text: fix(s.text, false) }));
  if (result.words) out.words = result.words.map((w) => ({ ...w, word: fix(w.word, false) }));
  out.correctionsApplied = [...counts.entries()].map(([t, count]) => ({ to: t, count }));
  return out;
}
