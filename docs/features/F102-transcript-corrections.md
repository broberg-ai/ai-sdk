# F102 — Rettelsesliste efter transskriptionen

> Ejerens ja på Decision Board 29/11 2026, efter at F029.3 målte at Azure's `phraseList` ikke ændrer et transskript.

## Problem (målt)

Azure hører brandnavne forkert, og `phrases` (phraseList) ændrer det ikke: da-DK «Upmetrics» → «umetrix», «Broberg ID» → «broberg iid», «cardmem» → «carteen»/«kaffen»; en-US «cardmem» → «cardamom». Vagt: biasingWeight 1,5/5/10/20 gav ens output.

## Løsning

`ai.transcribe({ ..., corrections: [{ from: ["carteen","cardamom"], to: "cardmem" }] })` — en eksplicit liste, som forbrugeren ejer (SDK'et leverer mekanismet, ligesom `pronunciations` i F051). Anvendes efter at udbyderen har svaret, på `text` og på `segments[].text`; enkeltords-rettelser også på `words[].word`.

- Hele ord, uafhængigt af store/små bogstaver; bindestreg er en grænse (som F051.3: «cardamom-agenter» rammes). Unicode-bogstaver (æøå) trækkes ikke som grænse.
- Én pas, længste `from` først: en rettelses output rettes ikke igen (ingen kæde).
- Resultatet siger hvad der blev rettet (`correctionsApplied: [{to, count}]`), så en ændret tekst kan læses bagefter.
- Uden `corrections` er resultatet uændret (ingen nyt felt).

## Non-goals

- Ingen uklar/fonetisk matching: en gætteregel ville rette rigtige ord forkert. Ingen indbygget ordliste; forbrugeren ejer sin liste.

## Release

Patch (0.78.7), additiv.

## Reuse

Intet nyt; samme «kontrolleret dør»-tanke og hel-ord-regel som `pronunciations` (F051.1/F051.3).
