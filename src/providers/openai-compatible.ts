// Shared core for OpenAI-compatible chat APIs. OpenAI (F4.1), DeepInfra (F4.3)
// and OpenRouter (F4.4) all speak this wire format — only base URL, key and a
// couple of headers differ. The adapter uses httpTransport (F2.4) for the wire
// I/O and the F4.5 tool contract for tool round-tripping.
import { httpTransport, errorBody, ProviderHttpError } from "../transport/http.js";
import { streamTransport } from "../transport/stream.js";
import { toolCallArgs, toProviderTools, fromProviderToolCall } from "./tools.js";
import { freshUsage } from "../cost/usage.js";
import { regionOfHost } from "../cost/region.js";
import type {
  ProviderAdapter,
  ChatRequest,
  ChatResult,
  ChatStreamEvent,
  Message,
  ToolCall,
  KeyCheckResult,
} from "../types.js";
import { env } from "../env.js";
import { checkKeyWithGet } from "../key-check.js";

export interface OpenAICompatibleConfig {
  /** Provider name recorded on Usage (e.g. "openai", "deepinfra", "openrouter"). */
  name: string;
  /** Chat completions base, e.g. "https://api.openai.com/v1". */
  baseUrl: string;
  /** Resolved at call time if omitted (env var per provider). */
  apiKey?: string;
  /** Extra headers (e.g. OpenRouter's HTTP-Referer / X-Title). */
  extraHeaders?: Record<string, string>;
  /** Injectable fetch — used by BOTH the streaming and the non-streaming path (F073). */
  fetch?: typeof fetch;
  /** F049 — the provider understands `prefix: true` on a trailing assistant message.
   *  Mistral only. A prefix sent anywhere else is REFUSED rather than dropped: a
   *  silently ignored flag means the call succeeds, the language is not pinned, and
   *  the caller believes it is. */
  supportsPrefix?: boolean;
  /** OpenRouter ground-truth cost (F010): send `usage:{include:true}` and use the
   *  response's `usage.cost` (USD) as costUsd, falling back to the pricing table.
   *  Only OpenRouter returns this field — openai/deepinfra leave it false. */
  costFromResponseField?: boolean;
  /** F091 — the provider reports its own price under this `usage` field (USD) WITHOUT
   *  being asked: DeepInfra's `estimated_cost`. Read in chat and stream; wins over the
   *  pricing table. Unlike costFromResponseField nothing is added to the request. */
  reportedCostField?: "estimated_cost";
  /** F039.2 — this provider accepts `prompt_cache_key` and caches a shared prefix
   *  on it. Mistral only, deliberately: an unknown field is ignored by some
   *  OpenAI-compatible servers and rejected with a 400 by others, so sending it
   *  everywhere would trade a saving for an outage. Providers that cache
   *  AUTOMATICALLY (openai, deepseek, gemini) need no key — they only need their
   *  cached counts read back, which happens for every provider below. */
  supportsPromptCacheKey?: boolean;
  /** F074.3 — this provider accepts `reasoning_effort` (Mistral). Anywhere else a
   *  reasoningEffort is REFUSED, like `prefix`: a dropped flag reads as obeyed. */
  supportsReasoningEffort?: boolean;
  /** F101 — this provider takes reasoning as an OBJECT, `reasoning:{effort}` or
   *  `reasoning:{enabled:false}` (OpenRouter), not Mistral's flat `reasoning_effort`.
   *  A reasoningEffort is mapped onto it instead of being refused. */
  reasoningObject?: boolean;
  /** F110 — a local server that takes no key (embla-metal on 127.0.0.1): no key is required and NO
   *  Authorization header is sent. Its calls are a genuine $0 (costBasis "computed"), not «unpriced». */
  localNoAuth?: boolean;
  /** F114 — path (under baseUrl) of the cheapest AUTHENTICATED GET for verifyKey. Default
   *  "/models". OpenRouter sets "/key": its /models answers 200 to any key. */
  verifyPath?: string;
}

