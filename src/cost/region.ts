// F042 — where did the data actually go?
//
// The obvious implementation of this file is a table keyed on provider name, and it
// would LIE for three of our adapters in the direction that matters. vertex, azure and
// bfl are EU by default and by intent — that is why they exist — but each takes an
// override (a GCP region, an Azure region, a base URL), so a consumer can point them
// outside the EU while the provider name stays the same. A residency field that is
// right by default and wrong precisely when someone changed something is worse than no
// field at all, because it gets trusted.
//
// So the rule here is: the region is a property of the ENDPOINT WE CALLED. For the
// adapters whose host is fixed in code, that derivation collapses to a constant (this
// file). For the three that vary, the adapter passes the locator it actually used.

/** Coarse data-residency of the endpoint a call went to.
 *
 *  - `"eu"`  — EU/EEA. **The only positive residency claim.** Nothing else is folded
 *              in: an adequacy decision is not EU residency, so the UK, Switzerland
 *              and Canada are deliberately NOT `"eu"` here.
 *  - `"us"`  — United States.
 *  - `"cn"`  — China.
 *  - `"unknown"` — we genuinely cannot say: an aggregator that picks its own upstream,
 *              or a region string we do not recognise.
 *
 *  **`"unknown"` is NOT a synonym for safe.** `region !== "us"` is not an EU check —
 *  it passes every OpenRouter call. Only `region === "eu"` may be treated as EU-resident.
 */
export type Region = "eu" | "us" | "cn" | "unknown";

/** Region by HOST — the primary derivation, because it reads the thing that actually
 *  decides: the URL we are about to call.
 *
 *  The first version of this module keyed on provider NAME and carved out three
 *  adapters as "the configurable ones". That carve-out was wrong: `mistralAdapter`
 *  and `deeplAdapter` also take a `baseUrl`, so pointing Mistral — our designated
 *  personal-data route — at a non-EU gateway still reported `region: "eu"`. A false
 *  EU claim, in the module written to prevent false EU claims. Found in review of
 *  F042 itself, which is the honest place to record it.
 *
 *  An unlisted host is "unknown", never a guess: a custom gateway is exactly the case
 *  where we cannot know, and the whole contract is that only "eu" is a claim. */
const HOST_REGION: Record<string, Region> = {
  "api.mistral.ai": "eu",
  "api.deepl.com": "eu",
  "api-free.deepl.com": "eu",
  "api.eu.bfl.ai": "eu",
  // F106 — Google Cloud TTS EU endpoint: Google's endpoints doc says data at rest and in use stays within the
  // European boundary when a regional endpoint is used (read 2026-12-03, page itself ~275 days old). Derived from
  // the host, so a call pointed at the global host reports "unknown", never "eu".
  "eu-texttospeech.googleapis.com": "eu",
  "api.openai.com": "us",
  "api.anthropic.com": "us",
  "api.deepinfra.com": "us",
  "generativelanguage.googleapis.com": "us",
  "api.elevenlabs.io": "us",
  "fal.run": "us",
  "queue.fal.run": "us",
  "api.deepseek.com": "cn",
  // F066 — TypeSafe (Jev). "The Services are hosted in the United States" (their privacy
  // policy, read 2026-10-01). MEASURED TRAP: a live call answered through Cloudflare's
  // COPENHAGEN edge (cf-ray …-CPH). That is where the TLS terminated, not where the data
  // is processed — a host behind a CDN cannot have its residency read off the edge.
  "api.typesafe.ai": "us",
  // F070 — Recraft. We have not found where it processes data (read 2026-10-07), so
  // "unknown": only "eu" is a residency claim, and we will not invent one.
  "external.api.recraft.ai": "unknown",
  // Aggregators: the host is theirs, the upstream is not ours to know.
  "openrouter.ai": "unknown",
  // F097 — OpenRouter EU in-region routing (Business plan): requests «go only to provider
  // endpoints in Europe … never fall back to a provider outside it» (OpenRouter, 2026-11-18).
  // A promise from a US company under its DPA, not something we can inspect — the same
  // footing as the other host-derived "eu" rows.
  "eu.openrouter.ai": "eu",
  "router.requesty.ai": "unknown",
};

