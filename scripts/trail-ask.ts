// F018.3 — ask the «Model Selection» Trail KB for the WHY layer of a model choice.
//   bun run scripts/trail-ask.ts "<question>"
// Needs TRAIL_API_KEY (vault secret, project ai-sdk; .env). Prints the KB's answer verbatim.
// The answer is ADVISORY: every price, region and capability still comes from inventory.json.
import { trailKbClient } from "../src/catalogue/trail-kb.ts";

const question = process.argv.slice(2).join(" ").trim();
if (!question) {
  console.error('usage: bun run scripts/trail-ask.ts "<question>"');
  process.exit(2);
}
try {
  const { answer } = await trailKbClient().chat(question);
  console.log(answer || "(the KB returned no answer)");
} catch (e) {
  console.error(`trail-ask: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