/** Models that think before answering unless told not to (F074.3). Default sent: "low"
 *  (F085.5) — Mistral's 2026-10-29 Large 4 release refuses "none" ("supported values:
 *  high, low, medium", measured 2026-10-31); "low" answered a trivial question in 47
 *  output tokens vs 84 at high. Measured 2026-10-08
 *  on mistral-large-4: by default ~27x the output tokens, ~10x the latency and ~40x the
 *  price of Large 3 on simple tasks, with the same answers; reasoning_effort "none" put
 *  it back at Large 3's latency. An exact list, not a "mistral-large-*" pattern: Large 3
 *  REJECTS the field ("reasoning_effort is not enabled for this model"). When Mistral
 *  moves an alias such as mistral-large-latest onto one of these, add the alias here —
 *  catching that move is F071.3's job. */
// F085.2 — mistral-large-latest joined Large 4 on 12/11 (measured on /v1/models 2026-11-29).
// F117 — Mistral 5 (preview, 2026-12-17) reasons by default too and refuses "none" ("supported values: low, high,
// max"). Measured that day on a one-sentence Danish task: Flash 181 → 79 output tokens and 0.9 → 0.5 s with "low";
// Nano 215 → 108 tokens, 1.3 → 0.5 s. Both ids AND their -0- aliases, so either spelling gets the same default.
const REASONS_BY_DEFAULT = new Set([
  "mistral-large-4", "mistral-large-4-0", "mistral-large-latest",
  "mistral-5-flash", "mistral-5-0-flash", "mistral-5-nano", "mistral-5-0-nano",
]);

/** F101 — DeepSeek V4 FLASH on OpenRouter thinks before answering and the thinking is charged
 *  to max_tokens, so a small budget can be spent entirely on thoughts and no answer starts.
 *  Measured 2026-11-29 on deepseek-v4-flash-0731 via eu.openrouter.ai, max_tokens 900, 10 calls
 *  per setting, same question over a 40-line tool result: no setting 2/10 empty (cardmem's own
 *  run) · effort "medium" 5/10 · effort "low" 7/10 · thinking OFF (`enabled:false`) 0/10.
 *  "low" does NOT fix it (it looked fine on cardmem's shorter context), so the default for the
 *  flash family is thinking off; a caller who wants thoughts asks with reasoningEffort and a
 *  budget to match. Pro is unmeasured and left alone. A prefix: every dated flash id behaves the
 *  same; a non-reasoning model ignores the field. */
function openrouterDefaultReasoning(model: string): "none" | undefined {
  return model.startsWith("deepseek/deepseek-v4") && model.includes("flash") ? "none" : undefined;
}

/** A stable cache key derived from the fixed part of the prompt (F039.2).
 *
 *  Content-derived on purpose. The key is a shared-prefix identity, so a key
 *  collision must never mean two callers with DIFFERENT content share a bucket —
 *  deriving it from the content makes a collision imply the content was identical,
 *  and identical content cannot leak anything the other party did not already send.
 *  (An id-derived default — "conversation 42" — would collide across tenants with
 *  different content. That is the trap components flagged.)
 *
 *  Only the leading system message is hashed: it is the part that repeats verbatim
 *  across every call in an app, which is exactly what caching pays for. */
function autoCacheKey(messages: { role: string; content: unknown }[]): string | undefined {
  const system = messages.find((m) => m.role === "system");
  if (!system || typeof system.content !== "string" || system.content.length < 200) return undefined;
  let h = 0x811c9dc5;
  for (let i = 0; i < system.content.length; i++) {
    h ^= system.content.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `ai-sdk-auto-${h.toString(16)}-${system.content.length}`;
}

interface OAToolCall {
  id?: string;
  function?: { name?: string; arguments?: string };
}
interface OAResponse {
  /** F071.2 — the model that ANSWERED (may differ from the alias we asked for). */
  model?: string;
  choices?: { message?: { content?: string | null; tool_calls?: OAToolCall[]; reasoning?: unknown; reasoning_details?: unknown[]; reasoning_content?: unknown } }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    cost?: number;
    /** Mistral (F039): how many prompt tokens were served from cache. Note that
     *  prompt_tokens INCLUDES these, so they must be subtracted before billing —
     *  computeCost adds cacheReadTokens ON TOP of inputTokens. */
    prompt_tokens_details?: { cached_tokens?: number };
  };
  error?: unknown;
}

/** SDK message → OpenAI message (string content, or multimodal parts for vision).
 *  Threads the normalized tool form to the wire: a `tool`-role message's
 *  `toolCallId` → `tool_call_id`, and an assistant message's `toolCalls` →
 *  `tool_calls:[{id,type:'function',function:{name,arguments}}]` (F8.3) so a
 *  multi-turn tool conversation round-trips. Exported for serialization tests. */
