# F107 — `ai.live`: speech-to-speech sessions (Gemini Live on Vertex EU first)

> Ordered by the owner 2026-12-03 (relayed by buddy, intercom #59674) for Airina / Cardmem Talk. Priority high. Effort M–L.

## Summary
`ai.live(...)` opens ONE bidirectional session to a native-audio realtime model: PCM in, PCM out, transcripts of both sides, tool calls, interruption events, usage at the end. EU only, no non-EU fallback. First route: **Gemini Live on Vertex AI, europe-west4**.

## Motivation
Talk today is STT → brain → TTS. The owner wants a switchable speech-to-speech engine beside it, to compare «ours» with «theirs». Talk is a Bun server on Fly arn that relays the phone's PCM over a WebSocket, so a server-side session is fine.

## Measured 2026-12-03 (before planning)
1. **Gemini Live on Vertex, EU:** the publisher-model catalogue lists `gemini-live-2.5-flash-native-audio` in **europe-west1, europe-west4 and europe-north1** (not europe-west3). The newer `gemini-3.8-live`, `gemini-3.5-live-*` and `gemini-3.5-transcribe-live` are listed in **us-central1 only**. A real session on **europe-west4** with our service account: setup complete after 368–455 ms; a Danish question (5 s of 16 kHz PCM) was answered in Danish, first audio **625 ms after the end of speech**, reply 24 kHz PCM (374 kB). **Without `speechConfig.languageCode: "da-DK"` the model heard the same Danish as English and did not answer** — the language must be set. The assistant's name was mis-heard once more: «Airina» → «Irene»/«Irine» in the input transcript.
2. **OpenAI Realtime:** the docs list Realtime as EU-residency eligible (`eu.api.openai.com`, gpt-realtime family), but **our own key is NOT EU-enabled**: `wss://eu.api.openai.com/v1/realtime` answered `incorrect_hostname — This organization or project must use a different regional hostname … must connect to api.openai.com` (our project is US-region). An EU route needs an OpenAI project created with Europe data residency (owner/billing action), not code.
3. `@broberg/ai-sdk` 0.83.1 has NO realtime session adapter (only Mistral realtime speech-to-text, `ai.transcribeStream`).

## NOT measured yet (acceptance criteria of F107.1, not claims)
Tool/function calling over the live session, barge-in (interruption) behaviour, cost per minute (Gemini Live audio pricing must be read from Google's page), session length limits, reconnect behaviour.

## Reuse
- Auth and token minting: `src/providers/vertex.ts` (`mintAccessToken`, `resolveCredentials`), as `google.ts` already does.
- WebSocket handling and the event/iterator contract: `ai.transcribeStream` (F086.1/F105.1) — same `AsyncIterable` of events, `error` ends the session, usage at `done`.
- Region truth: `regionOfHost`, `usage.region`.
- No `@broberg/*` package owns this. Discovery (components) is told at release.

## Design
None — no visual surface.

## Proposed shape (agreed with buddy before build)
```ts
const s = await ai.live({
  system: "Du er Airina …", language: "da-DK", voice: "Kore",
  tools: [{ name, description, parameters }],
  override: { provider: "vertex", model: "gemini-live-2.5-flash-native-audio" }, // region europe-west4 by default
  purpose: "talk-live",
});
s.sendAudio(pcm16k);                 // Uint8Array, s16le mono 16 kHz, any chunk size
s.sendToolResult(id, result);
s.close();
for await (const ev of s.events) {
  // {type:"audio", chunk, sampleRate:24000}   {type:"inputTranscript", text}   {type:"outputTranscript", text}
  // {type:"toolCall", id, name, args}        {type:"interrupted"}   {type:"turnComplete"}
  // {type:"error", message}                  {type:"done", usage}
}
```
EU only: the region is pinned, there is no fallback, `usage.region` is read off the host.

## Scope
### In scope (F107.1)
The session adapter for Gemini Live on Vertex (europe-west4/west1/north1 only), the shape above, tests against a fake socket, live-measured tool call + interruption + cost + latency, released.
### In scope (F107.2)
OpenAI Realtime route — only after an EU-region OpenAI project exists (owner action). Then same shape, `eu.api.openai.com`.
### Out of scope
Telephony/SIP, video input, non-EU fallback, session persistence across reconnects.

## Stories
- **F107.1** — `ai.live` on Gemini Live (Vertex EU).
- **F107.2** — OpenAI Realtime EU route (blocked on an EU-region OpenAI project).

## Rollout
Additive, minor bump, tag + publish in the same turn. No default changes.

## Result (2026-12-03, v0.84.0)
- Built `ai.live` (`src/providers/vertex-live.ts`, wired into the vertex adapter and the client), EU default + explicit
  `region:"us"` opt-in to `gemini-3.8-live` (owner's order 2026-12-03: «også 3.x fra US så vi kan teste forskellen»).
- Measured live through `ai.live` on both models: tool call + spoken result, barge-in (`interrupted` 65 ms EU / 152 ms US),
  transcripts, 16 kHz resampled output, cost from the pricing page. Numbers in docs/API.md.
- Manual turn detection is the reliable mode in our runs; auto cut a turn at a pause.
- Not measured: session length limit, reconnect, real (non-synthetic) voices, Bluetooth audio.
