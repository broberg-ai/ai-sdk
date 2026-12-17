# F117 — Mistral 5 Flash and Nano in the SDK

## Why
Mistral released Mistral 5 on 17 Dec 2026 (preview): Flash (422B MoE, 24B active) and Nano (95B MoE, 7B active), open weights. Owner: «få den klargjort i vores sdk». Measured the same day on api.mistral.ai/v1/models: ids `mistral-5-flash` (alias `mistral-5-0-flash`) and `mistral-5-nano` (alias `mistral-5-0-nano`), 1,048,576-token context, function calling, vision, reasoning. They already answer through `override:{provider:"mistral",model}` — but are UNPRICED (booked $0, costBasis "unpriced").

## Measured 2026-12-17 (cb-2, ai.chat override)
- Danish answer, usage.region "eu", parallel tool calls (2 get_weather in one step) on both.
- They reason by default: Flash 181 output tokens / 0.9 s on a one-sentence Danish task; with reasoning_effort "low" 79 tokens / 0.5 s. Nano 215 / 1.3 s → 108 / 0.5 s. "none" is refused (400: supported values low, high, max).

## What
1. Price rows (official, mistral.ai/news/mistral-5, read 2026-12-17): Flash $0.21 in / $0.025 cached / $0.60 out per 1M; Nano $0.105 / $0.0125 / $0.30 — for both ids and both aliases.
2. Send reasoning_effort "low" by default (like Large 4, F085.5) — a caller can ask for "high".
3. Availability registry rows, marked PREVIEW.
4. docs/API.md: how to call them, the preview caveat, "max" effort not exposed.

## Not in scope (owner's decision)
Making either the default for a tier. D-e6fb8d moves the tiers off Large 3 before 30 Apr 2027 to Large 4 unless a cheaper Mistral model can be default — Flash is that candidate, but only after a quality measurement on our own tasks; a preview model is not a default.

## Reuse
The Mistral adapter, REASONS_BY_DEFAULT (openai-compatible), pricing table, availability registry.

## Release
Waits on GitHub Actions (off since 9 Dec, F485).