export function toOpenAIMessage(m: Message): Record<string, unknown> {
  if (typeof m.content === "string") {
    const base: Record<string, unknown> = { role: m.role, content: m.content };
    if (m.prefix) base.prefix = true;
    if (m.toolCallId) base.tool_call_id = m.toolCallId;
    if (m.toolCalls && m.toolCalls.length > 0) {
      base.tool_calls = m.toolCalls.map((tc) => ({
        id: tc.id,
        type: "function",
        function: { name: tc.name, arguments: JSON.stringify(toolCallArgs(tc)) },
      }));
    }
    return base;
  }
  const content = m.content.map((p) => {
    if (p.type === "text") return { type: "text", text: p.text };
    if (p.type === "video") {
      // F019.3 — OpenRouter video models. `video_url` mirrors `image_url`;
      // VERIFIED live 2026-06-04 against gemma-4 + nvidia-nemotron (both described
      // a real 2MB clip sent inline as a base64 data-URL).
      const url =
        typeof p.video === "string"
          ? p.video
          : `data:${p.mimeType ?? "video/mp4"};base64,${Buffer.from(p.video).toString("base64")}`;
      return { type: "video_url", video_url: { url } };
    }
    const url =
      typeof p.image === "string"
        ? p.image
        : `data:${p.mimeType ?? "image/png"};base64,${Buffer.from(p.image).toString("base64")}`;
    return { type: "image_url", image_url: { url } };
  });
  return { role: m.role, content };
}

/** THE ONE PLACE a chat body is built (F043).
 *
 *  chat() and chatStream() used to construct this separately, and the prompt-cache
 *  key was added to only one of them — so every streamed call paid full price for a
 *  system prompt it had already sent, silently, behind a type that says the two take
 *  the same request. components (#24153) and sanne (#24154) each measured it in the
 *  published 0.34.0 tarball before we noticed.
 *
 *  Keeping one builder is the actual fix. Copying the missing lines across would have
 *  closed this instance and left the next added field free to drift the same way.
 *  chatStream adds only `stream` + `stream_options` on top of what comes back here. */
/** Streaming counterpart to {@link stripPrefix}: the prefix arrives as the FIRST
 *  deltas, so it cannot be removed from a single chunk.
 *
 *  It BUFFERS while what has arrived is still a prefix-of-the-prefix, then emits only
 *  what comes after. A `chat`-only strip would be half the fix, and a chat UI streams
 *  — the same half this package missed on prompt caching until 0.35, where the cache
 *  key reached `chat` and never `chatStream`. */
export function makeStreamPrefixStripper(prefix: string | undefined): (delta: string) => string {
  if (!prefix) return (d) => d;
  let seen = "";
  let done = false;
  let trimNext = false;
  return (delta: string): string => {
    if (done) {
      if (!trimNext) return delta;
      const t = delta.trimStart();
      if (t.length === 0) return ""; // whole delta was whitespace — keep waiting
      trimNext = false;
      return t;
    }
    seen += delta;
    if (seen.length < prefix.length) {
      // Still shorter than the prefix. If it has already DIVERGED, the model did not
      // echo the prefix at all — stop buffering and release everything, rather than
      // swallowing a real reply while waiting for a match that will never come.
      if (!prefix.startsWith(seen)) {
        done = true;
        return seen;
      }
      return "";
    }
    done = true;
    const rest = seen.startsWith(prefix) ? seen.slice(prefix.length) : seen;
    if (rest.length > 0) return rest.trimStart();
    // The prefix ended EXACTLY on a chunk boundary, so there is nothing to trim here —
    // the space belongs to the next delta. Defer the trim to it, or the reply starts
    // with a stray space. Found by the test, not by reading: the boundary case only
    // appears when the chunking happens to land there.
    trimNext = true;
    return "";
  };
}

/** Remove the prefix the model echoed back. Only strips an EXACT leading match — a
 *  reply that does not start with it is returned untouched, because slicing by length
 *  would then eat real content. */
export function stripPrefix(text: string, prefix: string | undefined): string {
  if (!prefix) return text;
  return text.startsWith(prefix) ? text.slice(prefix.length).trimStart() : text;
}

/** The text a trailing `prefix` message will put at the front of the reply, or
 *  undefined when the request carries no prefix. Used to strip it back off. */
