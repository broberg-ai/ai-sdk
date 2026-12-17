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
