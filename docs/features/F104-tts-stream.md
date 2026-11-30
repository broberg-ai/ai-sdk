# F104 — `ai.ttsStream`: streaming Danish text-to-speech (EU)

> Ordered by buddy 2026-11-30 (intercom #58154) for Cardmem Talk (buddy-F432.3). Priority high. Effort S.

## Summary
`ai.ttsStream({ text, voice, format? })` returns an async iterator of audio chunks as Azure sends them, so a live voice conversation can start playing before the sentence is finished. Azure da-DK (christel, jeppe), EU, same voices, pronunciations and rate as `ai.tts`.

## Motivation
Talk (a live Danish phone conversation, the owner's voice = personal data, EU only, D-dfbb93) builds on `ai.tts` per sentence and waits for the whole body. Measured 2026-11-30 (Azure swedencentral, 24 kHz mp3): the REST response is chunked — first byte 72–996 ms (typ. 200–500), whole 38-char sentence 0.27–1.0 s. Streaming removes the wait for the tail. The Talk wire is raw PCM s16le 16 kHz mono, so `raw-16khz-16bit-mono-pcm` must work without a decode step.

## Reuse
- Extends our own `src/providers/azure.ts`: the SAME `buildSsml` (escaping, pronunciations, rate, voice) and `priceFor` as `ai.tts` — no second SSML builder.
- Event/iterator contract copies `ai.chatStream` and `ai.transcribeStream` (F086.1): `delta`-style events, `done` with usage, `error` ends the stream.
- No `@broberg/*` package owns speech synthesis. Discovery (components) is told at release.

## Design
None — no visual surface.

## Scope
### In scope
- `ai.ttsStream({ text, voice, format?, lang?, rate?, pronunciations?, override?, signal?, purpose?, labels? })` → `AsyncIterable<{type:"audio", chunk: Uint8Array} | {type:"done", usage, format, mimeType, bytes} | {type:"error", message}>`.
- Default route Azure da-DK (NOT the ElevenLabs default of `ai.tts`): EU, `usage.region` measured from the resource region.
- `format` allow-list of Azure output formats with raw PCM first (`raw-16khz-16bit-mono-pcm`, `raw-24khz-16bit-mono-pcm`, `raw-48khz-16bit-mono-pcm`, mp3 variants); `mimeType` derived from the format.
- ElevenLabs/Mistral: not supported → throw naming the route (never a silent buffer).
- Cost booked once, at `done`, per character like `ai.tts`.

### Out of scope
- Word timings (batch route only), SSML `<lang>` chunk-level streaming across sentences, ElevenLabs streaming, WebSocket TTS.
- Fixing `ai.tts`' hard-coded `audio/mpeg` mimeType for non-mp3 formats is a finding, filed separately if the owner wants it.

## Stories
- **F104.1** — `ai.ttsStream` on Azure, raw PCM 16 kHz, tests, live-measured, released.

## Rollout
Additive, minor bump. No default changes.
