# F115 — EU web search via eu.openrouter.ai (Exa EU)

## Why
ai-sdk's search providers (brave, cloudflare:ceramic/linkup/exa) cannot say where a query is served: `usage.region` is "unknown" for every search. Airina (buddy) and cardmem's `zdr` route both asked for search this month, and I had to tell them «do not claim EU for search». OpenRouter mailed 16 Dec 2026: web search now works on eu.openrouter.ai, running on Exa's EU endpoint, so «the whole request stays in Europe». We already route Claude/DeepSeek through eu.openrouter.ai (F097) and hold an OpenRouter key.

## What (to be measured before it is claimed)
1. Live probe: a chat/responses call on eu.openrouter.ai with `tools: [{ type: "openrouter:web_search" }]` (engine unset or exa), a Mistral model, read what comes back (citations? cost line? the host that answered).
2. If it works: expose it as an EU search option — either a search provider `openrouter:exa-eu` behind `ai.search` / `web_search`, or a `webSearch: true` flag on `ai.chat` for OpenRouter. Pick after the probe; the one that keeps `usage.region` honest wins.
3. `usage.region` = "eu" only if the answering host is eu.openrouter.ai AND the search ran there; never inferred from the mail alone.
4. Price: OpenRouter's web-search charge, read from its docs/usage.cost, in the pricing table.

## Not in scope
Web fetch (OpenRouter says it is still only on openrouter.ai, outside the EU). Changing the default search router for existing consumers without telling them.

## Reuse
Existing openrouter adapter (eu host, F097), search module (F078), region helpers (F042).

## Release
Waits on GitHub Actions (off since 9 Dec, F485) like the rest.
