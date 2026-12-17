# F116 — EU voice cascade for Talk, measured

## Why
Talk (Airina) runs on gemini-live-2.5-flash-native-audio on Vertex EU. The owner, 17 Dec 2026: «imbicil og dum» — polite false claims («Jeg har noteret dit svar», «jeg skruer ned») and weak rule-following. Measured 17 Dec on Vertex's publisher catalogue: europe-west4/west1/north1 list only that one live model; gemini-3.8-live and the 3.5 live models are us-central1 only. So a stronger brain inside the EU means a cascade, not a newer live model. cardmem asked (#68018) for numbers before deciding.

## What is measured
1. **First-word latency end to end:** end of the user's speech → Voxtral realtime STT final text (ai.transcribeStream, Mistral EU) → first sentence from ai.chatStream on tier smart (Mistral Large 3) with tools → first audio from EU TTS (Azure da-DK ai.ttsStream; Google Chirp 3 HD da-DK ai.tts as a second option). Each hop timed separately and summed.
2. **Danish quality:** the STT text vs what was said, and the reply read by a person.
3. **Tool honesty:** a set of turns where the honest answer is a tool call or a refusal; count every reply that claims «noteret/gemt/sendt/skruet/sat» without a matching tool call.
Test lines from cardmem: «Der er stadig skruet rigtig højt op for dig.», «Jeg sagde du skulle tage et ad gangen.», «Sæt alarm til kl 8», plus more of the same kind.

## How
The user's audio is synthesised (Azure da-DK) so runs are repeatable; this is stated in the report because a synthetic voice is easier than a phone call. Everything goes through @broberg/ai-sdk on EU routes; usage.region read on every call.

## Not in scope
Building the cascade into Talk (cardmem decides on the numbers). OpenAI Realtime EU (blocked: US-region OpenAI project, F107.2).

## Reuse
ai.transcribeStream (F086.1), ai.chatStream + tools, ai.ttsStream (F104.1), Google TTS (F106).
