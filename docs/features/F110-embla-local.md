# F110 — Embla 1.1 (local) as an `ai.chat` provider

> Owner order 2026-12-07 (buzzalert #61735 → components #61739): «Bed components tilføje Embla i ai-sdk». Priority high. Effort S.

## Summary
`ai.chat({ prompt, override:{ provider:"embla", model:"Embla1-1-4bit" } })` talks to Embla 1.1 (Sevren, Copenhagen, MIT) running LOCALLY under embla-metal on 127.0.0.1:8080 — OpenAI-compatible `/v1`, no key, $0. Override only; no tier changes.

## Measured (buzzalert on M1 2026-12-07, confirmed by ai-sdk 2026-12-07)
- Runtime github.com/sevren-ai/embla-metal (Swift/Metal), launchd `dk.broberg.embla`, ONLY on 127.0.0.1:8080, no auth (its README warns against exposing it).
- `GET /v1/models` (ai-sdk over ssh to cb-m1): one model `Embla1-1-4bit`, `context_length` 32768 (buzzalert quoted 256K for the model — the SERVER reports 32 768).
- Answer carries `message.content` + `message.reasoning_content`; it thinks in English first and the thinking is 3–4× the answer's tokens; `usage.completion_tokens` includes the thinking. Too low `max_tokens` gives EMPTY content (2/3 at 120).
- ~40–60 tok/s incl. thinking, short tasks 8–11 s. Correct short Danish, weak reasoning (external test 31/100).

## Reuse
`makeOpenAICompatibleAdapter` (chat + chatStream) with two small, general additions: a no-auth mode (send no Authorization header) and `reasoning_content` recognised as thinking (so the existing F101 «only thinking, no answer» guard fires instead of an empty success) and returned separately as `ChatResult.reasoning`. Same shape as the `local` (Ollama) route: ship dark, clear error naming the address, never a fallback.

## Design
None — no visual surface.

## Scope
In: provider `embla`, baseUrl default `http://127.0.0.1:8080/v1` (env `EMBLA_URL`), no key, model pinned `Embla1-1-4bit`, cost 0 (costBasis computed), latency recorded, `reasoning` exposed, empty-answer guard, docs, release.
Out: any tier default change, exposing the server beyond loopback, a remote/hosted Embla.
Residency: the call never leaves the machine; `usage.region` stays `unknown` for a loopback host (the SDK cannot know where the machine is) — a GDPR guard requiring `eu` will refuse it, by design.

## Stories
- **F110.1** — embla provider, live-verified against the M1 instance, released.

## Rollout
Additive, minor bump.
