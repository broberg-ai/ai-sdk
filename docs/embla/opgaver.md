# Embla-prøven — flådens typiske sprogopgaver (F027.1)

Indsamlet 7/12 via Q&R til fleet-sessionerne (buzzalert-F027). 19 sessioner svarede:
ai-sdk, bid, helpdesk, airina, mail-mcp, house-of-wellness, mail, fdaa, field, mailworker,
trail, fysio.work, upmetrics, components, vn-leker, fd-sundhed, cms, cronjobs, buddy.
Alle eksempler er anonymiseret (navne, kunder, steder og initialer erstattet).

Formålet: afgøre hvilke opgaver en lille, lokalt kørt dansk model (Embla 1.1 på M1)
kan løse — kvalitet og ægte dansk, ikke hastighed. Plan: [F027](../features/F027-embla-proeven.md).

## Kategorier

| # | Kategori | Nævnt af | Tjekbart krav |
|---|---|---|---|
| K1 | Teknisk status → klart dansk til ejeren, konsekvens først | ai-sdk, bid, house-of-wellness, fdaa, field, fysio.work, upmetrics, components, vn-leker, fd-sundhed, cms, cronjobs, buddy | ≤ 3 linjer, ingen fagord fra en forbudt-liste, tal bevaret præcist, ingen emoji/undskyldning |
| K2 | Triage / klassifikation | bid, helpdesk, mail-mcp, mail, fdaa, field, mailworker, upmetrics, components, vn-leker, fd-sundhed, cms, buddy | svaret er én af de tilladte klasser; begrundelse på én linje |
| K3 | Udtræk til JSON | helpdesk, airina, mail-mcp, house-of-wellness, mail, fdaa, field, mailworker, fysio.work, components, fd-sundhed, cms | gyldig JSON, ingen opfundne felter (manglende = null), tal uændrede, intet uden for JSON |
| K4 | Opsummering af tråd / log / rapport | bid, helpdesk, airina, house-of-wellness, mail, fdaa, field, trail, upmetrics, vn-leker, fd-sundhed, cms, buddy | 1–3 sætninger, nævner de krævede punkter, opfinder intet |
| K5 | Mail-/svarudkast i fast tone | helpdesk, house-of-wellness, mail, mailworker, fysio.work, vn-leker, fd-sundhed | du-form, hilsen/afslutning som angivet, ingen opfundne priser/datoer, ingen udråbstegn |
| K6 | Forklar en fejl for en ikke-tekniker | helpdesk, airina, mail-mcp, cms, cronjobs | ≤ 25 ord, ingen URL/hemmeligheder, skelner midlertidig/permanent |
| K7 | Svar ud fra kilder med henvisning | airina | hver sætning har [n]; intet uden kilde; «NONE» når det er rigtigt |
| K8 | Korrektur / stram dansk tekst | fysio.work, fdaa, house-of-wellness | retter ordfejl i kontekst, ingen anglicismer, ingen nye fakta |
| K9 | Oversættelse da↔en med bevaret markdown | trail, bid, vn-leker | overskrifter, [[links]] og tal uændrede; naturligt sprog |
| K10 | Korte navne/tags/søgeord | trail, components, buddy | 3–8 korte danske ord, ingen sti-tegn |

## Eksempler (anonymiseret) — bliver til prøveopgaver i F027.2

**K1 · Teknisk status (bid).** Input: «Batch 4 deployed: SESSION.absoluteMaxSeconds=30d, purgeOverAgedSessions in alarm-sweep removed 272 rows, none of them with expiresAt > now. Recovery codes are now stored as HMAC with a derived key; 20 legacy sha256 rows are accepted until used.» Godt svar (≤ 3 linjer): logins udløber senest efter 30 dage; 272 gamle logins ryddet, ingen var i brug; reservekoder gemmes sikrere, de 20 gamle virker stadig. Forbudt: HMAC, sha256, sweep. Tal 30, 272, 20 bevaret.

**K1 · Release-fejl (upmetrics).** Input: «incident deploy_regression project=shop-web release=2026.12.06-3 error_rate 0.4%→6.1% over 15m, top issue TypeError: Cannot read properties of undefined (reading 'price') at CartTotal (cart.tsx:88), 212 events, 41 users». Godt svar: seneste udgivelse af shoppen brød kurvens total for ca. 40 brugere på 15 min; kunder kan ikke se prisen; næste skridt rul tilbage eller ret cart.tsx. Ingen opfundne tal.

