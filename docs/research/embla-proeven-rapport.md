# Embla-prøven (F111) — rapport til Christian

Målt 7/12 2026 på cb-m1, Embla 1.1 (4-bit), 37 opgaver fra 19 af flådens sessioner. Alt kørte lokalt: kun 127.0.0.1:8080 blev kaldt, ingen data forlod maskinen. To kørsler (buzzalert og ai-sdk) gav samme resultat, opgave for opgave.

## Kort svar

Embla er brugbar til **mekaniske opgaver med fast form** (udtræk til JSON, sortering, oversættelse, tags, korte resuméer). Den er **ikke til at stole på** til opgaver hvor sproget og forståelsen er hele pointen: statusrapporter til dig, fejlforklaringer og korrektur. Ingen opgave faldt helt, men 13 af 37 blev kun delvist løst, og det ene "bestod"-svar jeg læste igennem (K4) var svagere, end maskinbedømmelsen siger. De øvrige bestod-svar har jeg ikke læst manuelt.

## Pr. kategori

| Kategori | Bestod | Delvist | Faldt | Vurdering |
|---|---|---|---|---|
| K3 Udtræk til JSON | 7 | 1 | 0 | God |
| K2 Sortering / klassifikation | 7 | 2 | 0 | God til enkel sortering |
| K4 Opsummering af tråd/log | 4 | 0 | 0 | Brugbar, med et øjekast |
| K9 Oversættelse da-en | 1 | 0 | 0 | God (kun 1 opgave) |
| K10 Tags / søgeord | 2 | 0 | 0 | God (kun 2 opgaver) |
| K5 Mailudkast i fast tone | 1 | 1 | 0 | Uafklaret (2 opgaver) |
| K7 Svar ud fra kilder med henvisning | 1 | 1 | 0 | Uafklaret (2 opgaver) |
| K1 Teknisk status til dig | 1 | 4 | 0 | Svag |
| K6 Forklar en fejl for en ikke-tekniker | 0 | 2 | 0 | Svag |
| K8 Korrektur af dansk | 0 | 2 | 0 | Svag |
| **I alt** | **24** | **13** | **0** | 0 tomme svar |

## Ægte eksempler

**Det den kan — udtræk til JSON (K3).** Input: en postfix-logliste. Svar: `{"to":"bruger@eksempel.dk","status":"deferred","dsn":"4.2.2","delay_s":8.4,"retry":true}`. Hvert felt er rigtigt, og den har selv set at 4.x.x betyder "prøv igen".

**Det den kan — oversættelse (K9).** Dansk markdown med wiki-link blev til engelsk, med overskrift, tal og `[[adgang-og-parkering]]` uændret.

**Det den ikke kan — status til dig (K1).** Input: en teknisk udrulningsstatus med to tal, 272 og 20. Forventet: konsekvens først, begge tal bevaret. Svar: *"Brugerne kan ikke logge ind i systemet. Batch 4 er kørt med 30 dages session. Ingen problemer for nuværende brugere."* Begge tal mangler, og første sætning påstår noget der ikke står i kilden (at brugerne ikke kan logge ind). Det er den farligste fejl: pænt dansk, forkert indhold.

**Det den ikke kan — fejlforklaring (K6).** Input: afvisningen "550 5.1.1 user unknown". Svar: *"midlertidig. Det er en midlertidig afvisning."* Rigtigt svar er permanent (brugeren findes ikke). Rent faktuelt forkert.

**Det den ikke kan — kilder med henvisning (K7).** Svaret var rigtigt i indholdet (aftenåbent til kl. 19 torsdag), men den skrev bogstaveligt `[n]` i stedet for `[2]`. Den følger formatet løst.

**Grænsetilfælde (K8, K3-05).** Ved korrektur rettede den "åben" og "spørgsmåler", men lod "undtaget søndag" stå (skulle være "undtagen"). Ved JSON skrev den teksten `"null"` i stedet for værdien null, og glemte feltet `afventer`.

## En ærlig advarsel om bedømmelsen

Bedømmelsen er maskinel og kigger på nøgleord, længde og form. Den fanger forkerte tal, men ikke forkert mening. Et K4-resumé blev bedømt "bestod", men svaret var rodet: det lod receptionen undersøge sagen i stedet for medarbejderen. Tallene er derfor et gulv for fejl, ikke et bevis for kvalitet. Opgaver pr. kategori er også få (2-9), så ingen enkelt kategori er et sikkert tal. Hver opgave er kørt én gang ved temperatur 0.

## Anbefaling

**Kan overtage lokalt, hvor data ikke må forlade huset:**
1. Udtræk af felter til JSON fra mails og logs (K3), med en kontrol af at svaret er gyldig JSON.
2. Enkel sortering i faste klasser (K2), men ikke hvor to formuleringer skal genkendes som samme spørgsmål.
3. Oversættelse og tags (K9, K10), og korte resuméer (K4) hvor et menneske kan kaste et blik på dem.

**Skal ikke overtage endnu:**
1. Statusrapporter og forklaringer til dig (K1, K6): den opfinder konsekvenser og tager fejl i fakta.
2. Korrektur (K8): den overser fejl.
3. Svar med kildehenvisning (K7) og mailudkast (K5): for få opgaver til at afgøre, og første udfald er blandet.

**Næste skridt hvis du vil videre:** kør de 13 delvise opgaver igen med en tydeligere prompt, og læs svarene igennem manuelt, før noget sættes i drift. At sætte Embla i drift i en app er en separat beslutning.

## Note om hastighed (ikke et kriterium)

Gennemsnit 15,7 sekunder pr. svar, længste 68 sekunder, cirka 10 minutter i alt for 37 svar. Modellen tænker først og svarer bagefter, og tænkningen fylder det meste.

## Hvor tallene står

- Resultat: `docs/embla/results/2026-12-07-ai-sdk-run.json` (ai-sdk, commit 8d0af27) og `2026-12-07-sdk.json` (buzzalert).
- Prøvepakken: `docs/embla/proevepakke.json`. Opgavekatalog: `docs/embla/opgaver.md`.
