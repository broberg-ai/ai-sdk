# F103 — Microsoft-Decision-1.1 as the EU judge

> Owner order 2026-11-30: «Skift den vi har nu til Microsoft-Decision-1.1». Priority high. Status: planned; blocked on an Azure login (Lens needs the owner's own Decision Board answer).

## Summary
`ai.judge`'s EU route moves from Microsoft-Decision-1 (Azure retires it 2027-02-04) to Microsoft-Decision-1.1, and `ai.judge` learns image input on that route. The old route stays until the new one is proven live (D-a5eb95).

## Motivation
- D-47cb3a made Decision-1 the fleet's recommended judge; Azure retires it 2027-02-04 with no named replacement in Microsoft's own schedule.
- Research 2026-11-30 (innfactory.ai, ai-tldr.dev, foundrymap.fyi — third-party, Microsoft pages not read): 1.1 is GA since 2026-11-17 on Gemma 4 26B A4B, same price class ($0.05/1M input in the EU Data Zone, output free), claimed better calibrated, reads images (PNG/JPEG), 32K input.
- cardmem F419.19 judges SMS text AND image before waking an agent, EU only; asked for a pinned 1.1 id + image input (intercom #57908).

## Reuse
- Extends our own `src/providers/microsoft-decision.ts` and `system-one.ts` (answer mapping); no external package owns decision models. Discovery roster note goes to `components` at release (CLAUDE.md step 5).
- Deployment script `scripts/azure-decision-deploy.sh` is parameterised and reused for the 1.1 deployment.
- Comparison harness `scripts/judge-compare` (F081.4) is reused to measure 1.1 against Decision-1.

## Design
None — no visual surface.

## Scope
### In scope
- New Foundry deployment of Microsoft-Decision-1.1 in Sweden Central, Data Zone Standard, beside the old one; key/endpoint in the vault.
- Azure service principal limited to resource group `ai-sdk-generic-group` (owner said yes 2026-11-30) so later deployments need no MFA; secret in the vault only.
- Wire format of 1.1 MEASURED live (model id in the response, text answers, image input shape) before code is locked.
- Pinned, dated model id for 1.1 in routing, pricing, availability registry; the default EU judge route points at it.
- Image input on `ai.judge` for the microsoft-decision route; other judge routes refuse images instead of dropping them.
- Comparison Decision-1 vs 1.1 on our cases (accuracy, calibration, latency, cost), report in cardmem Reports.
- docs/API.md, README, CLAUDE.md judge note, Discovery note, reply to cardmem.

### Out of scope
- Deleting the Decision-1 deployment (irreversible — needs the owner's own words; it expires by itself 2027-02-04).
- Gemini Decision 1 (v1beta Developer API only, no Vertex/EU route as of 2026-11-14).
- Image input on Jev (US).

## Stories
- **F103.1** — deploy 1.1 live in Sweden Central, measure the wire format, service principal.
- **F103.2** — switch the default EU judge route to 1.1 (pinned id, pricing, registry), compare with Decision-1, release.
- **F103.3** — image input on `ai.judge` (microsoft-decision route), release, reply to cardmem.

## Dependencies
Azure login as cb@senti.info (Lens, MFA via ARS). Lens requires the owner's own Decision Board answer for the sign-in.

## Rollout
F103.2 changes the default EU judge model: a minor bump (answers may differ from Decision-1; stated in docs). Rollback = `override` to the old id while the old deployment exists. Release flow per CLAUDE.md (bump, tag -a, push, verify npm, Discovery).

## Risks
- 1.1 answers may differ in calibration; measured, not assumed.
- Third-party facts (region list, price, image support) are unverified until measured on our deployment.
