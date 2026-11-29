# F101 — Tom chatStream-succes fra ræsonneringsmodeller via OpenRouter

> Kilde: fejlrapport fra cardmem, intercom #57420, 29/11 2026 (D-bbeebd: bestilt arbejde i et system vi ejer).

## Fund (cardmems målinger, ikke vores — gentages ikke før vi har målt selv)

- `@broberg/ai-sdk` 0.78.1, `chatStream`, `override {model:'deepseek-flash-latest'}` → eu.openrouter.ai, serveret `deepseek/deepseek-v4-flash-0731`.
- Modellen tænker som standard: hvert delta har `reasoning` / `reasoning_details`, `content` er "". Tænkningen tæller mod `max_tokens` (900), så hele budgettet går til tænkning og indholdet når aldrig at starte.
- Adapteren dropper `reasoning` tavst, så kalderen ser en tom, vellykket stream (finish 'stop', usage 900 tokens).
- 10 kald direkte mod eu.openrouter.ai, max_tokens 900: default 2/10 tomme; `reasoning:{enabled:false}` 1/10; `reasoning:{effort:'low'}` 0/10. Med større tool-resultater er raten højere.
- I dag kaster `reasoningEffort` på OpenRouter: «reasoningEffort is a Mistral option».

## Scope

1. `reasoningEffort` når OpenRouter som `body.reasoning` (`none` → `{enabled:false}`, ellers `{effort}`), i stedet for at kaste.
2. Ræsonnerende DeepSeek V4-modeller på OpenRouter får en afgrænset standard (`low`), samme mønster som Mistral Large 4 i dag.
3. Aldrig en tavs tom succes: ser vi `reasoning` men ingen tekst og ingen tool-kald, afsluttes streamen med finish `length` (ikke `stop`); ikke-streaming `chat` kaster en klar fejl der nævner at tænkningen opbrugte budgettet.

## Non-goals

- Ingen ændring for Mistral eller andre udbydere. Ingen automatisk hævning af maxTokens.

## Release

Patch (0.78.6): ny adfærd er additiv for dem der aldrig satte reasoningEffort; den tomme succes bliver til `length`/fejl, som er det rigtige svar. cardmem adopterer samme tur.

## Reuse

Intet nyt: genbruger det eksisterende `reasoningEffort`-felt og samme default-mønster som `REASONS_BY_DEFAULT` for Mistral (F074.3/F085.5).
