// Microsoft-Decision-1 adapter (F081.2) — the EU decision model behind ai.judge, beside
// Jev. Same "System One" protocol as TypeSafe (measured live 2026-10-26), so it shares
// the answer mapping in system-one.ts. Judge only; there is no chat route.
//
// Deployed in Microsoft Foundry, Sweden Central, Data Zone Standard (the EU data zone:
// EU + Norway + Switzerland). Our own deployment: scripts/azure-decision-deploy.sh.
//
// The wire `model` is the DEPLOYMENT name, not a model id — Azure routes by deployment.
// Our model id ("microsoft-decision-1-v1") is what usage and pricing are keyed on.
//
// BYOK: pass { endpoint, apiKey, deployment } (a customer's own Azure resource) via
// createAI({ providers: { "microsoft-decision": microsoftDecisionAdapter({...}) } }).
// Env is only the fallback. Ships dark: nothing happens until judge is called.
import { classifyRegionName } from "../cost/region.js";
import { freshUsage } from "../cost/usage.js";
import type { JudgeRequest, JudgeResult, ProviderAdapter } from "../types.js";
import { mapSystemOneAnswers, type SystemOneWireAnswer } from "./system-one.js";
import { env } from "../env.js";

export const MICROSOFT_DECISION_DEFAULT_DEPLOYMENT = "decision-1-eu";

/** F103 — the two model ids this adapter knows, each tied to OUR deployment of it and to the
 *  model name Azure answers with. Pricing and usage are keyed on the id, so the deployment a
 *  call reaches MUST be the one the id names: a deployment name from an old env file used to
 *  decide this, which let a call booked as 1.1 reach Decision-1. */
export const MICROSOFT_DECISION_MODELS: Record<string, { deployment: string; wireModel: string; deploymentEnv: string; images: boolean }> = {
  "microsoft-decision-1-v1": { deployment: MICROSOFT_DECISION_DEFAULT_DEPLOYMENT, wireModel: "microsoft-decision-1", deploymentEnv: "AZURE_DECISION_DEPLOYMENT", images: false },
  "microsoft-decision-1-1-v1": { deployment: "decision-1-1-eu", wireModel: "microsoft-decision-1.1", deploymentEnv: "AZURE_DECISION_1_1_DEPLOYMENT", images: true },
};

/** A URL for an error message WITHOUT its query string — a signed URL carries its secret there. */
function safeUrl(u: string): string {
  try {
    const x = new URL(u);
    return `${x.origin}${x.pathname}`;
  } catch {
    return "<invalid url>";
  }
}

/** The text the model reads next to the pictures. A string stays as is; a list is one item per
 *  line; a record is its JSON (the model reads parts, not a keyed object, when images ride along). */
function stateAsText(state: JudgeRequest["state"]): string {
  return typeof state === "string" ? state : Array.isArray(state) ? state.join("\n") : JSON.stringify(state);
}

