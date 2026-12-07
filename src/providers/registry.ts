// Default provider registry — the live adapters wired when AiConfig.providers is
// absent. A bare createAI() makes real calls (keys from env). fal stays a stub
// until F5.3 ships the real fal.ai image adapter.
import { anthropicAdapter } from "./anthropic.js";
import { openaiAdapter } from "./openai.js";
import { geminiAdapter } from "./gemini.js";
import { deepinfraAdapter } from "./deepinfra.js";
import { openrouterAdapter } from "./openrouter.js";
import { requestyAdapter } from "./requesty.js";
import { deepseekAdapter } from "./deepseek.js";
import { mistralAdapter } from "./mistral.js";
import { elevenlabsAdapter } from "./elevenlabs.js";
import { azureAdapter } from "./azure.js";
import { vertexAdapter } from "./vertex.js";
import { deeplAdapter } from "./deepl.js";
import { typesafeAdapter } from "./typesafe.js";
import { microsoftDecisionAdapter } from "./microsoft-decision.js";
import { falAdapter } from "./fal.js";
import { bflAdapter } from "./bfl.js";
import { recraftAdapter } from "./recraft.js";
import { googleTtsAdapter } from "./google.js";
import { localAdapter } from "./local.js";
import { emblaAdapter } from "./embla.js";
import type { ProviderAdapter } from "../types.js";

export const defaultProviders: Record<string, ProviderAdapter> = {
  anthropic: anthropicAdapter(),
  openai: openaiAdapter(),
  gemini: geminiAdapter(),
  deepinfra: deepinfraAdapter(),
  openrouter: openrouterAdapter(),
  requesty: requestyAdapter(),
  deepseek: deepseekAdapter(),
  mistral: mistralAdapter(),
  elevenlabs: elevenlabsAdapter(),
  azure: azureAdapter(),
  vertex: vertexAdapter(),
  // F106 — Google Cloud Text-to-Speech (EU endpoint). Only via override:{ provider:"google" }; never a default.
  google: googleTtsAdapter(),
  deepl: deeplAdapter(),
  typesafe: typesafeAdapter(),
  "microsoft-decision": microsoftDecisionAdapter(),
  fal: falAdapter(),
  bfl: bflAdapter(),
  recraft: recraftAdapter(),
  // F095 — embeddings on our own machines (Ollama), $0. Only via override; never a default.
  local: localAdapter(),
  // F110 — Embla 1.1 on this machine (embla-metal, 127.0.0.1:8080), $0. Only via override; never a default.
  embla: emblaAdapter(),
};
