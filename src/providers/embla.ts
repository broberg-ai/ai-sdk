// F110 — Embla 1.1 (Sevren, Copenhagen, MIT) running LOCALLY under embla-metal: OpenAI-compatible /v1 on
// 127.0.0.1:8080, no key. Owner order 2026-12-07 (via buzzalert): «Bed components tilføje Embla i ai-sdk».
//
// Measured 2026-12-07 (buzzalert on M1; /v1/models confirmed by ai-sdk): one model «Embla1-1-4bit», server
// context 32 768. It THINKS before answering (`reasoning_content`, 3–4× the answer's tokens, counted in
// completion_tokens); too low a max_tokens gives an empty `content` — the shared F101 guard turns that into an
// error, and the thinking comes back separately as ChatResult.reasoning.
//
// Override only — never a tier default, never a fallback. An unreachable server is an error naming the address;
// nothing is sent anywhere else. Residency: the call never leaves the machine, but a loopback host cannot tell
// the SDK WHERE that machine is, so usage.region stays "unknown" (an `eu`-only guard refuses it, by design).
import { makeOpenAICompatibleAdapter } from "./openai-compatible.js";
import type { ChatRequest, ChatResult, ProviderAdapter } from "../types.js";
import { env } from "../env.js";

/** embla-metal's default bind. Override with config.baseUrl or env EMBLA_URL (include /v1). */
export const EMBLA_DEFAULT_URL = "http://127.0.0.1:8080/v1";
/** The one model embla-metal serves (GET /v1/models, 2026-12-07). */
export const EMBLA_MODEL = "Embla1-1-4bit";

export function emblaAdapter(config: { baseUrl?: string; fetch?: typeof fetch } = {}): ProviderAdapter {
  const baseUrl = () => (config.baseUrl ?? env().EMBLA_URL ?? EMBLA_DEFAULT_URL).replace(/\/$/, "");
  const inner = () => makeOpenAICompatibleAdapter({ name: "embla", baseUrl: baseUrl(), fetch: config.fetch, localNoAuth: true });

  async function chat(req: ChatRequest): Promise<ChatResult> {
    try {
      return await inner().chat!(req);
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      // A refused connection is not «the model failed» — name the address and the fix.
      if (/ECONNREFUSED|Unable to connect|fetch failed|connect/i.test(msg) && !/^embla \d{3}/.test(msg)) {
        throw new Error(
          `embla server not reachable at ${baseUrl()} (${msg}). Start embla-metal (launchd dk.broberg.embla) on this ` +
            `machine or set EMBLA_URL. Nothing was sent to any other provider.`,
          { cause: e },
        );
      }
      throw e;
    }
  }

  return {
    name: "embla",
    chat,
    chatStream: (req) => inner().chatStream!(req),
  };
}
