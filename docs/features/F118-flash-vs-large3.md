# F118 — Mistral 5 Flash vs Large 3 on the fleet's smaller tasks

## Why
Owner, 17 Dec 2026: «Lav en test om vi kan skifte fast til Flash 4 frem for Large 3 til de mindre opgaver». Read as Mistral 5 Flash (released 17 Dec, preview); there is no Flash 4. Large 3 (mistral-large-2512, the smart/powerful tiers) retires 30 Apr 2027; D-e6fb8d moves the tiers to Large 4 unless a cheaper Mistral model can be default. Flash costs $0.21/$0.60 per 1M vs Large 3 $0.50/$1.50 and Large 4 $0.70/$2.10.

## What is measured
The fleet's own task pack from F111/F112 (`docs/embla/proevepakke-v2.json`, 62 Danish tasks in 10 categories collected from 19 sessions: status to the owner, triage, JSON extraction, summaries, mail drafts, error explanations, answers from sources, proofreading, translation, tags), machine-graded with the same grader (`scripts/embla/grade.ts`), run against:
- Large 3 `mistral-large-2512` (today's smart tier)
- Mistral 5 Flash `mistral-5-flash`, reasoning low (SDK default)
- Mistral 5 Nano `mistral-5-nano`, reasoning low — as a price floor
Per model: bestod/delvist/faldt per category, cost and latency per task, usage.region. The answers where the models disagree are read by a person (me) and shown side by side.

## Not in scope
Changing a tier — that is the owner's decision on the numbers, and Flash is still preview. Large 4 is the comparison point named in D-e6fb8d; it can be added to the run if the owner wants it.

## Reuse
The F111/F112 pack and grader; ai.chat overrides; no new SDK code.

## Measured 2026-12-17 (F118.1) — cb-2, one run per task
Script `scripts/model-compare/run-pack.ts`; raw answers `docs/model-compare/2026-12-17-flash-vs-large3.json` (Large 3; its Flash/Nano rows are the 400s below) and `docs/model-compare/2026-12-17-mistral5.json` (Flash, Nano). 62 tasks, same grader as F111/F112, usage.region eu on every answer.

| | Large 3 (`mistral-large-2512`, temp 0) | Mistral 5 Flash (reasoning low) | Mistral 5 Nano (reasoning low) |
|---|---|---|---|
| bestod / delvist / faldt | **45 / 17 / 0** | **56 / 6 / 0** | **52 / 10 / 0** |
| cost, whole pack | $0.0084 | $0.0107 | $0.0068 |
| output tokens, whole pack | 3,179 | 15,248 | 20,201 |
| median seconds per task | 0.95 | 1.09 | 1.07 |

Per category (bestod / tasks), Large 3 · Flash · Nano: K1 status 6·7·6 /9 · K2 triage 9·9·7 /11 · **K3 JSON 4·9·8 /9** · K4 summary 4·4·4 /4 · K5 mail 7·9·9 /9 · K6 errors 3·4·4 /4 · K7 sources 8·8·8 /9 · K8 proofreading 2·3·3 /4 · K9 translation 0·1·1 /1 · K10 tags 2·2·2 /2.

Hand-read where Large 3 and Flash differ (17 tasks): the grader was right. Large 3 kept `<…>` around an address, wrote an amount as a string, wrapped JSON in fences, and in the translation changed «8–16» to «8 AM–4 PM» against «keep the numbers». Flash's two misses: it called two near-identical questions different (K2-08, same=false), and a status line lacked «kører/virker».

**Price is not what the list price suggests.** Flash costs less per token ($0.21/$0.60 vs $0.50/$1.50) but writes ~5x the output tokens because it always reasons, so on these short tasks it cost ~27% MORE than Large 3. Nano is the cheapest (−19%) and still beat Large 3 (52 vs 45).

**Mistral 5 refuses `temperature`** other than 1.0 (400 «temperature is controlled by reasoning_effort for this model», code 3051). A consumer that passes `temperature: 0` to a Mistral 5 model gets an error — docs/API.md says so. It also means runs are not deterministic; this is ONE run, variance not measured.

Not measured: Large 4 (the D-e6fb8d default), long inputs, tool-heavy agent loops, repeat runs.
