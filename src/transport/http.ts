// HTTP transport: a thin fetch wrapper. Provider-agnostic — the adapter supplies
// the fully-built url/headers/body and parses the returned json itself.
import type { TransportRequest, HttpResponse } from "./types.js";

export async function httpTransport(req: TransportRequest): Promise<HttpResponse> {
  if (!req.http) {
    throw new Error("httpTransport: req.http is required for http transport");
  }
  const { url, method = "POST", headers, body } = req.http;
  const res = await (req.fetch ?? fetch)(url, {
    method,
    headers,
    signal: req.signal,
    body:
      body === undefined
        ? undefined
        : typeof body === "string"
          ? body
          : JSON.stringify(body),
  });
  // Read the body ONCE as text, then try to parse it. Reading .json() directly
  // discarded the body whenever it would not parse — so the very case errorBody was
  // written for (an HTML 502 from a gateway) produced "(no body)" and the outage page
  // we wanted to show was already gone. Keeping the text costs nothing and is the
  // difference between a debuggable message and a status code.
  const text = await res.text().catch(() => "");
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  const out: HttpResponse = { ok: res.ok, status: res.status, json, text };
  const ra = parseRetryAfter(res.headers?.get?.("retry-after") ?? null);
  if (ra !== undefined) out.retryAfterMs = ra;
  return out;
}

/** F089 — Retry-After is either delta-seconds or an HTTP date (RFC 9110). Anything else
 *  (or a date in the past) is "not stated", never a guessed number. */
export function parseRetryAfter(v: string | null, now = Date.now()): number | undefined {
  if (v === null || v.trim() === "") return undefined;
  const t = v.trim();
  if (/^\d+(\.\d+)?$/.test(t)) return Math.round(Number(t) * 1000);
  const at = Date.parse(t);
  if (Number.isNaN(at)) return undefined;
  const ms = at - now;
  return ms >= 0 ? ms : undefined;
}

/** F089 — an HTTP error from a provider, carrying what runCapability needs to decide on a
 *  retry: the status and the server's own Retry-After. The message is unchanged. */
export class ProviderHttpError extends Error {
  readonly status: number;
  readonly retryAfterMs?: number;
  constructor(message: string, status: number, retryAfterMs?: number) {
    super(message);
    this.name = "ProviderHttpError";
    this.status = status;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
}

/** Render a provider error body for an exception message, without ever throwing.
 *
 *  F043. `httpTransport` sets `json` to undefined when the response body is not JSON
 *  — an HTML 502 from a gateway, a proxy timeout page, an empty body. Four adapters
 *  then wrote `JSON.stringify(res.json).slice(0, 300)`, and JSON.stringify(undefined)
 *  returns undefined rather than a string, so the ERROR HANDLER crashed with
 *  "Cannot read properties of undefined (reading 'slice')" — replacing a useful
 *  "502 <gateway page>" with a TypeError that pointed nowhere near the real cause.
 *  Reported by cms via components (#24152) as a one-off they could not reproduce;
 *  it is not rare behaviour, it is a rare RESPONSE.
 *
 *  Same family as the two other faults measured that day: a missing value degrading
 *  into something that does not look like a missing value. Here it must look like one. */
export function errorBody(json: unknown, rawText?: string): string {
  const fallback = rawText && rawText.trim() ? rawText.slice(0, 300) : "(no body)";
  if (json === undefined || json === null) return fallback;
  if (typeof json === "string") return json.slice(0, 300);
  try {
    return (JSON.stringify(json) ?? fallback).slice(0, 300);
  } catch {
    return fallback; // circular / non-serialisable — still must not throw
  }
}
