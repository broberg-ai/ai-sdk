// @broberg/ai-sdk — public entry barrel.
// The facade is the only public surface; provider SDKs never leak through it.
export { createAI } from "./client.js";
export { makeContracts, parseJsonLoose, matchLabel } from "./capabilities/contracts/index.js";
export { AiTimeoutError, AiAbortError } from "./transport/abort.js";
export {
  SECOND_OPINION_PANEL,
  SECOND_OPINION_SYNTH,
  SECOND_OPINION_INSTRUCTION,
  SECOND_OPINION_SYNTH_INSTRUCTION,
  SECOND_OPINION_DEFAULT_TIMEOUT_MS,
  type PanelMember,
  type Opinion,
  type SecondOpinionInput,
  type SecondOpinionResult,
} from "./capabilities/second-opinion.js";
export type {
  Contracts,
  MockupInput,
  MockupResult,
  DesignInput,
  DesignResult,
  ExtractInput,
  ExtractResult,
  ClassifyInput,
  ClassifyResult,
  RerankInput,
  RerankResult,
} from "./capabilities/contracts/types.js";
export { toProviderTools, fromProviderToolCall } from "./providers/tools.js";
export { anthropicAdapter } from "./providers/anthropic.js";
export { openaiAdapter } from "./providers/openai.js";
export { geminiAdapter } from "./providers/gemini.js";
export { deepinfraAdapter } from "./providers/deepinfra.js";
export { openrouterAdapter } from "./providers/openrouter.js";
export { localAdapter, LOCAL_EMBEDDING_DEFAULT_URL } from "./providers/local.js";
export type { LocalAdapterConfig } from "./providers/local.js";
export { requestyAdapter } from "./providers/requesty.js";
export { deepseekAdapter } from "./providers/deepseek.js";
export { mistralAdapter } from "./providers/mistral.js";
export { elevenlabsAdapter, ELEVENLABS_DANISH_VOICES, resolveVoice } from "./providers/elevenlabs.js";
export { azureAdapter, AZURE_DANISH_VOICES, AZURE_DANISH_VOICE_LIST, listAzureDanishVoices, resolveAzureVoice } from "./providers/azure.js";
export type { AzureVoiceInfo } from "./providers/azure.js";
export { vertexAdapter } from "./providers/vertex.js";
export { emblaAdapter, EMBLA_DEFAULT_URL, EMBLA_MODEL } from "./providers/embla.js";
export { LIVE_MODEL_REGIONS } from "./providers/vertex-live.js";
// F106 — Google Cloud Text-to-Speech; exported so a consumer can pass its own service account: createAI({ providers: { ...defaultProviders, google: googleTtsAdapter({ credentials }) } }).
export { googleTtsAdapter, GOOGLE_DANISH_VOICE_LIST } from "./providers/google.js";
export { deeplAdapter } from "./providers/deepl.js";
export { typesafeAdapter } from "./providers/typesafe.js";
export { microsoftDecisionAdapter, MICROSOFT_DECISION_DEFAULT_DEPLOYMENT } from "./providers/microsoft-decision.js";
export { recraftAdapter } from "./providers/recraft.js";
export { falAdapter } from "./providers/fal.js";
export type { FalAdapterConfig } from "./providers/fal.js";
export { bflAdapter, bflCredits } from "./providers/bfl.js";
export type { BflAdapterConfig, BflCredits } from "./providers/bfl.js";
export { makeOpenAICompatibleAdapter } from "./providers/openai-compatible.js";
export { byokAdapter, isByokKeyed } from "./byok.js";
export { verifyKey, redactKey } from "./key-check.js";
export { checkPriceDrift, type PriceDriftResult, type PriceDriftRow } from "./catalogue/price-drift.js";
export type { OpenAICompatibleConfig } from "./providers/openai-compatible.js";
export { defaultProviders } from "./providers/registry.js";
export {
  anthropicApiAdapter,
  anthropicSubprocessAdapter,
  mistralStubAdapter,
  openaiStubAdapter,
  falStubAdapter,
  stubProviders,
} from "./providers/stub.js";
export { VERSION, SDK_TAG } from "./version.js";
export { DEFAULT_TIER_MAP, resolveTier } from "./routing/tier-map.js";
// F022 — Model Availability Harness: synchronous resolve + status read (spawn /
// call hot path) and an async background refresh. One registry, two consumers.
export { resolveModel, listModels, refreshAvailability, ModelUnavailableError, resetRegistry, resetRefreshState } from "./availability/index.js";
// F037 — voice availability. `checkVoice` is the gate (the voice counterpart to
// resolveModel); `resolveVoice` above stays the plain name→id mapper it always was.
export { checkVoice, listVoices, VoiceUnavailableError } from "./voices/index.js";
export type { VoiceInfo, VoiceProvider, VoiceStatus, VoiceResolveResult, CheckVoiceOptions } from "./voices/index.js";
export type {
  ModelStatus,
  ResolveResult,
  AvailabilityStatus,
  AvailabilitySource,
  ResolveOptions,
  RefreshOptions,
  RefreshResult,
} from "./availability/index.js";
export { computeCost, freshUsage } from "./cost/usage.js";
export { BudgetGuard, BudgetExceededError, BudgetStoreError } from "./cost/budget.js";
export { sqliteBudgetStore } from "./cost/budget-store.js";
export type { SqliteBudgetStoreConfig } from "./cost/budget-store.js";
export {
  noopSink,
  multiSink,
  upmetricsSink,
  discordSink,
  sqliteSink,
  getCostSummary,
} from "./cost/sinks/index.js";
export type {
  UpmetricsSinkConfig,
  UpmetricsSink,
  UpmetricsSinkStats,
  DiscordSinkConfig,
  SqliteSinkConfig,
  CostSummary,
} from "./cost/sinks/index.js";
// F025 — cost READ-back: the canonical aggregation lives in Upmetrics; this thin,
// browser-clean client reads your own rolled-up cost from its cost read-API.
export { upmetricsCostClient, UpmetricsCostError, usdFromMicro } from "./cost/upmetrics-read.js";
export type {
  UpmetricsCostClientConfig,
  CostQuery,
  CostSummaryQuery,
  CostTimeseriesQuery,
  UpmetricsCostRow,
  UpmetricsCostSummary,
  UpmetricsCostTimeseries,
} from "./cost/upmetrics-read.js";
export { getPrice } from "./cost/pricing.js";
// F046 — price-table freshness. Exported from the main entry too, not only from
// ./pricing: a consumer who never imports the subpath still bills against these
// numbers, and a signal only the curious can reach is the silence we started from.
export {
  pricingFreshness,
  pricingGeneratedAt,
  PRICING_STALE_AFTER_DAYS,
  // F050 — the non-token half. `pricingFreshness().caveats` is the field that makes
  // `stale: false` an honest answer: it names every unit the table cannot price.
  listMediaPrices,
  // F080 — "cheapest model from vendor X", with kind, route, source and caveats.
  cheapestModels,
  classifyKind,
} from "./catalogue/pricing-api.js";
export type { PricingFreshness, UnitFreshness, CheapestQuery, CheapestRow, CheapestResult, PriceKind, UpstreamStatus } from "./catalogue/pricing-api.js";
// F055 — word timings. alignWordTimings is exported because the mapping back to the
// manuscript is the part a consumer might need to redo on boundary data of their own:
// Azure reports audio time only, never a text offset, so the link is always derived.
export { alignWordTimings } from "./providers/word-timings.js";
export type { AzureWordBoundary, WordTiming, AlignedWordTimings } from "./providers/word-timings.js";
export {
  MEDIA_PRICING_CHECKED_AT,
  DEFAULT_CLIP_SEC,
  getMediaPrice,
} from "./cost/media-pricing.js";
export type { MediaPrice, MediaUnit } from "./cost/media-pricing.js";
// F043.8 — the region API was reachable only from inside the package. A consumer
// could read usage.region AFTER a call and had no way to ask "where would this go?"
// BEFORE one, which is the half needed to build a fail-closed guard. Two consumers
// (sanne, super) were blocked on a capability that already existed and had no door.
export { regionOfHost, regionOfProvider, classifyRegionName, type Region } from "./cost/region.js";
// F056 — "where WOULD this land?", the half regionOfProvider cannot answer. A FORECAST,
// deliberately not shaped like usage.region: it carries no field called `region`, and it
// returns its own assumptions so a caller cannot read a conditional answer as a fact.
// It is NOT a guard — it refuses nothing (the owner rejected a euOnly blocker: residency
// is each consumer's decision, and this is what makes that decision possible).
export { wouldRouteTo, wouldProviderRouteTo } from "./cost/would-route.js";
export type { RouteForecast } from "./cost/would-route.js";
export { DEFAULT_BASE_URLS, CONFIG_DERIVED_HOSTS, LOCALLY_PINNED_HOSTS, defaultBaseUrl } from "./cost/default-hosts.js";
export type { FixedHostProvider } from "./cost/default-hosts.js";
export type { PricingEntry } from "./cost/pricing.js";
export {
  httpTransport,
  subprocessTransport,
  parseClaudeCliJson,
  streamTransport,
  StreamHttpError,
} from "./transport/index.js";
export type {
  TransportRequest,
  TransportResponse,
  HttpResponse,
  SubprocessResponse,
} from "./transport/index.js";

