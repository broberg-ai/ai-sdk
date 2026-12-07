# F109 — FLUX 3.1 Image (BFL, EU) in `ai.image`

> Owner order 2026-12-07: «Der er kommet en flux 3.1 ud opdater til den så vi er med». Priority high. Effort S.

## Summary
Make `ai.image({ prompt, override:{ provider:"bfl", model:"flux-3.1-image" }, allowFloating:true })` work on BFL's EU host, priced and documented, next to `flux-3-image` and `flux-3-image-klein`.

## Measured before planning (2026-12-07)
- BFL's own `https://api.eu.bfl.ai/openapi.json` lists `POST /v1/flux-3.1-image` («Generate or edit an image with FLUX 3.1»), schema `Flux31ImageInputs`: the same fields as FLUX 3 (`prompt`, `images` up to 10, `width`/`height` 250 000–16 822 272 px within 8:1, `resolution` incl. 1k/2k/4k and 1MP–16MP, `aspect_ratio`, `safety_tolerance`, `version` = `latest` only) **plus** `mode` (fast | quality, default quality), `output_format` (jpeg | png), `mask`, `bounding_boxes`.
- Today's adapter matches FLUX 3 by the prefix `flux-3-image`; `flux-3.1-image` does NOT start with it, so a 3.1 call would fall into the FLUX 2/finetune branch and be refused. That is the defect to fix.
- `version` is the constant `latest` → the route floats like FLUX 3: it belongs in `LATEST_ONLY_ROUTES` and needs `allowFloating:true`.

## Reuse
The existing BFL adapter (`src/providers/bfl.ts`): same submit → poll → EU-host check → reported credits. Price from BFL's reported cost (costBasis `reported`); the media-pricing row is only the fallback, measured.

## Design
None — no visual surface.

## Scope
In: route + body (prompt, images, width/height, safety_tolerance, output_format jpeg/png), floating registration, measured price row, docs, release, Discovery.
Out (until someone asks): `mask` / `bounding_boxes` editing, `mode:"fast"` (would need a new `ImageInput` field).

## Stories
- **F109.1** — `flux-3.1-image` live on EU, measured cost, docs, released.

## Rollout
Additive, minor bump; no default changes.
