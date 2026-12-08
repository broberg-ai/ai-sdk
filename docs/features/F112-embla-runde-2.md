# F112 — Embla-prøven, runde 2

## Hvorfor
Runde 1 (F111, rapport 7/12) gav 24 bestået / 13 delvist / 0 faldt på 37 opgaver. Ejeren 8/12: «Kør test igen med tydeligere prompts og gerne se på mail udkast og svar ud fra kilder.» Mailudkast (K5) og kildesvar (K7) havde kun 2 opgaver hver, så rapporten kunne ikke afgøre dem. Nogle delvise resultater skyldes måske prompten eller den stramme bedømmelse, ikke modellen.

## Hvad
1. De 13 delvise opgaver får en tydeligere prompt (ét tydeligt krav ad gangen, et eksempel på formatet). Den oprindelige prompt beholdes i pakken, så de to runder kan sammenlignes.
2. K5 og K7 udvides til mindst 8 opgaver hver, bygget på anonymiserede eksempler fra kataloget.
3. Alt køres lokalt på cb-m1 gennem ai.chat (provider embla), samme runner og grader som F111.
4. Svarene i K5 og K7 læses igennem af mennesker og vises side om side, fordi maskinbedømmelsen kun ser form.
5. Tillæg til rapporten med tallene før/efter og en ærlig anbefaling.

## Ikke med
- Eftertræning (parkeret 7/12), og at sætte Embla i drift i en app.
- Hastighed som kriterium.

## Bedømmelse
Maskinel først; K5/K7 yderligere håndlæst. Hvis en opgave kun bliver bedre fordi grader-kravet blev lempet, skrives det i rapporten.

## Reuse
- Runner, grader og pakke fra F111 (scripts/embla, docs/embla). Ingen ny pakke.
- Rapporten lægges i cardmem som tillæg til embla-proeven-rapport.

## Afhængigheder
- Embla kører på cb-m1 (launchd dk.broberg.embla, 127.0.0.1:8080).