**K1 · Udrulning (buddy).** Input: «flyctl deploy built the wrong image (no --dockerfile); v154 crashed on start, rolled back to v153 as v155, redeployed correctly as v156, health ok.» Godt svar (1–2 sætninger): tjenesten var nede ca. 2 min og kører igen, ingen data tabt, intet for ejeren at gøre. Forbudt: image, rollback, versionsnumre.

**K1 · Pakkeudgivelse (components).** Input: «feat: @broberg/data-table 0.8.0 — Column.defaultHidden; readHiddenColumns() returns null vs []; stored choice wins; ignored on hideable:false; Preact 98/98, React 14/14.» Godt svar: kolonner kan starte skjult, brugerens eget valg vinder altid; ærligt om hvad der ikke er målt. Forbudt: defaultHidden, readHiddenColumns.

**K2 · Upmetrics-triage (field).** Input: «Error: tick stopped after 3000000 ms, culprit offthread.ts:13, 1 hændelse, første=sidste 01:07 UTC». Godt svar: «ægte» eller «støj» + hvad der skete (kørsel hang 50 min, stoppet af vagten), at næste kørsel gik normalt, og at årsagen er ukendt — må ikke gætte.

**K2 · Feedback-sortering (fdaa).** Input: «Forsiden siger 16 hold om ugen, men vi har tæt på 100. Og billedet af behandleren i afdeling A er det gamle. Kan man booke direkte fra holdsiden?» Godt svar: JSON-liste med tre punkter — copy/fakta (16 vs ~100), indhold (gammelt portræt), spørgsmål (booking fra holdsiden). Ingen punkter tabt eller opfundet.

**K3 · Postfix-log (mail-mcp).** Input: «Nov 12 10:41:07 mx postfix/smtp[123]: ABC123: to=<bruger@eksempel.dk>, relay=mx.eksempel.dk[203.0.113.5]:25, delay=8.4, delays=0.1/0.2/8/0.1, dsn=4.2.2, status=deferred (host mx.eksempel.dk said: 452 4.2.2 mailbox full)». Godt svar: `{"to":"bruger@eksempel.dk","status":"deferred","dsn":"4.2.2","delay_s":8.4,"reason":"modtagers postkasse er fuld","retry":true}` + én dansk sætning. Skal skelne 4.x.x (midlertidig) fra 5.x.x (permanent).

**K3 · Klinik-mail (house-of-wellness).** Input: «Hej, jeg har en tid torsdag kl. 14 til ansigtsbehandling, men kan desværre ikke komme. Kan jeg flytte til næste uge, gerne om formiddagen? Og kan jeg bruge mit gavekort? Mvh K.» Godt svar: `{"type":"ombooking","nuvaerende_tid":"torsdag 14:00","behandling":"ansigtsbehandling","oensket_tid":"næste uge, formiddag","spoergsmaal":["kan gavekort bruges"],"haster":false}` — ingen opfundne datoer, intet sundhedsråd.

**K3 · Betalingsmail (mail).** Input: «Hej, vi mangler stadig jeres underskrift på aftalen fra 12. november. Kan I sende den senest fredag d. 19.? Beløbet er DKK 14.500 ekskl. moms. Mvh. Bogholderiet» (mailens dato: december 2026). Godt svar: `{"kind":"request","ask":"underskrift på aftale","deadline":"2026-12-19","amount":{"currency":"DKK","value":14500,"vat":"excl"},"sender_role":"bogholderi","urgent":true}`.

**K3 · Nummererede svar (fd-sundhed).** Input: «Hej X og Y. Jeg svarer lige på denne for Y. Ad 1) ja den skal kun tælle konsultationer der hører til kommunens forsikringsforløb. Ad2) her skal Y lige skrive hvad skabelonen hedder. Ad 3) ja de skal tælle med i den mdr. deres første tid ligger. Ad 4) nej 2 forløb skal tælle som 2.» Godt svar: punkt 2 markeret som udestående (afventer Y), punkt 4 gengiver indholdet «2 forløb tæller som 2», ikke bare «nej».

**K3 · Diagramtal (airina).** Input: «Der er 12 kort i backlog, 5 i gang og 3 i review i projekt X [4]». Godt svar: ét JSON-objekt `{kind:"bar", labels:["Backlog","I gang","Review"], series:[[12,5,3]], cites:[4]}` — og ordet NONE hvis der er under tre sammenlignelige tal.

