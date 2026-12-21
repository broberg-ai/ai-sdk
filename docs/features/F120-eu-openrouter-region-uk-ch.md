# F120 — eu.openrouter.ai says «Europe» = EU/EEA, UK and Switzerland

## Why
OpenRouter's mail of 21 Dec 2026 (ai-sdk inbox, the Mistral 5 promo) says: «on your Business plan, requests you send to eu.openrouter.ai are processed in Europe (the EU/EEA, the UK and Switzerland)». ai-sdk's host table (src/cost/region.ts, F097) maps `eu.openrouter.ai` → `"eu"`, based on OpenRouter's 18 Nov wording «provider endpoints in Europe». If «Europe» includes the UK and Switzerland, a call can be served outside the EU while `usage.region` says `"eu"` — and consumers gate personal data on exactly that value (D-dfbb93). UK and Switzerland have EU adequacy decisions, but they are not the EU, and only `"eu"` is a positive claim in this SDK.

## What
1. Read OpenRouter's in-region routing docs and their DPA/sub-processor list on the day; record verbatim what «Europe» covers and whether a request can be restricted to EU/EEA only.
2. If UK/CH are possible: either (a) a stricter OpenRouter setting exists → use it on the eu host and keep "eu", or (b) none exists → change `eu.openrouter.ai` to a value that does not claim EU (e.g. "unknown", or a new honest value), with a test and a release note — that changes behaviour for consumers who gate on "eu" (Claude/DeepSeek via OpenRouter EU, F097), so the owner decides between the options before the change ships.
3. Tell components (Discovery) with the date.

## Not in scope
The 50% Mistral 5 discount on OpenRouter (ends 31 Dec; ai-sdk routes Mistral direct).

## Reuse
Region table and tests (F042), F097's OpenRouter EU wiring.