export function microsoftDecisionAdapter(
  config: { endpoint?: string; apiKey?: string; deployment?: string; fetch?: typeof fetch } = {},
): ProviderAdapter {
  const fetchImpl = config.fetch ?? fetch;

  function endpoint(): string {
    // A key and its endpoint are one credential: an Azure key only works on its own
    // resource. An explicit (customer) key with OUR env endpoint would post the
    // customer's content to the fleet's resource and fail there — so refuse to mix.
    // byokAdapter guards the key; this guards the half it cannot see.
    if (config.apiKey !== undefined && config.endpoint === undefined) {
      throw new Error("microsoft-decision adapter: an explicit apiKey needs its own endpoint — pass both (never the env endpoint with a caller's key)");
    }
    const e = config.endpoint ?? env().AZURE_DECISION_ENDPOINT;
    if (!e) throw new Error("microsoft-decision adapter: endpoint not set (env AZURE_DECISION_ENDPOINT)");
    return e.replace(/\/$/, "");
  }
  function key(): string {
    const k = config.apiKey ?? env().AZURE_DECISION_API_KEY;
    if (!k) throw new Error("microsoft-decision adapter: API key not set (env AZURE_DECISION_API_KEY)");
    return k;
  }

  async function judge(req: JudgeRequest): Promise<JudgeResult> {
    const url = `${endpoint()}/providers/microsoft/v1/systemone`;
    const apiKey = key();
    // Explicit (BYOK) deployment wins; else the env var that belongs to THIS model id; else our
    // default deployment of it. The legacy AZURE_DECISION_DEPLOYMENT only ever applies to the
    // Decision-1 id.
    const known = MICROSOFT_DECISION_MODELS[req.spec.model];
    const envDeployment = env()[known?.deploymentEnv ?? "AZURE_DECISION_DEPLOYMENT"];
    const deployment = config.deployment ?? envDeployment ?? known?.deployment ?? MICROSOFT_DECISION_DEFAULT_DEPLOYMENT;
    // F103.3 — images. Measured 2026-11-30 against decision-1-1-eu: an image is read ONLY as an
    // https URL inside a parts array (`{type:"image_url", image_url:{url}}`); base64/data: URLs are
    // tokenised as text and the answer is wrong; an unreachable or non-image URL is answered
    // WITHOUT an error and without the picture. So: refuse a model that cannot see, and check each
    // URL before it goes out.
    let wireState: unknown = req.state;
    if (req.images?.length) {
      if (known && !known.images) {
        throw new Error(`microsoft-decision judge: "${req.spec.model}" reads text only — use "microsoft-decision-1-1-v1" for images`);
      }
      if (req.verifyImages !== false) {
        for (const [i, u] of req.images.entries()) {
          let r: Response;
          try {
            r = await fetchImpl(u, { method: "GET", headers: { range: "bytes=0-1023" } });
          } catch (e) {
            throw new Error(`microsoft-decision judge: image ${i + 1} (${safeUrl(u)}) could not be fetched — ${e instanceof Error ? e.message : String(e)}`);
          }
          const type = r.headers.get("content-type") ?? "";
          await r.body?.cancel().catch(() => undefined);
          if (!(r.status === 200 || r.status === 206) || !/^image\//i.test(type)) {
            throw new Error(`microsoft-decision judge: image ${i + 1} (${safeUrl(u)}) answered ${r.status} ${type || "without a content-type"} — the model would be asked without the picture (Azure gives no error for that). Fix the URL or pass verifyImages:false to skip this check.`);
          }
        }
      }
      wireState = [
        { type: "text", text: stateAsText(req.state) },
        ...req.images.map((u) => ({ type: "image_url", image_url: { url: u } })),
      ];
    }
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", "api-key": apiKey },
      body: JSON.stringify({ model: deployment, state: wireState, questions: req.questions }),
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new Error(`microsoft-decision judge ${res.status}: ${errBody.slice(0, 300)}`);
    }
    const data = (await res.json()) as {
      model?: string;
      answers?: Record<string, SystemOneWireAnswer>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    // Served-model check: what answered must be what was asked for. A deployment that is not
    // the model the id names would otherwise be booked at the wrong price and read as the
    // wrong model. Unknown (customer) ids are not checked.
    if (known && typeof data.model === "string" && data.model !== known.wireModel) {
      throw new Error(`microsoft-decision judge: deployment "${deployment}" answered as "${data.model}" but "${req.spec.model}" is "${known.wireModel}" — fix the deployment name (env ${known.deploymentEnv}) or call the model it really is`);
    }
    return {
      answers: mapSystemOneAnswers("microsoft-decision judge", req.questions, data.answers),
      usage: freshUsage({
        provider: "microsoft-decision",
        model: req.spec.model,
        // Measured per call: Azure names the region that served it ("Sweden Central").
        // A Foundry host (<resource>.cognitiveservices.azure.com) carries no region, so
        // without this header the honest answer is "unknown", never an assumed "eu".
        region: classifyRegionName(res.headers.get("x-ms-region")?.replace(/\s+/g, "") ?? undefined),
        transport: "http",
        capability: "judge",
        inputTokens: data.usage?.input_tokens ?? 0,
        outputTokens: data.usage?.output_tokens ?? 0,
      }),
    };
  }

  return { name: "microsoft-decision", judge };
}