/** Region of the endpoint a call will actually hit. Never throws — a residency
 *  reading must not be able to break a call that already succeeded. */
export function regionOfHost(hostOrUrl: string | undefined): Region {
  if (!hostOrUrl) return "unknown";
  // A BARE HOSTNAME IS VALID INPUT. The first version required a full URL, so
  // regionOfHost("api.mistral.ai") — the most natural thing to hand a function with
  // that name — answered "unknown", and a fail-closed guard built on it rejected
  // EVERYTHING including the one EU route. Found by components immediately after we
  // shipped the warning about the same trap in regionOfProvider: we fixed the
  // name-keyed function and left the host-keyed one with the identical shape.
  const trimmed = hostOrUrl.trim();
  if (!trimmed) return "unknown";
  let host = "";
  try {
    host = new URL(trimmed).host;
  } catch {
    /* not a URL — handled below */
  }
  // A SUCCESSFUL PARSE IS NOT A USABLE HOST. new URL("api.mistral.ai:443") does NOT
  // throw: it reads "api.mistral.ai:" as a SCHEME and "443" as the path, and hands back
  // host === "". So the catch never ran and the answer was "unknown" — a call that
  // succeeded and told us nothing, which is the shape this whole module keeps removing.
  // Falling through on an empty host is the difference between "parsed" and "answered".
  if (!host) {
    // Read it as a host: take only the authority, so "api.mistral.ai/v1" and
    // "api.mistral.ai:443" both resolve, and drop any credentials before the @.
    host = trimmed.split("/")[0]!.split("@").pop()!.split(":")[0]!;
  }
  host = host.toLowerCase();
  // Exact match only — never a suffix test. "api.mistral.ai.evil.com" must not inherit
  // Mistral's EU claim, and an endsWith() check is how that would happen.
  return Object.hasOwn(HOST_REGION, host) ? (HOST_REGION[host] as Region) : "unknown";
}

/** Adapters whose endpoint is FIXED in code — there is no config that moves them, so
 *  the provider name IS the region. Anything absent here must pass its region
 *  explicitly; the fallback is `"unknown"`, never a guess in the reassuring direction. */
const FIXED_PROVIDER_REGION: Record<string, Region> = {
  // NB: mistral and deepl are deliberately ABSENT — both take a config.baseUrl, so
  // their region is a property of the URL, not of the name. They derive via
  // regionOfHost. Anything left here genuinely cannot be moved by config.
  openai: "us",
  anthropic: "us",
  // generativelanguage.googleapis.com is Google's GLOBAL endpoint, not a US-pinned one.
  // We report "us" rather than "unknown" because it is certainly not EU-resident, and
  // the honest error direction for a residency field is away from an EU claim. Vertex
  // (below, region-pinned) is the route to use when EU residency is required.
  gemini: "us",
  deepinfra: "us",
  fal: "us",
  elevenlabs: "us",
  // api.deepseek.com — People's Republic of China. No EU adequacy decision at all,
  // which is a materially different position from the US, hence its own value.
  deepseek: "cn",
  // Aggregators: they choose the upstream provider per request, so the region is not
  // ours to know. Reporting anything else here would be inventing a fact.
  openrouter: "unknown",
  requesty: "unknown",
};

/** GCP + Azure region names we recognise as EU/EEA. Norway is EEA and counts.
 *  Switzerland and the UK are deliberately absent — adequate, but not EU/EEA. */
