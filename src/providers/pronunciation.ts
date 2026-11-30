// F051 — the pronunciation dictionary's substitution engine.
//
// Its own module because BOTH speech adapters need it and they need DIFFERENT halves:
// Azure wraps matches in SSML, ElevenLabs (which has no SSML) can only swap in an alias.
// One matcher, two renderers — a second copy would drift, and the security reasoning
// below is not something to repeat in two files.

/** One dictionary entry. `alias` says it differently; `ipa` says it in phonemes.
 *
 *  **`ipa` is NOT the "more precise" option for a FOREIGN word — measured 2026-09-04.**
 *  Christian listened to `workflow` as `ˈwɜːkfloʊ` through the da-DK voices jeppe and
 *  christel and reported: *"ikke korrekt engelsk med et sjovt mix"*. A Danish neural
 *  voice renders English phonemes through Danish phonology, so foreign IPA comes out a
 *  hybrid rather than English. The symbols are honoured; the accent is not.
 *
 *  So pick by what the word IS, not by which field sounds more exact:
 *  - a DANISH word the voice mispronounces → `ipa` does what you want.
 *  - an ENGLISH word inside Danish text → neither field is right yet. `alias` (spell it
 *    the way a Dane would say it) is the honest workaround today; a real engine switch
 *    is F051.2, and it is blocked on a listening test, not on code.
 *
 *  Dated on purpose. This is a measurement of two specific voices on one date, not a
 *  permanent property of IPA — Azure ships new voices, and the next reader deserves to
 *  see that it may have moved. */
export interface Pronunciation {
  /** The word as it appears in the text. Matched whole-word, case-insensitively. */
  word: string;
  /** Say this instead. Azure `<sub alias>`; ElevenLabs plain substitution. */
  alias?: string;
  /** Also match INSIDE a hyphenated compound — `AI` in `AI-agenter` (F051.3).
   *
   *  Danish puts abbreviations there constantly. cms measured their own articles:
   *  "AI-agenter" 13 times, "AI-native" 12, 60+ occurrences in all, every one read aloud
   *  as one mangled word. Christian heard it as "HTLM" and asked why AI was not spelled
   *  out too — it WAS, just never in a compound.
   *
   *  **Per entry, and defaulting to `false`, because the right answer depends on the
   *  word.** `AI` yes; `mail` no — a rule for `mail` must not fire inside `e-mail`.
   *  Measured rather than reasoned: `@broberg/speech-dictionary` ships the general
   *  loosening and pays exactly that price today. A single global answer is wrong for
   *  one of the two classes whichever way it is set, so the person who wrote the entry
   *  decides.
   *
   *  Default `false` is also the safe direction to be wrong in: flipping it would change
   *  the audio for every existing consumer IN SOUND, where there is no compile error, no
   *  red test and no log line to notice it by. */
  matchInCompounds?: boolean;
  /** IPA phonemes. Azure `<phoneme alphabet="ipa" ph>`. ElevenLabs cannot do this
   *  (it THROWS rather than silently skipping). See the type doc above before reaching
   *  for this on a foreign word. */
  ipa?: string;
  /** F051.2 — read the WHOLE word with another language's engine: Azure
   *  `<lang xml:lang="en-US">word</lang>`. A BCP-47 code ("en-US"). Alone — never together
   *  with `alias` or `ipa`. ElevenLabs and Mistral cannot switch language inside an
   *  utterance and THROW on it.
   *
   *  **Measured by ear 2026-11-30 (Christian, da-DK voices, one clip per case) — when to use it:**
   *  - `stylet`, `stylede` (English stem + Danish ending): right on **christel**, NOT right on
   *    **jeppe** in any variant tried.
   *  - `loopet`, `browseren`: whole-word `lang` is right on **jeppe**, but WRONG on **christel**
   *    (plain text is right for both).
   *  - `styling`, `compacting` (pure English words): plain text is already right on both.
   *  So there is no setting that is right for every voice and every word: choose it PER WORD
   *  and PER VOICE, and leave a word out when plain text already sounds right. There is NO
   *  stem/ending split (`<lang>style</lang>t`) — it was not right for either voice.
   *  A dated measurement of two voices, not a property of Azure: it may have moved. */
  lang?: string;
}

/** BCP-47 language tag as used in SSML `xml:lang` ("en-US", "da-DK", "en"). Deliberately
 *  strict — letters/digits and single hyphens only — so nothing that is not a tag can ever
 *  reach an attribute value. The renderer escapes it as well; this is the first of two doors. */
const BCP47 = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

/** XML-escape. Exported so the adapters escape text and attribute values with the SAME
 *  function — two escapers would eventually disagree, and the disagreement would be a
 *  hole rather than a cosmetic difference. */