export function prefixText(messages: Message[]): string | undefined {
  const last = messages[messages.length - 1];
  if (!last?.prefix) return undefined;
  return typeof last.content === "string" ? last.content : undefined;
}

/** F049 — refuse a prefix we cannot honour, rather than sending or dropping it.
 *
 *  Three ways to get it wrong, and all three fail SILENTLY if we do nothing: on a
 *  non-Mistral provider the field is ignored and the language is simply not pinned; on
 *  a non-last message Mistral documents no behaviour; on a non-assistant message it is
 *  not the feature at all. In every case the call would SUCCEED and the caller would
 *  believe the reply was constrained. An error is the only outcome that tells them. */
export function assertPrefixUsage(
  messages: Message[],
  config: Pick<OpenAICompatibleConfig, "name" | "supportsPrefix">,
): void {
  const at = messages.findIndex((m) => m.prefix === true);
  if (at === -1) return;
  if (!config.supportsPrefix) {
    throw new Error(
      `${config.name} adapter: message.prefix is not supported by "${config.name}" — ` +
        `only mistral implements it. Remove the flag, or route this call with ` +
        `override:{provider:"mistral", model:"<a mistral model>"}.`,
    );
  }
  if (at !== messages.length - 1) {
    throw new Error(
      `${config.name} adapter: message.prefix is only valid on the LAST message ` +
        `(found at index ${at} of ${messages.length}). The provider documents no ` +
        `behaviour for it elsewhere.`,
    );
  }
  const last = messages[at]!;
  if (last.role !== "assistant") {
    throw new Error(
      `${config.name} adapter: message.prefix is only valid on an "assistant" message ` +
        `(found on "${last.role}"). The prefix IS the start of the assistant's reply.`,
    );
  }
  if (typeof last.content !== "string") {
    throw new Error(
      `${config.name} adapter: a prefix message's content must be a plain string ` +
        `(got content blocks). The prefix is text the reply continues from.`,
    );
  }
}

/** Exported for tests: asserting on the body this builds checks what goes on the wire.
 *  (F073: config.fetch now reaches the non-streaming path too — it used to be the
 *  streaming path only, so a test's fake fetch was bypassed and the real API called.) */
export function buildChatBody(
  req: ChatRequest,
  config: Pick<OpenAICompatibleConfig, "name" | "supportsPrefix" | "supportsPromptCacheKey" | "supportsReasoningEffort" | "reasoningObject" | "costFromResponseField">,
): Record<string, unknown> {
  assertPrefixUsage(req.messages, config);
  const body: Record<string, unknown> = {
    model: req.spec.model,
    messages: req.messages.map(toOpenAIMessage),
  };
  if (req.tools) body.tools = toProviderTools(req.tools, "openai");
  if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.responseFormat === "json") body.response_format = { type: "json_object" };
  if (req.reasoningEffort !== undefined && !config.supportsReasoningEffort && !config.reasoningObject) {
    throw new Error(`${config.name} adapter: reasoningEffort is a Mistral/OpenRouter option and is not supported here`);
  }
  if (config.reasoningObject) {
    // F101 — OpenRouter: {effort} bounds the thinking, {enabled:false} switches it off.
    const eff = req.reasoningEffort ?? openrouterDefaultReasoning(req.spec.model);
    if (eff === "none") body.reasoning = { enabled: false };
    else if (eff !== undefined) body.reasoning = { effort: eff };
  } else {
    const effort =
      req.reasoningEffort ?? (config.supportsReasoningEffort && REASONS_BY_DEFAULT.has(req.spec.model) ? "low" : undefined);
    if (effort !== undefined) body.reasoning_effort = effort;
  }
  // F039: Mistral caches a shared prefix at 10% of the input rate, but ONLY when the
  // request carries a cache key. Measured 2026-08-27: without it, an identical
  // 8,810-token prefix reported cached_tokens 0 at every size up to 57k; with it, the
  // second call reported 8,784. Dropping this field was our bug, not a vendor limit.
  // ON BY DEFAULT (F039.2). Opt-in was the wrong default: it only saves money for
  // callers who read a changelog, and this repo already learned that lesson once —
  // ~91% of Mistral spend was invisible because per-repo cost-sink wiring drifted.
  // `promptCache: false` turns it off; an explicit promptCacheKey always wins.
  if (config.supportsPromptCacheKey && req.promptCache !== false) {
    const k = req.promptCacheKey ?? autoCacheKey(req.messages);
    if (k !== undefined) body.prompt_cache_key = k;
  }
  if (config.costFromResponseField) body.usage = { include: true };
  return body;
}

