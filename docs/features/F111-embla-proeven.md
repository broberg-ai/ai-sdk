# F027 — Embla-prøven: dansk, lokal model mod flådens typiske opgaver

## Hvorfor
Ejeren 7/12: test af noget der er ægte dansk og lokalt drevet — ikke hastighed. Embla 1.1 (Sevren, København, MIT, ~1B aktive/9,5B MoE, MLX 4-bit) kører allerede på M1 via embla-metal (launchd `dk.broberg.embla`, `127.0.0.1:8080/v1`, OpenAI-kompatibel, ingen auth, kun localhost). Spørgsmålet er hvilke af flådens hverdagsopgaver den faktisk kan løse på ordentligt dansk.

## Hvad
1. **Opgaverne indsamles fra flåden** (F027.1): en Q&R til de åbne sessioner — «hvilke 3-5 sprogopgaver laver du ofte, hvor en lokal dansk model kunne være nok?» — samlet til et katalog med kategorier (omskrivning til ejeren, klassifikation/triage, opsummering, udtræk til JSON, mail-udkast, Decision Board-spørgsmål i klart dansk, kodeforklaring, faktaspørgsmål om Danmark, kapacitets-selvbeskrivelse).
2. **Prøvepakken + køreren** (F027.2): en fil med 30-50 anonymiserede opgaver, hver med en forventning der kan tjekkes (form, nøgleord, forbudte ord, JSON-skema, rigtigt svar). Et script kører dem mod Embla lokalt, gemmer svar + tænkning, og bedømmer det der kan bedømmes maskinelt.
3. **Rapporten til ejeren** (F027.3): pr. kategori — bestod/delvist/faldt, med 2-3 ægte eksempler, og en anbefaling af hvilke opgaver Embla kan overtage lokalt.

**Katalog (F027.1):** [docs/embla/opgaver.md](../embla/opgaver.md) — 19 sessioners svar i 10 kategorier.

## Ikke med
- Hastighedsmåling som kriterium (noteres kun).
- At sætte Embla i drift i Buzz eller andre produkter — det er en senere beslutning på rapporten.

## Bedømmelse
Maskinel først (skema, nøgleord, længde, sprog=dansk). Det der kræver skøn, vises side om side for ejeren i rapporten frem for at lade en sky-model dømme — prøven skal forblive lokal.

## Reuse
- @broberg/ai-sdk — Embla-provider bestilt hos ai-sdk (via components #61740). Prøven bruger den når den er ude.
- Q&R-skill (cardmem_broadcast + cardmem_q_r) til at indsamle opgaverne — intet nyt værktøj.
- Rapporten som cardmem-rapport/artifact via cardmem, ikke en løs fil.

## Afhængigheder
- embla-metal kørende på M1 (✓ 7/12).
- ai-sdk Embla-provider (venter; F027.2 kan starte mod /v1 direkte og skiftes over).