export function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Reject a dictionary we cannot execute. Called by both adapters before any output.
 *
 *  Both `alias` and `ipa` on one entry is REFUSED rather than resolved: picking one
 *  silently is the success-shaped non-answer this repo spent two days removing, and the
 *  caller who wrote both has a belief about which applies that we cannot read. */
export function assertPronunciations(list: Pronunciation[] | undefined, provider: string): void {
  for (const p of list ?? []) {
    if (!p.word.trim()) {
      throw new Error(`${provider} adapter: a pronunciation entry has an empty "word".`);
    }
    if (p.lang !== undefined) {
      // F051.2 — `lang` is its own instruction. Mixing it with alias/ipa would pick one in
      // silence, the same success-shaped non-answer the alias+ipa rule below refuses.
      if (p.alias !== undefined || p.ipa !== undefined) {
        throw new Error(
          `${provider} adapter: pronunciation "${p.word}" sets lang together with ${p.alias !== undefined ? "alias" : "ipa"}. ` +
            `lang reads the whole word with another language's voice; alias/ipa say it differently. Pick one.`,
        );
      }
      if (!BCP47.test(p.lang)) {
        throw new Error(
          `${provider} adapter: pronunciation "${p.word}" has lang ${JSON.stringify(p.lang)}, which is not a BCP-47 ` +
            `language tag (e.g. "en-US"). Refused rather than written into the SSML.`,
        );
      }
      continue;
    }
    if (p.alias !== undefined && p.ipa !== undefined) {
      throw new Error(
        `${provider} adapter: pronunciation "${p.word}" sets BOTH alias and ipa. ` +
          `They are different instructions — alias says it differently, ipa says it in ` +
          `phonemes. Pick one.`,
      );
    }
    if (p.alias === undefined && p.ipa === undefined) {
      throw new Error(
        `${provider} adapter: pronunciation "${p.word}" sets neither alias nor ipa (nor lang), ` +
          `so there is nothing to say instead.`,
      );
    }
  }
}

/** Apply the dictionary in ONE pass, longest word first.
 *
 *  Both properties are load-bearing, and sequential `String.replace` calls break both:
 *
 *  - **Overlap.** "AI" and "broberg.ai" both occur in "broberg.ai". Replacing "AI"
 *    first destroys the longer match; longest-first in a single alternation lets the
 *    specific rule win at that position.
 *  - **Re-entry.** After inserting `<sub alias="A I">AI</sub>`, a later rule for a
 *    common word — `sub`, `alias`, `ph` — would match INSIDE the markup the first rule
 *    just wrote. One pass over the original string cannot do that.
 *
 *  `haystack` is expected to be ALREADY ESCAPED for the target format, so each search
 *  word is escaped the same way before matching: a word containing `&` appears as
 *  `&amp;` in the text and would otherwise never be found.
 */
export function applyPronunciations(
  haystack: string,
  list: Pronunciation[] | undefined,
  render: (entry: Pronunciation, matched: string) => string,
  escape: (s: string) => string = (s) => s,
): string {
  const entries = (list ?? []).filter((p) => p.word.trim().length > 0);
  if (entries.length === 0) return haystack;

  // Longest first. Sorting on the ESCAPED length, since that is what the regex sees.
  const sorted = [...entries].sort((a, b) => escape(b.word).length - escape(a.word).length);
  const byLower = new Map<string, Pronunciation>();
  for (const p of sorted) {
    const k = escape(p.word).toLowerCase();
    if (!byLower.has(k)) byLower.set(k, p); // first (longest) wins a duplicate spelling
  }

  // Whole-word via lookaround, NOT \b: \b is defined on word characters, so it behaves
  // wrongly around the dot in "broberg.ai". This also lets "AI" match after the dot —
  // which is exactly why longest-first matters rather than being an alternative to it.
  //
  // F051.3 — the hyphen is NO LONGER in the lookaround, and its being there was a
  // COINCIDENCE rather than a decision: the comment above justifies avoiding \b entirely
  // on the dot, and never mentioned `-` at all. It came along in the character class
  // without a line defending it, and it silently excluded every Danish compound.
  //
  // The hyphen decision now lives PER ENTRY, in the callback below, where the entry is
  // known. Still ONE pass over the text — splitting it into a pass per entry would
  // reintroduce the overlap bug that longest-first exists to prevent.
  const alternation = sorted.map((p) => escapeRegex(escape(p.word))).join("|");
  const re = new RegExp(`(?<!\\w)(${alternation})(?!\\w)`, "gi");

  return haystack.replace(re, (matched: string, _g1: string, offset: number) => {
    const entry = byLower.get(matched.toLowerCase());
    if (!entry) return matched;
    if (!entry.matchInCompounds) {
      // Adjacent to a hyphen and not opted in → leave it exactly as it was before
      // F051.3. This is what keeps a rule for "mail" out of "e-mail".
      if (haystack[offset - 1] === "-" || haystack[offset + matched.length] === "-") return matched;
    }
    return render(entry, matched);
  });
}
