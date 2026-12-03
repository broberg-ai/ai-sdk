# F106 — Google Cloud Text-to-Speech (Chirp 3 HD da-DK, EU) as a route for `ai.tts`

> Ordered by the owner 2026-12-03 (relayed by buddy, intercom #59621) for Airina / Cardmem Talk. Priority high. Effort M.

## Summary
`ai.tts({ voice, text, override:{ provider:"google", model:"chirp3-hd" } })` synthesises Danish speech with Google Cloud Text-to-Speech on the **EU endpoint** (`eu-texttospeech.googleapis.com`), with curated da-DK voice names, MP3 and raw 16 kHz LINEAR16 output, and per-character cost in `usage`. No non-EU fallback.

## Motivation
The owner judged Google's Danish voice «outstanding» and wants it as Airina's mouth. Talk speaks sentence by sentence and sends raw PCM s16le 16 kHz. `ai.tts` today has Azure da-DK, ElevenLabs and Mistral; no Google.

## Measured before planning (2026-12-03)
- The GCP service account we already hold (vault «GCP service account — Vertex AI EU», project `gen-lang-client-0601339034`) can call Text-to-Speech: `GET eu-texttospeech.googleapis.com/v1/voices?languageCode=da-DK` → **200**, 35 voices: 30 `da-DK-Chirp3-HD-*`, `Neural2-F`, `Wavenet-F/G`, `Standard-F/G`, native 24 kHz. **No new credential is needed.**
- Price (cloud.google.com/text-to-speech/pricing via search 2026-12-03; the page may be older — re-read the page itself before writing the table): Chirp 3 HD $30 / 1M chars, Neural2 $16, WaveNet $4, Standard $4.
- **Streaming synthesis for Chirp 3 HD is gRPC bidirectional only** (`StreamingSynthesize`); no REST streaming surface was found. Streaming formats: ALAW, MULAW, OGG_OPUS, PCM (24 kHz LINEAR16 headerless). SSML is not supported in streaming. This is why streaming is its own story with a measured decision, not an assumed feature.

## Reuse
- Same adapter contract as `azure`/`elevenlabs`/`mistral` TTS (`ProviderAdapter.tts`, `voiceRoute`, `TTS_MODEL_BY_PROVIDER`, `checkVoice` roster in `src/voices/`).
- Service-account auth + JWT token minting already exist in `src/providers/vertex.ts` (`mintAccessToken`) — extract/share, do not copy.
- Cost via `src/cost/media-pricing.ts`; residency via `src/cost/region.ts` + `default-hosts.ts` (the host table is the one source).
- No `@broberg/*` package owns speech synthesis. Discovery (components) is told at release.

## Design
None — no visual surface.

## Scope
### In scope (F106.1)
- `google` provider adapter implementing `tts` via REST `text:synthesize` on the EU host, host pinned (no `texttospeech.googleapis.com` global fallback).
- Curated roster (names a caller passes as `voice`), chosen by listening/measuring, from the 30 Chirp 3 HD da-DK voices, plus one Neural2 and one WaveNet; roster has `checkedAt`.
- Output: MP3 and LINEAR16 at 16 kHz (`sampleRateHertz`) — raw PCM wrapped/stripped so Talk gets headerless s16le when asked; mimeType correct per format.
- `speakingRate` from `rate`; pronunciations: refuse or document (Chirp 3 HD custom pronunciation initially en-us only) — never silently ignored.
- Pricing entries with source + date; `usage.region` = eu; cost per character.
- Live-measured: first-byte and total latency for a short Danish sentence, per voice class.

### In scope (F106.2, decision story)
- Decide with numbers whether per-sentence REST is fast enough for Talk. If not, implement `ai.ttsStream` on Google over gRPC bidi (HTTP/2) — dependency choice (`@grpc/grpc-js` vs a hand-rolled HTTP/2 client) measured under Bun first.

### Out of scope
- Instant/custom voice cloning, non-Danish locales beyond what the roster needs, word timings.

## Stories
- **F106.1** — Google TTS adapter (REST, EU, Chirp 3 HD + Neural2/WaveNet, MP3 + 16 kHz LINEAR16), curated voices, pricing, live-measured, released.
- **F106.2** — Streaming decision + `ttsStream` on Google if latency demands it.

## Rollout
Additive, minor bump (0.83.0), tag + publish in the same turn (CLAUDE.md release rule). No default changes: Azure stays the default `ai.tts`/`ttsStream` route; Google is chosen by `override`.

## Result (2026-12-03, v0.83.0)
- Built: `src/providers/google.ts` (`ai.tts` via `override:{provider:"google",model:"chirp3-hd"}`), EU host pinned, 12 curated da-DK voices in the shared voice registry, 4 price rows read from the pricing page itself, WAV header stripped for raw PCM, mimeType per format.
- **All 12 curated voices synthesized live on the EU host** (mp3 and raw 16 kHz, `usage.region` eu, cost per character booked). Samples: `~/google-tts-samples/` on the machine that ran it.
- **Latency (23–45 char sentences, n=12):** Chirp 3 HD whole response median 467 ms (374–729); Neural2 median 117 ms (103–238); Azure `ttsStream` first chunk median 268 ms (215–880), whole sentence 365 ms.
- **F106.2 decision:** Chirp 3 HD streaming is gRPC bidirectional only (no REST). Per-sentence REST costs about 200 ms more to first audio than Azure's stream on the same kind of sentence. NOT built: it would add a gRPC dependency (or a hand-rolled HTTP/2 client) for a gain nobody has asked for yet. Reopen if Talk's measured turn latency says the 200 ms matters.
- **Not verified:** where Google processes the audio (host-derived `eu` + Google's endpoints page, itself old); how the voices sound to the owner (buddy/owner judge that); Neural2/Wavenet with `rate`.