export type {
  Transport,
  Tier,
  TierSpec,
  Capability,
  Role,
  ContentPart,
  Message,
  Tool,
  ToolCall,
  Usage,
  CostSink,
  BudgetConfig,
  BudgetStore,
  CallOptions,
  ChatRequest,
  ChatResult,
  ChatStreamEvent,
  ImageRequest,
  ImageResult,
  LoraWeight,
  TrainStyleRequest,
  TrainStyleResult,
  EmbeddingRequest,
  EmbeddingResult,
  ProviderAdapter,
  TranslateResult,
  KeyCheckResult,
} from "./types.js";

// Public input shapes + facade type — Zod-derived (single source of truth).
export {
  chatInputSchema,
  visionInputSchema,
  translateInputSchema,
  imageInputSchema,
  embeddingInputSchema,
  aiConfigSchema,
  messageSchema,
  toolSchema,
  tierSpecSchema,
  INPUT_LIMITS,
} from "./schema/inputs.js";
export type {
  AiConfig,
  AiClient,
  ChatInput,
  VisionInput,
  VideoInput,
  TranslateInput,
  ImageInput,
  TrainStyleInput,
  EmbeddingInput,
  TranscribeInput,
  OcrInput,
  ModerationInput,
  JudgeInput,
  PodcastInput,
  TtsInput,
  LiveInput,
} from "./schema/inputs.js";
export type {
  TranscribeRequest,
  TranscribeResult,
  TranscribeStreamEvent,
  TtsStreamEvent,
  LiveEvent,
  LiveSession,
  LiveTool,
  LiveToolScheduling,
  TtsStreamRequest,
  TranscribeStreamRequest,
  TranscriptCorrection,
  OcrRequest,
  OcrResult,
  OcrPage,
  ModerationRequest,
  ModerationResult,
  JudgeResult,
  JudgeQuestion,
  JudgeAnswer,
  JudgeNoulAnswer,
  JudgeChoiceAnswer,
  JudgeScoreAnswer,
  ModerationItem,
  DialogueTurn,
  DialogueRequest,
  PodcastResult,
  TtsRequest,
  BatchRequestItem,
  BatchJob,
  BatchResultItem,
} from "./types.js";

export { describeTier, type TierDescription } from "./routing/describe-tier.js";
export { listLatest, resolveLatest, LATEST, type LatestEntry } from "./routing/latest.js";
// F078 — web search (SEARCH-PLAN).
export { search, SEARCH_PRICE_USD, SearchKeyMissingError, SearchBudgetExceededError, DEFAULT_SEARCH_ROUTES, ZDR_PROVIDERS, routeSearch, memorySearchCache, SEARCH_CACHE_TTL_MS, webSearchTool, runWebSearch } from "./search/index.js";
export type { SearchItem, SearchOptions, SearchProviderId, SearchRequest, SearchResult, SearchCredentials, SearchCache, SearchCapStore, SearchPurpose, SearchRoute, WebSearchContext, WebSearchToolResult } from "./search/index.js";
