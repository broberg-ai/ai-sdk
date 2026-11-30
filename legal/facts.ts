// ProductFacts for @broberg/ai-sdk (init.6). Shape = ProductFacts from @broberg/legal
// (not imported: this package takes no dependency on it). Only facts that are TRUE today.
//
// @broberg/ai-sdk is an npm library that runs inside the CONSUMER's own process. It has no
// server, database or login of its own, so it hosts, stores and analyses nothing. The AI
// providers a call reaches are chosen by the consumer per call (`override`, tier, fallback)
// and are the consumer's sub-processors, declared in the consumer's own ProductFacts —
// listing them here would promise a vendor relationship this package does not have.
//
// Checked 2026-11-30: no Dockerfile / fly.toml in the repo (no hosting); the cost sinks
// (sqlite, upmetrics, discord) carry Usage only — no prompt or response text.
export const FACTS = {
  id: "ai-sdk",
  name: "@broberg/ai-sdk",
  hosting: [] as { what: string; where: string }[],
  dataCategories: [] as string[],
  subprocessors: [] as { name: string; purpose: string; location: string; transfer: string }[],
  conversationAnalysis: false,
  healthData: false,
};