const EU_REGION_NAMES = new Set([
  // Azure
  "westeurope",
  "northeurope",
  "swedencentral",
  "francecentral",
  "francesouth",
  "germanywestcentral",
  "germanynorth",
  "norwayeast",
  "norwaywest",
  "polandcentral",
  "italynorth",
  "spaincentral",
  // Google Cloud, read 2026-12-31 on cloud.google.com/compute/docs/regions-zones. By name, never by the
  // `europe-` prefix: europe-west2 is London and europe-west6 is Zurich. A new region is "unknown" until added.
  "europe-central2", // Warsaw
  "europe-north1", // Hamina
  "europe-north2", // Stockholm
  "europe-southwest1", // Madrid
  "europe-west1", // St. Ghislain, Belgium
  "europe-west3", // Frankfurt
  "europe-west4", // Eemshaven
  "europe-west8", // Milan
  "europe-west9", // Paris
  "europe-west10", // Berlin
  "europe-west12", // Turin
]);

const US_REGION_NAMES = new Set([
  // Azure
  "eastus",
  "eastus2",
  "westus",
  "westus2",
  "westus3",
  "centralus",
  "northcentralus",
  "southcentralus",
  "westcentralus",
]);

/** Classify a provider REGION STRING — a Vertex/GCP location like `europe-west1`, or
 *  an Azure region like `westeurope`. Anything unrecognised is `"unknown"`: a region
 *  name we have never seen is exactly the case where guessing is most tempting and
 *  least defensible. Never throws — a residency reading must not be able to break a
 *  call that already succeeded. */
export function classifyRegionName(name: string | undefined): Region {
  if (!name) return "unknown";
  const n = name.trim().toLowerCase();
  if (!n) return "unknown";
  // A Region value passed straight back in. "eu" is what this function RETURNS and
  // what a consumer compares against, so handing it in is the obvious mistake — and
  // answering "unknown" to "eu" is the kind of confident wrong answer this module
  // keeps having to remove. Identity is the honest reply.
  if (n === "eu" || n === "us" || n === "cn" || n === "unknown") return n as Region;
  // GCP-style us-central1, … — every `us-` region is in the US. `europe-` is NOT all EU, so those are listed by name.
  if (n.startsWith("us-")) return "us";
  if (EU_REGION_NAMES.has(n)) return "eu";
  if (US_REGION_NAMES.has(n)) return "us";
  return "unknown";
}

/** Region for an adapter whose endpoint is fixed. Unknown provider → `"unknown"`.
 *
 *  **DO NOT BUILD A RESIDENCY GUARD ON THIS.** Use {@link regionOfHost} on the base URL
 *  the call will actually use. Found by a consumer building exactly that guard (super,
 *  2026-08-30): `regionOfProvider("mistral")` is `"unknown"` — correct, because Mistral
 *  takes a `baseUrl` and a name cannot answer for residency — but a guard written as
 *  `regionOfProvider(p) === "eu"` therefore REJECTS Mistral, which is the only EU route
 *  we have. It fails closed and is useless: it filters out the thing it exists to allow.
 *
 *  The trap is invisible from the signature, which is why it is written here rather than
 *  only in the docs. This function answers "is this provider's endpoint fixed, and where
 *  is it?" — a narrower question than "where will my call go?". */
export function regionOfProvider(provider: string): Region {
  // Object.hasOwn, NOT a bare lookup + ??. A plain object inherits from
  // Object.prototype, so FIXED_PROVIDER_REGION["constructor"] returns a FUNCTION and
  // the ?? fallback never fires — putting a function where a Region belongs. It fails
  // safe against `region === "eu"`, but it serialises to nothing, so a cost sink would
  // record a Usage with no region at all: a missing value that does not look like one,
  // in the very feature built to stop that. Not reachable today (every caller passes a
  // hardcoded adapter name) — fixed because "not reachable yet" is not a property we
  // control from here.
  return Object.hasOwn(FIXED_PROVIDER_REGION, provider)
    ? (FIXED_PROVIDER_REGION[provider] as Region)
    : "unknown";
}
