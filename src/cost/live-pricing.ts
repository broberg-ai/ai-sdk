// F107.1 — Gemini Live API token prices on Vertex AI, per 1M tokens, by modality.
// Read from cloud.google.com/vertex-ai/generative-ai/pricing itself on 2026-12-03 (curl of the page, rows quoted):
//   «Gemini 2.5 Flash Live API — Input text $0.50, Input (video, image) $3.00, Audio Input $3.00, Text output $2.00,
//     1M output audio tokens $12.00»;  «Gemini 3.8 Live API — Input: text $0.75, video/image $1.00, Audio $3.00,
//     Output: text $4.50, Output: audio $12.00».
// BILLING RULE from the same page: per TURN you pay for every token in the session context window, which grows
// turn by turn. Vertex's per-turn usageMetadata already reports that accumulated count, so the cost is the SUM of
// the per-turn usage — a long session costs more per turn than a short one.
export const LIVE_PRICING_CHECKED_AT = "2026-12-03";
export const LIVE_PRICING_SOURCE = "cloud.google.com/vertex-ai/generative-ai/pricing (read 2026-12-03)";

export interface LiveRates {
  inText: number;
  inAudio: number;
  inImage: number;
  outText: number;
  outAudio: number;
}

export const LIVE_PRICING: Record<string, LiveRates> = {
  "gemini-live-2.5-flash-native-audio": { inText: 0.5, inAudio: 3.0, inImage: 3.0, outText: 2.0, outAudio: 12.0 },
  "gemini-3.8-live": { inText: 0.75, inAudio: 3.0, inImage: 1.0, outText: 4.5, outAudio: 12.0 },
};

export interface ModalityCount {
  modality?: string;
  tokenCount?: number;
}

/** USD for one turn's usageMetadata. Returns undefined when the model has no price row — never a silent 0. */
export function liveTurnCost(
  model: string,
  prompt: ModalityCount[] | undefined,
  candidates: ModalityCount[] | undefined,
): number | undefined {
  const r = LIVE_PRICING[model];
  if (!r) return undefined;
  const rate = (m: string | undefined, out: boolean) => {
    const k = (m ?? "TEXT").toUpperCase();
    if (k === "AUDIO") return out ? r.outAudio : r.inAudio;
    if (k === "IMAGE" || k === "VIDEO") return out ? r.outText : r.inImage;
    return out ? r.outText : r.inText;
  };
  let usd = 0;
  for (const p of prompt ?? []) usd += ((p.tokenCount ?? 0) / 1e6) * rate(p.modality, false);
  for (const c of candidates ?? []) usd += ((c.tokenCount ?? 0) / 1e6) * rate(c.modality, true);
  return usd;
}