export function makeOpenAICompatibleAdapter(config: OpenAICompatibleConfig): ProviderAdapter {
  async function chat(req: ChatRequest): Promise<ChatResult> {
    const apiKey = config.apiKey ?? env()[`${config.name.toUpperCase()}_API_KEY`];
    if (!apiKey && !config.localNoAuth) {
      throw new Error(`${config.name} adapter: API key not set (env ${config.name.toUpperCase()}_API_KEY)`);
    }
    const auth: Record<string, string> = config.localNoAuth ? {} : { Authorization: `Bearer ${apiKey}` };
    const body = buildChatBody(req, config);

    const res = await httpTransport({
      spec: req.spec,
      fetch: config.fetch,
      signal: req.signal,
      http: {
        url: `${config.baseUrl}/chat/completions`,
        headers: {
          "content-type": "application/json",
          ...auth,
          ...config.extraHeaders,
        },
        body,
      },
    });
    if (!res.ok) {
      throw new ProviderHttpError(`${config.name} ${res.status}: ${errorBody(res.json, res.text)}`, res.status, res.retryAfterMs);
    }
    const data = res.json as OAResponse;
    const msg = data.choices?.[0]?.message;
    // Reasoning/multimodal models can return `content` as an array of blocks (or
    // null) instead of a plain string — coerce so callers always get a string
    // (was: `?? ""`, which left an array through → consumer `text.replace` crash).
    // F049 — the prefix comes BACK in the content (Mistral's own example strips it by
    // hand). Left in, it puts "Here is the answer in Norwegian:" at the top of a real
    // customer's email: a defect that reads as formatting, not as a bug.
    const text = stripPrefix(contentToText(msg?.content), prefixText(req.messages));
    const toolCalls: ToolCall[] | undefined = msg?.tool_calls?.map((tc) =>
      fromProviderToolCall(tc, "openai"),
    );
    // F101 — thinking that ate the whole budget is NOT an answer. A reasoning model that
    // streamed/returned only thoughts, with no text and no tool call, used to come back as a
    // successful empty string (measured by cardmem: completion_tokens == max_tokens, text "").
    if (text.length === 0 && !(toolCalls && toolCalls.length > 0) && hasReasoning(msg)) {
      throw new Error(
        `${config.name} chat: the model spent its whole output budget thinking and returned no answer ` +
          `(${data.usage?.completion_tokens ?? "?"} completion tokens, empty content). ` +
          // F110 — only point at reasoningEffort where this provider accepts it (Embla refuses it).
          (config.supportsReasoningEffort || config.reasoningObject
            ? `Raise maxTokens, or bound the thinking with reasoningEffort ("low" or "none").`
            : `Raise maxTokens (this model thinks before answering; the thinking counts against the budget).`),
      );
    }
    const cachedIn = data.usage?.prompt_tokens_details?.cached_tokens;
    const usage = freshUsage({
      provider: config.name,
      model: req.spec.model,
      // From the URL we actually called, not from config.name — mistral and deepseek
      // both take a baseUrl, and a custom gateway must not inherit their EU/CN claim.
      region: regionOfHost(config.baseUrl),
      transport: "http",
      capability: "chat",
      // prompt_tokens INCLUDES the cached ones; computeCost adds cacheReadTokens on
      // top of inputTokens, so billing the raw figure would charge the cached prefix
      // twice — at full rate AND at the cache rate.
      inputTokens: (data.usage?.prompt_tokens ?? 0) - (cachedIn ?? 0),
      outputTokens: data.usage?.completion_tokens ?? 0,
      // Absent field stays undefined: "not reported" is not the same as "zero cached".
      ...(cachedIn === undefined ? {} : { cacheReadTokens: cachedIn }),
    });
    if (config.costFromResponseField && typeof data.usage?.cost === "number") {
      usage.costUsd = data.usage.cost; // OpenRouter ground-truth beats the estimate
      usage.costBasis = "reported";
    }
    const reported = config.reportedCostField ? (data.usage as Record<string, unknown> | undefined)?.[config.reportedCostField] : undefined;
    if (typeof reported === "number") {
      usage.costUsd = reported; // F091 — DeepInfra's own figure; we price none of its models
      usage.costBasis = "reported";
    }
    if (typeof data.model === "string" && data.model) usage.servedModel = data.model;
    if (config.localNoAuth) {
      usage.costUsd = 0; // F110 — our own machine: a known $0, not a price-table gap
      usage.costBasis = "computed";
    }
    const result: ChatResult = { text, usage };
    // F110 — a model that returns its thinking as `reasoning_content` (Embla): handed back SEPARATELY, never mixed
    // into `text`.
    if (typeof msg?.reasoning_content === "string" && msg.reasoning_content.length > 0) result.reasoning = msg.reasoning_content;
    if (toolCalls && toolCalls.length > 0) result.toolCalls = toolCalls;
    return result;
  }

  // Streaming chat (F8.2). Parses the OpenAI chat.completions SSE: content
  // deltas → text events, tool_calls deltas accumulated (index-keyed, arguments
  // string concatenated) → complete tool_call events at end, the include_usage
  // chunk → a usage event, finish_reason → the terminal finish (emitted last so
  // tool_calls + usage precede it).
  async function* chatStream(req: ChatRequest): AsyncIterable<ChatStreamEvent> {
    const apiKey = config.apiKey ?? env()[`${config.name.toUpperCase()}_API_KEY`];
    if (!apiKey && !config.localNoAuth) {
      throw new Error(`${config.name} adapter: API key not set (env ${config.name.toUpperCase()}_API_KEY)`);
    }
    const auth: Record<string, string> = config.localNoAuth ? {} : { Authorization: `Bearer ${apiKey}` };
    const stripStreamPrefix = makeStreamPrefixStripper(prefixText(req.messages));
    const body: Record<string, unknown> = {
      ...buildChatBody(req, config),
      stream: true,
      stream_options: { include_usage: true },
    };

    const stream = streamTransport({
      spec: req.spec,
      fetch: config.fetch,
      signal: req.signal,
      http: {
        url: `${config.baseUrl}/chat/completions`,
        headers: {
          "content-type": "application/json",
          ...auth,
          ...config.extraHeaders,
        },
        body,
      },
    });

    // index → accumulated tool call (id/name set once, arguments concatenated).
    const toolAcc = new Map<number, { id: string; name: string; args: string }>();
    let finishReason: string | null = null;
    let sawReasoning = false; // F101
    let emittedText = false; // F101

    for await (const data of stream) {
      let chunk: OAStreamChunk;
      try {
        chunk = JSON.parse(data) as OAStreamChunk;
      } catch {
        continue; // ignore unparseable keep-alive noise
      }
      const choice = chunk.choices?.[0];
      if (choice) {
        const delta = choice.delta ?? {};
        if (hasReasoning(delta)) sawReasoning = true;
        // F098 — a reasoning model (Mistral Large 4) streams delta.content as a LIST:
        // thinking parts, then a part {type:"text", text:"Fly hosts"}, then plain strings.
        // Reading only strings dropped that first text part (measured 2026-11-26). Same
        // rule as chat(): text parts out, thinking parts ignored.
        const piece = contentToText(delta.content);
        if (piece.length > 0) {
          // F049 — the prefix is echoed back as the first deltas; strip before yielding.
          const out = stripStreamPrefix(piece);
          if (out.length > 0) {
            emittedText = true;
            yield { type: "text", delta: out };
          }
        }
        for (const tc of delta.tool_calls ?? []) {
          const idx = tc.index ?? 0;
          const cur = toolAcc.get(idx) ?? { id: "", name: "", args: "" };
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.name = tc.function.name;
          if (tc.function?.arguments) cur.args += tc.function.arguments;
          toolAcc.set(idx, cur);
        }
        if (choice.finish_reason) finishReason = choice.finish_reason;
      }
      if (chunk.usage) {
        const usage = freshUsage({
          provider: config.name,
          model: req.spec.model,
          region: regionOfHost(config.baseUrl),
          transport: "http",
          capability: "chat",
          inputTokens: chunk.usage.prompt_tokens ?? 0,
          outputTokens: chunk.usage.completion_tokens ?? 0,
        });
        if (config.costFromResponseField && typeof chunk.usage.cost === "number") {
          usage.costUsd = chunk.usage.cost; // OpenRouter ground-truth
          usage.costBasis = "reported";
        }
        const reportedChunk = config.reportedCostField ? (chunk.usage as Record<string, unknown>)[config.reportedCostField] : undefined;
        if (typeof reportedChunk === "number") {
          usage.costUsd = reportedChunk; // F091 — DeepInfra
          usage.costBasis = "reported";
        }
        if (typeof chunk.model === "string" && chunk.model) usage.servedModel = chunk.model;
        yield { type: "usage", costUsd: usage.costUsd, model: usage.model, usage };
      }
    }

    // Flush accumulated tool calls (complete), then the terminal finish.
    for (const [, t] of [...toolAcc.entries()].sort((a, b) => a[0] - b[0])) {
      let args: Record<string, unknown> = {};
      try {
        args = t.args ? (JSON.parse(t.args) as Record<string, unknown>) : {};
      } catch {
        args = {};
      }
      yield { type: "tool_call", id: t.id, name: t.name, args };
    }
    // F101 — only thoughts, no text, no tool call: the budget went to thinking. Say so
    // ("length") instead of a "stop" that reads as a finished, empty answer.
    const reason = mapFinishReason(finishReason);
    yield { type: "finish", reason: sawReasoning && !emittedText && toolAcc.size === 0 && reason !== "tool_calls" ? "length" : reason };
  }

  /** F114 — the key check. A local no-key server (embla) has nothing to check. */
  async function verifyKey(): Promise<KeyCheckResult> {
    const apiKey = config.apiKey ?? env()[`${config.name.toUpperCase()}_API_KEY`];
    if (!apiKey) throw new Error(`${config.name} adapter: API key not set (env ${config.name.toUpperCase()}_API_KEY)`);
    return checkKeyWithGet({
      provider: config.name,
      url: `${config.baseUrl}${config.verifyPath ?? "/models"}`,
      headers: { Authorization: `Bearer ${apiKey}`, ...config.extraHeaders },
      key: apiKey,
      fetch: config.fetch,
    });
  }

  return {
    name: config.name,
    chat,
    chatStream,
    // gpt-4o-class models are multimodal — vision shares the chat path.
    vision: chat,
    ...(config.localNoAuth ? {} : { verifyKey }),
  };
}

