# F119 — Jev 1.16.0 (LTS) and api.typesafe.ai leaving US-only

## Why
TypeSafe mailed 17 Dec 2026 (ai-sdk inbox): jev-1.16.0 is out as their first long-term-support model (12-month deprecation notice, 24-month lifespan, 50% off through 2026), and they expect to give deprecation notices for 1.13.0 and 1.14.0 «in the next month». ai-sdk pins `jev-1.13.0` for the Jev judge route (src/client.ts JEV_JUDGE_SPEC, reached only with AI_JUDGE_PROVIDER=typesafe; Decision-1.1 is the default judge, D-867feb).

Second, and more important for honesty: «api.typesafe.ai will be updated mid-January 2027 to process in EU and APAC, in addition to the US. This won't happen prior to Jan 16th», and `api.us.typesafe.ai` now guarantees US processing (+10%). ai-sdk's host table says `"api.typesafe.ai": "us"` (src/cost/region.ts). From mid-January that claim is no longer true for that host: a call may be served in the EU, US or APAC, so the honest answer becomes `"unknown"` — not `"eu"`.

## What
1. Price and register `jev-1.16.0` from TypeSafe's own price page (read on the day); move the pin from 1.13.0 to 1.16.0 only after a live judge comparison on the existing judge-compare set (scripts/judge-compare.ts, 34 cases) shows it is not worse.
2. Region: add `api.us.typesafe.ai` → "us"; change `api.typesafe.ai` → "unknown" when TypeSafe's change is live (on or after 16 Jan 2027, measured, not assumed); until then keep "us" with a dated note.
3. Docs + a dated note to components for the Discovery roster.

## Not in scope
Making Jev the default judge (D-867feb keeps Decision-1.1); an EU claim for Jev (TypeSafe gives no EU-only endpoint).

## Reuse
typesafe adapter, region table, pricing table, scripts/judge-compare.ts.
