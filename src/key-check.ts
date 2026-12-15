// F114 — check a provider key with the provider's cheapest authenticated call, without the
// caller naming a model. Asked for by odeum-dev (BYOK key vault, card odeum-dev-F008.1): a
// tenant pastes a key, the app must say «works» or show the provider's own reason.
//
// The cheapest authenticated call is a models-list GET — except on OpenRouter, whose
// /models answers 200 to ANY key (measured 2026-12-15, bad key → 200, 149,985 bytes), so it
// checks GET /key instead. Measured the same day with a good and a bogus key each:
// mistral, deepinfra, openai, anthropic → 401 on a bad key; gemini → 400 INVALID_ARGUMENT.
//
// THE KEY NEVER LEAVES IN A RESULT. It travels only in a request header (never a URL,
// so it cannot end up in a fetch error or a stack), and every provider message is
// redacted before it is returned: the full key, and any masked echo of it — OpenAI
// answers «Incorrect API key provided: invalid-******9abc», which shows its tail.
import type { KeyCheckResult, ProviderAdapter } from "./types.js";

/** How long a key check may take before it counts as failed. */
export const KEY_CHECK_TIMEOUT_MS = 10_000;

/** Remove the key, and anything that looks like a masked copy of it, from a provider message. */
export function redactKey(text: string, key: string): string {
  let out = text;
  if (key) out = out.split(key).join("[redacted]");
  // A masked echo: a token with a run of 3+ asterisks (sk-****abcd, invalid-******9abc).
  out = out.replace(/[^\s"'`,;:()]*\*{3,}[^\s"'`,;:()]*/g, "[redacted]");
  // Any token still carrying the key's head or tail (6+ chars), whatever the provider did to the middle.
  if (key.length >= 12) {
    for (const part of [key.slice(0, 6), key.slice(-6)]) {
      out = out.replace(new RegExp(`[^\\s"'\`,;:()]*${part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^\\s"'\`,;:()]*`, "g"), "[redacted]");
    }
  }
  return out;
}

/** Pull the provider's own error code + message out of the body shapes measured above. */
function readError(body: string): { code?: string; message?: string } {
  try {
    const j = JSON.parse(body) as Record<string, unknown>;
    const e = (j.error ?? j) as Record<string, unknown>;
    const message = typeof e.message === "string" ? e.message : typeof j.detail === "string" ? j.detail : undefined;
    const code = [e.code, e.type, e.status].find((v) => typeof v === "string" && v !== "") as string | undefined;
    return { code, message };
  } catch {
    // Not JSON: the raw text is the provider's message.
    return { message: body.trim().slice(0, 500) || undefined };
  }
}

/** One authenticated GET; the shared half of every adapter's verifyKey. */
export async function checkKeyWithGet(args: {
  provider: string;
  url: string;
  headers: Record<string, string>;
  key: string;
  fetch?: typeof fetch;
}): Promise<KeyCheckResult> {
  const f = args.fetch ?? fetch;
  let res: Response;
  try {
    res = await f(args.url, { method: "GET", headers: args.headers, signal: AbortSignal.timeout(KEY_CHECK_TIMEOUT_MS) });
  } catch (err) {
    const timeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    return {
      ok: false,
      provider: args.provider,
      status: 0,
      code: timeout ? "timeout" : "network",
      message: redactKey(timeout ? `no answer within ${KEY_CHECK_TIMEOUT_MS} ms` : err instanceof Error ? err.message : String(err), args.key),
    };
  }
  if (res.ok) return { ok: true, provider: args.provider };
  const { code, message } = readError(await res.text().catch(() => ""));
  return {
    ok: false,
    provider: args.provider,
    status: res.status,
    code: code ?? String(res.status),
    message: redactKey(message ?? res.statusText ?? `HTTP ${res.status}`, args.key),
  };
}

/** Check the key an adapter was built with (e.g. byokAdapter(mistralAdapter, { apiKey })).
 *  Never throws: an adapter without a key check, or without a key, is an `ok: false` result. */
export async function verifyKey(adapter: ProviderAdapter): Promise<KeyCheckResult> {
  if (!adapter.verifyKey) {
    return { ok: false, provider: adapter.name, status: 0, code: "unsupported", message: `${adapter.name}: no key check in this adapter` };
  }
  try {
    return await adapter.verifyKey();
  } catch (err) {
    // Only the missing-key path throws (before any request); its message names an env var, never a key.
    return { ok: false, provider: adapter.name, status: 0, code: "no_key", message: err instanceof Error ? err.message : String(err) };
  }
}