/** OpenAI streaming chunk shape (only the fields we read). */
interface OAStreamChunk {
  model?: string;
  choices?: {
    delta?: {
      content?: string | null | unknown[]; // F098 — reasoning models stream a list of parts
      reasoning?: unknown; // F101 — OpenRouter: the thinking, streamed while content stays ""
      reasoning_content?: unknown; // F110 — Embla (embla-metal): the thinking under this name
      reasoning_details?: unknown[];
      tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[];
    };
    finish_reason?: string | null;
  }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    cost?: number;
    /** Mistral (F039): how many prompt tokens were served from cache. Note that
     *  prompt_tokens INCLUDES these, so they must be subtracted before billing —
     *  computeCost adds cacheReadTokens ON TOP of inputTokens. */
    prompt_tokens_details?: { cached_tokens?: number };
  };
}

/** Coerce an OpenAI `message.content` to a string. Most providers return a string,
 *  but reasoning/multimodal models can return an array of content blocks (or null). */
function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => {
        if (typeof p === "string") return p;
        const t = (p as { text?: unknown } | null)?.text;
        return typeof t === "string" ? t : "";
      })
      .join("");
  }
  return "";
}

/** F101 — does this message/delta carry the model's thinking (OpenRouter: `reasoning` /
 *  `reasoning_details`)? Empty strings and empty arrays do not count. */
function hasReasoning(m: { reasoning?: unknown; reasoning_details?: unknown[]; reasoning_content?: unknown } | undefined): boolean {
  if (!m) return false;
  if (typeof m.reasoning === "string" && m.reasoning.length > 0) return true;
  if (typeof m.reasoning_content === "string" && m.reasoning_content.length > 0) return true; // F110
  return Array.isArray(m.reasoning_details) && m.reasoning_details.length > 0;
}

/** Map OpenAI finish_reason → the SDK's ChatStreamEvent finish reason. */
function mapFinishReason(reason: string | null): "end_turn" | "tool_calls" | "length" | "stop" {
  switch (reason) {
    case "tool_calls":
      return "tool_calls";
    case "length":
      return "length";
    case "stop":
      return "stop";
    default:
      return "end_turn";
  }
}
