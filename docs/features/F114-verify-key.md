# F114 — verifyKey: test a provider key without picking a model

## Why
odeum-dev builds a BYOK key vault (odeum-dev-F008.1): a tenant pastes its own provider key and the app must answer at once whether it works, with the provider's own reason when not. The only way to exercise a byokAdapter today is chat(), which needs a model id per provider — and D-58de00 / D-385d97 forbid a consumer to pick one. A raw fetch to a provider from their side breaks D-844223. So the SDK must own the check.

## What
- `verifyKey(adapter)` exported, plus an optional `verifyKey()` on ProviderAdapter.
- Result: `{ ok: true, provider } | { ok: false, provider, status, code, message }`. Never throws.
- The provider's cheapest authenticated call, chosen by measurement (2026-12-15, good + bogus key each): GET /models for mistral, deepinfra, openai, gemini; GET /v1/models for anthropic; GET /key for openrouter, because its /models answers 200 to any key.
- The key never comes back: sent only in a header (gemini via x-goog-api-key, not ?key=), and every message redacted — the key, masked echoes (OpenAI shows the tail), and tokens carrying its first/last 6 characters.
- 10 s timeout; network/timeout = status 0.

## Not in scope
Other providers (azure, vertex, bfl, elevenlabs …) answer `unsupported` until someone needs them. No model pick, no chat fallback.

## Reuse
The existing adapters and byokAdapter; no new dependency. Nothing in Discovery does a provider key check.

## Release
Publishing waits on GitHub Actions (off since 9 Dec, F485). The version that carries it is told to odeum-dev when it is out.
