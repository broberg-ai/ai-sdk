# F105 — `ai.transcribeStream` on Azure da-DK (Speech WebSocket, EU)

> Ordered by buddy 2026-11-30 (intercom #58177) for Cardmem Talk (buddy-F432.3). Priority critical (T1 critical path). Effort M.

## Summary
`ai.transcribeStream({ override:{ provider:"azure" }, language:"da", audio })` streams PCM to Azure's Speech WebSocket (continuous recognition) and yields text while the speaker is still talking. Same iterator contract as the Voxtral route (F086.1) plus one new event, `partial`.

## Motivation
Measured 2026-11-30 on the owner's real voice (7 short pieces, M1): Voxtral Realtime with a ~400-term phrase list turned Danish into English («Welcome to Yelp Merlino»); our replay showed the phrase list was the cause, and without it Voxtral is mostly right — but Azure da-DK batch was right on all seven pieces and Talk wants it as the primary or fallback engine. Azure is also EU (Sweden Central) and already the fleet's Danish speech provider.

## Reuse
- Extends our own `src/providers/azure.ts` (same key/region/`usage.region` logic as `tts`/`transcribe`) and the F086.1 contract in `src/client.ts` (`transcribeStreamImpl`, usage booking, error events). No second WebSocket test harness: the fake-WebSocket pattern from `mistral-realtime.test.ts` is reused.
- No `@broberg/*` package owns speech recognition; Discovery (components) is told at release.

## Design
None — no visual surface.

## Scope
### In scope
- Azure Speech WebSocket client: `wss://<region>.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=da-DK&format=simple` with key header; `speech.config`, binary audio frames (header + WAV header on the first chunk), end-of-stream frame; server `speech.hypothesis` → `{type:"partial"}` (volatile, REPLACES the previous partial), `speech.phrase` (final) → `{type:"delta"}` (append-only), `turn.end` → `done`.
- Event contract: `delta` = finalised text appended in order (identical meaning to the Voxtral route); `partial` = optional extra for consumers who want text while the speaker is mid-phrase. `done` carries the whole text + usage (minutes, region).
- Language `da` → `da-DK` (and any BCP-47 passthrough); `sampleRate` 16000 default.
- Cost booked at `done` per audio second (Azure real-time STT price), `usage.region` from the resource region.
- Explicit refusals: `phrases` on this route throws (measured no effect on da-DK in batch, F029.3 — never silently ignored); `delayMs` not applicable → throws.
- Every failure ends as an `error` event (HTTP upgrade refused, server error, close before turn.end, silence timeout, abort).

### Out of scope
- Diarisation, translation, custom speech models, phrase lists, word-level timestamps.
- Browser-direct connections / short-lived tokens.

## Stories
- **F105.1** — Azure streaming STT provider on `ai.transcribeStream`, tests with a fake WebSocket, live-measured on the owner's recordings (in place on M1) against Azure batch, released.

## Rollout
Additive, minor bump. The default `transcribeStream` route stays Voxtral.