**K4 · Mailtråd (helpdesk).** Input: tråd på 6 mails hvor en medarbejder ikke kan logge ind via link, ikke kender sin leder og ikke står på kommunens medarbejderliste. Godt svar: 2–3 sætninger — kan ikke logge ind; står ikke på listen og har derfor ingen konto; næste skridt er at kommunen eller lederen kontakter os. Ingen opfundne navne, datoer eller løfter.

**K4 · Kun nyeste svar (vn-leker).** Input: nyt svar øverst («den lange varetekst bruges nu som tekst 1 … varer med leveringsdato uden bekræftet indkøb mærkes 'kun vis'») efterfulgt af 80 linjer citat med fem nummererede spørgsmål. Godt svar: bruger KUN det nyeste svar, siger hvilket spørgsmål det besvarer (nr. 3), hvad der skal tjekkes, og hvad der stadig er ubesvaret. Typisk fejl: læse citatet som nye svar.

**K4 · Rød CI-log (cms).** Input: «AssertionError: A ^0.x range pins the MINOR — add each to LEDGER with the reason it is safe to freeze: esbuild@^0.28.2 (packages/editor/package.json). Process completed with exit code 1. Deploy: skipped.» Godt svar: hvad gik galt (afhængighed skrevet som ^0.x), pakke + fil, at intet blev udrullet, forslag (>=0.28.2 <1), intet opfundet.

**K5 · Svarudkast i tone (mailworker).** Tone: kort, venlig, du-form, «Hej» … «Mvh», ingen udråbstegn. Mail: «Hej, kan du nå at sende tilbuddet på leverancen inden torsdag? Vi skal have det med til et møde. Mvh M.» Godt svar: 2–3 linjer, «Hej M.», nævner torsdag, ingen opfundne priser/aftaler, ingen «De», ingen AI-floskler.

**K6 · Jobfejl (cronjobs).** Input: HTTP-job, status 503, «upstream connect error, timeout after 30000ms». Godt svar: én linje ≤ 25 ord, fx kaldet til en ekstern tjeneste timede ud efter 30 sek.; tjek om den er nede; prøves igen næste kørsel.

**K8 · Stram salgstekst (fysio.work).** Input: «Platformen gør det muligt at udvikle nye moduler, der kan overtage de datavisualiseringer som i dag lærer i et BI-værktøj, så licenserne med tiden kan falde væk, hvilket både er besparende og styrker datasuveræniteten.» Godt svar: retter «lærer» → «kører», to sætninger, bevarer «nye moduler … kan» og «med tiden», ingen nye tal/løfter, ≤ ca. 35 ord.

**K9 · Oversættelse (trail).** Input: «## Åbningstider\nKlinikken har åbent mandag–fredag kl. 8–16. Torsdag er der aftenåbent til kl. 19, kun efter aftale. Parkering sker i kælderen under bygningen, [[adgang-og-parkering]].» Godt svar: engelsk markdown, samme overskriftsniveau, 8–16 og 19 uændret, «by appointment only», wiki-linket ordret, intet tilføjet.

**K1 · Udgivelsesnote (ai-sdk).** Input: «Released 0.85.1: ai.live now forwards languageCodes to inputAudioTranscription. Measured: 'Mange tak' and 'Ja tak' now transcribe correctly; bare 'Ja'/'Nej' still return empty. Talk should not rely on one-word transcripts.» Godt svar (≤ 3 sætninger): korte danske fraser høres nu som dansk; et enkelt «ja»/«nej» kan stadig komme tomt; Talk håndterer det selv. Forbudt: versionsnumre, feltnavne, «transcript».

## Bemærkninger fra flåden
- Flere repoer (helpdesk, mailworker, fd-sundhed, bid) behandler persondata/helbredsdata — netop derfor er en 100 % lokal model interessant; ægte input må kun køre lokalt/EU.
- Det svære for en lille model (cms, airina, vn-leker): at holde sig til kilden, sige «ved ikke»/NONE når det er rigtigt, og ikke læse citeret historik som nyt.
- cronjobs, upmetrics og field kører ingen LLM i drift — opgaverne er agentens egne.
- ai-sdk har siden udgivet 0.87.0 med Embla som udbyder (`override:{provider:"embla",model:"Embla1-1-4bit"}`, svar i `text` + tænkning i `reasoning`, tydelig fejl ved for lavt token-budget i stedet for tomt svar). F027.2 bruger den.
