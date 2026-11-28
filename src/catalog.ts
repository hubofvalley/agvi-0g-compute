import type { ConcreteZeroGTransport } from "./config.js";
import {
  getCachedReasoningCapability,
  type ReasoningCapability,
  type ReasoningEffort,
  type RemoteModelCapability,
} from "./discovery.js";
import { MODEL_IDS, normalizeModelId, type ModelId } from "./identifiers.js";

export type UnknownRateClass = "cacheRead" | "cacheWrite";
export type ThinkingLevelId = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type ThinkingProfile = {
  levels: readonly { id: ThinkingLevelId; label?: string }[];
  defaultLevel?: ThinkingLevelId;
};

export type ModelMetadata = {
  preferredTransports: readonly ConcreteZeroGTransport[];
  supportedFormats: readonly string[];
  teeCapable?: boolean;
  thinkingProfile?: ThinkingProfile;
  unknownRateClasses?: readonly UnknownRateClass[];
  rateNotes?: readonly string[];
};

const { HAIKU, DEEPSEEK, QWEN, GLM, GLM_FULL } = MODEL_IDS;

export const MODEL_METADATA: Record<ModelId, ModelMetadata> = {
  [HAIKU]: {
    preferredTransports: ["messages", "chat-completions", "responses"],
    supportedFormats: ["openai", "anthropic"],
    rateNotes: [
      "cacheRead rate not in public router listing (unverified)",
      "tieredPricing above 100k input not in public router listing (unverified)",
    ],
  },
  [DEEPSEEK]: {
    preferredTransports: ["chat-completions", "responses", "messages"],
    supportedFormats: ["openai", "responses"],
    unknownRateClasses: ["cacheWrite"],
    rateNotes: [
      "cacheWrite has no published rate (unknown, not free); cacheRead verified at $0.0416/M",
    ],
  },
  [QWEN]: {
    preferredTransports: ["chat-completions", "responses", "messages"],
    supportedFormats: ["openai", "responses"],
    unknownRateClasses: ["cacheRead", "cacheWrite"],
    rateNotes: ["cacheRead and cacheWrite rates are not published (unknown, not free)"],
  },
  [GLM]: {
    preferredTransports: ["chat-completions", "messages", "responses"],
    supportedFormats: ["openai", "anthropic", "responses"],
    unknownRateClasses: ["cacheRead", "cacheWrite"],
    rateNotes: ["cacheRead and cacheWrite rates are not published (unknown, not free)"],
    thinkingProfile: {
      levels: [{ id: "high", label: "always on" }],
      defaultLevel: "high",
    },
  },
  [GLM_FULL]: {
    preferredTransports: ["chat-completions", "messages", "responses"],
    supportedFormats: ["openai", "responses", "anthropic"],
    teeCapable: true,
    unknownRateClasses: ["cacheRead", "cacheWrite"],
    rateNotes: ["cacheRead and cacheWrite rates are not published (unknown, not free)"],
    thinkingProfile: {
      levels: [{ id: "high", label: "always on" }],
      defaultLevel: "high",
    },
  },
};

export const MODEL_CATALOG = [
  {
    id: HAIKU,
    name: "Claude Haiku 5.5 (0G Compute, native Messages)",
    api: "anthropic-messages" as const,
    reasoning: true,
    input: ["text", "image"] as ("text" | "image")[],
    cost: {
      input: 0.0999,
      output: 0.5,
      cacheRead: 0.01,
      cacheWrite: 0.125,
      tieredPricing: [
        { range: [0, 100_001] as [number, number], input: 0.0999, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
        { range: [100_001] as [number], input: 0.5, output: 2.5, cacheRead: 0.0499, cacheWrite: 0.625 },
      ],
    },
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  },
  {
    id: DEEPSEEK,
    name: "DeepSeek V4.1 Flash (0G Compute)",
    api: "openai-completions" as const,
    reasoning: true,
    // This exact 0G listing exposes text input. Do not advertise the separate
    // DeepSeek vision variant as an ability of this provider route.
    input: ["text"] as ("text" | "image")[],
    compat: { supportsDeveloperRole: false },
    // Verified: pc.0g.ai/models/deepseek-v4.1-flash "Cache Read / 1M $0.0416".
    // Route caches prefixes automatically. cacheWrite has no published rate: kept 0 and treated as unknown.
    cost: { input: 0.4166, output: 1.6666, cacheRead: 0.0416, cacheWrite: 0 },
    contextWindow: 1_000_000,
    // The router publishes 393,216 tokens, i.e. 384 Ki tokens.
    maxTokens: 393_216,
  },
  {
    id: QWEN,
    name: "Qwen 3.7 Flash (0G Compute)",
    // 0G advertises both Chat Completions and Responses. Live diagnostics on
    // 2026-11-10 reproduced the same first-event stall on both, so keep the
    // existing Chat Completions route rather than changing protocol without a
    // demonstrated reliability benefit.
    api: "openai-completions" as const,
    reasoning: true,
    input: ["text"] as ("text" | "image")[],
    // Live /v1/models currently publishes these input/output rates. Cache
    // pricing is not published, so zero here means "not billable by our cost
    // estimator", not a claim that 0G cache reads/writes are free.
    cost: { input: 0.029167, output: 0.116667, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_000_000,
    // The public listing currently omits max_completion_tokens for Qwen.
    // Preserve AGVI's already-deployed conservative cap until 0G publishes one.
    maxTokens: 262_144,
  },
  {
    id: GLM,
    name: "GLM 5.3 Flash (0G Compute)",
    api: "openai-completions" as const,
    reasoning: true,
    input: ["text", "image"] as ("text" | "image")[],
    thinkingLevelMap: { off: null, high: "high" },
    compat: {
      supportsReasoningEffort: true,
      supportedReasoningEfforts: ["high"],
      reasoningEffortMap: { high: "high" },
    },
    cost: { input: 0.09015, output: 0.3153, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_179_648,
    maxTokens: 131_072,
  },
  {
    id: GLM_FULL,
    name: "GLM 5.3 (0G Compute, TEE-capable)",
    api: "openai-completions" as const,
    reasoning: true,
    input: ["text"] as ("text" | "image")[],
    thinkingLevelMap: { high: "high" },
    compat: {
      supportsReasoningEffort: true,
      supportedReasoningEfforts: ["high"],
      reasoningEffortMap: { high: "high" },
    },
    cost: { input: 1.4, output: 4.4, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_179_648,
    maxTokens: 131_072,
  },
];

type ModelCatalogEntry = (typeof MODEL_CATALOG)[number];

const STATIC_CATALOG_BY_ID = new Map(
  MODEL_CATALOG.map((model) => [normalizeModelId(model.id), model] as const),
);
const DYNAMIC_DEFAULT_MAX_TOKENS = 32_768;
const DYNAMIC_MODEL_METADATA = new Map<string, ModelMetadata>();

export function resetCatalogMetadataForTests(): void {
  DYNAMIC_MODEL_METADATA.clear();
}

function positiveNumber(value: unknown): number | undefined {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) && number > 0 ? number : undefined;
}

function pricingPerMillion(row: RemoteModelCapability, key: string): number {
  const value = positiveNumber(row.pricing_usd?.[key]);
  return value === undefined ? 0 : value * 1_000_000;
}

function hasPublishedPrice(row: RemoteModelCapability, key: string): boolean {
  const value = row.pricing_usd?.[key];
  return value !== undefined && value !== null && Number.isFinite(Number(value));
}

function isTextChatModel(row: RemoteModelCapability): boolean {
  const inputs = row.architecture?.input_modalities;
  const outputs = row.architecture?.output_modalities;
  const formats = row.supported_formats;
  if (row.type !== "chatbot" || !row.id || !inputs?.length || !outputs?.length || !formats?.length) return false;
  return inputs.includes("text") && outputs.includes("text") &&
    formats.some((format) => ["openai", "responses", "anthropic"].includes(format));
}

function selectDynamicApi(row: RemoteModelCapability): string {
  const formats = row.supported_formats ?? ["openai"];
  const label = `${row.id} ${row.name ?? ""} ${row.description ?? ""}`.toLowerCase();
  if (formats.includes("anthropic") && /claude|anthropic/.test(label)) return "anthropic-messages";
  if (formats.includes("openai")) return "openai-completions";
  if (formats.includes("responses")) return "openai-responses";
  return formats.includes("anthropic") ? "anthropic-messages" : "openai-completions";
}

function reasoningText(row: RemoteModelCapability): string {
  return `${row.id} ${row.name ?? ""} ${row.description ?? ""}`.toLowerCase();
}

function explicitlyNonReasoning(text: string): boolean {
  return /\b(?:non[- ]thinking only|no (?:thinking|reasoning) mode|without (?:thinking|reasoning)|not a reasoning model)\b/.test(text);
}

function alwaysReasoning(text: string): boolean {
  return /\b(?:thinking|reasoning|deep thinking)\b[^.]{0,80}\b(?:always on|cannot be (?:turned )?off|cannot be disabled)\b/.test(text) ||
    /\b(?:always-on|always on)\b[^.]{0,40}\b(?:thinking|reasoning)\b/.test(text);
}

function supportsReasoningDisable(text: string): boolean {
  return /\b(?:hybrid (?:thinking|reasoning)(?:\/non-thinking)?|thinking\/non-thinking modes?|can be disabled|can be turned off)\b/.test(text);
}

function reasoningEnabledByDefault(text: string): boolean {
  return /\b(?:thinking|reasoning) (?:is )?(?:on|enabled) by default\b/.test(text);
}

function catalogDefaultReasoningEffort(row: RemoteModelCapability): ReasoningEffort | undefined {
  const value = row.default_parameters?.reasoning_effort;
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return (["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const)
    .find((effort) => effort === normalized);
}

function hasReasoningHint(row: RemoteModelCapability): boolean {
  const parameters = new Set(row.supported_parameters ?? []);
  return parameters.has("reasoning_effort") || parameters.has("thinking") ||
    /\b(?:reasoning|thinking)\b/.test(reasoningText(row));
}

export function inferReasoningCapability(row: RemoteModelCapability): ReasoningCapability | undefined {
  if (selectDynamicApi(row) !== "openai-completions") return undefined;
  const text = reasoningText(row);
  if (explicitlyNonReasoning(text)) {
    return { supportedEfforts: [], offSupport: "verified", defaultEffort: "none", source: "catalog" };
  }
  if (alwaysReasoning(text)) {
    return { supportedEfforts: ["high"], offSupport: "unsupported", defaultEffort: "high", source: "catalog" };
  }
  if (!hasReasoningHint(row)) return undefined;
  if (supportsReasoningDisable(text)) {
    return {
      supportedEfforts: ["none", "high"],
      offSupport: "accepted",
      ...(reasoningEnabledByDefault(text) ? { defaultEffort: "high" as const } : {}),
      source: "catalog",
    };
  }
  return {
    supportedEfforts: ["high"],
    offSupport: "unsupported",
    ...(reasoningEnabledByDefault(text) ? { defaultEffort: "high" as const } : {}),
    source: "catalog",
  };
}

export function shouldProbeReasoningCapability(row: RemoteModelCapability): boolean {
  if (selectDynamicApi(row) !== "openai-completions") return false;
  const text = reasoningText(row);
  if (explicitlyNonReasoning(text)) return false;
  if ((row.supported_parameters ?? []).includes("reasoning_effort")) return true;
  return hasReasoningHint(row) && !alwaysReasoning(text);
}

function effortLevel(effort: ReasoningEffort): ThinkingLevelId {
  return effort === "none" ? "off" : effort;
}

function effectiveReasoningEfforts(
  row: RemoteModelCapability,
  capability: ReasoningCapability,
): ReasoningEffort[] {
  const text = reasoningText(row);
  const verifiedOff = capability.offSupport === "verified" ||
    (capability.offSupport === "accepted" && supportsReasoningDisable(text));
  const forbidOff = !verifiedOff || alwaysReasoning(text);
  return capability.supportedEfforts.filter((effort) => effort !== "none" || !forbidOff);
}

function thinkingProfileForCapability(
  row: RemoteModelCapability,
  capability: ReasoningCapability,
): ThinkingProfile {
  const levels = effectiveReasoningEfforts(row, capability).map((effort) => ({ id: effortLevel(effort) }));
  if (levels.length === 0) return { levels: [{ id: "off" }], defaultLevel: "off" };
  const text = reasoningText(row);
  const declaredDefault = catalogDefaultReasoningEffort(row) ?? capability.defaultEffort;
  const requestedDefault = alwaysReasoning(text) || reasoningEnabledByDefault(text)
    ? "high"
    : declaredDefault
      ? effortLevel(declaredDefault)
      : undefined;
  const defaultLevel = requestedDefault && levels.some(({ id }) => id === requestedDefault)
    ? requestedDefault
    : undefined;
  return { levels, ...(defaultLevel ? { defaultLevel } : {}) };
}

function applyReasoningCapability(
  model: ModelCatalogEntry,
  row: RemoteModelCapability,
  capability: ReasoningCapability,
): ModelCatalogEntry {
  const profile = thinkingProfileForCapability(row, capability);
  const reasoning = profile.levels.some(({ id }) => id !== "off");
  if (!reasoning) {
    const {
      thinkingLevelMap: _thinkingLevelMap,
      compat: currentCompat,
      ...withoutThinkingMap
    } = model as unknown as Record<string, unknown> & {
      thinkingLevelMap?: unknown;
      compat?: Record<string, unknown>;
    };
    const {
      supportsReasoningEffort: _supportsReasoningEffort,
      supportedReasoningEfforts: _supportedReasoningEfforts,
      reasoningEffortMap: _reasoningEffortMap,
      ...remainingCompat
    } = currentCompat ?? {};
    return {
      ...withoutThinkingMap,
      reasoning: false,
      ...(Object.keys(remainingCompat).length ? { compat: remainingCompat } : {}),
    } as unknown as ModelCatalogEntry;
  }
  const supportedEfforts = effectiveReasoningEfforts(row, capability);
  const thinkingLevelMap = Object.fromEntries(supportedEfforts
    .map((effort) => [effortLevel(effort), effort]));
  const reasoningEffortMap = { ...thinkingLevelMap };
  return {
    ...model,
    reasoning: true,
    thinkingLevelMap,
    compat: {
      ...((model as { compat?: Record<string, unknown> }).compat ?? {}),
      supportsDeveloperRole: false,
      supportsReasoningEffort: true,
      supportedReasoningEfforts: supportedEfforts,
      reasoningEffortMap,
      ...(profile.defaultLevel ? { defaultThinkingLevel: profile.defaultLevel } : {}),
    },
  } as unknown as ModelCatalogEntry;
}

function rememberModelMetadata(
  row: RemoteModelCapability,
  preferredTransport: ConcreteZeroGTransport,
  unknownRateClasses: readonly UnknownRateClass[],
  rateNotes: readonly string[],
  capability: ReasoningCapability | undefined,
): void {
  const normalized = normalizeModelId(row.id);
  const curated = MODEL_METADATA[normalized as ModelId];
  const thinkingProfile = capability ? thinkingProfileForCapability(row, capability) : curated?.thinkingProfile;
  DYNAMIC_MODEL_METADATA.set(normalized, {
    ...(curated ?? {}),
    preferredTransports: curated?.preferredTransports ?? [preferredTransport],
    supportedFormats: [...(row.supported_formats ?? curated?.supportedFormats ?? [])],
    ...(thinkingProfile ? { thinkingProfile } : {}),
    ...(unknownRateClasses.length ? { unknownRateClasses } : curated?.unknownRateClasses ? { unknownRateClasses: curated.unknownRateClasses } : {}),
    ...(rateNotes.length ? { rateNotes } : curated?.rateNotes ? { rateNotes: curated.rateNotes } : {}),
  });
}

export function buildModelFromRemote(
  row: RemoteModelCapability,
  options: { reasoningCapability?: ReasoningCapability } = {},
): ModelCatalogEntry | undefined {
  if (!isTextChatModel(row)) return undefined;
  const staticModel = STATIC_CATALOG_BY_ID.get(normalizeModelId(row.id));
  const input = (row.architecture?.input_modalities ?? ["text"])
    .filter((modality): modality is "text" | "image" => modality === "text" || modality === "image");
  if (!input.includes("text")) return undefined;
  const supportedParameters = new Set(row.supported_parameters ?? []);
  const supportsThinking = supportedParameters.has("thinking");
  const contextWindow = positiveNumber(row.context_length);
  const maxTokens = positiveNumber(row.max_completion_tokens) ??
    Math.min(contextWindow ?? DYNAMIC_DEFAULT_MAX_TOKENS, DYNAMIC_DEFAULT_MAX_TOKENS);
  const api = selectDynamicApi(row);
  const preferredTransport = api === "anthropic-messages" ? "messages" :
    api === "openai-responses" ? "responses" : "chat-completions";
  const unknownRateClasses: UnknownRateClass[] = [];
  const rateNotes: string[] = [];
  if (!hasPublishedPrice(row, "cache_read")) {
    unknownRateClasses.push("cacheRead");
    rateNotes.push("cacheRead rate not published by the 0G Router (unknown, not free)");
  }
  if (!hasPublishedPrice(row, "cache_write")) {
    unknownRateClasses.push("cacheWrite");
    rateNotes.push("cacheWrite rate not published by the 0G Router (unknown, not free)");
  }
  const reasoningCapability = options.reasoningCapability ??
    getCachedReasoningCapability(row.id) ??
    inferReasoningCapability(row);
  rememberModelMetadata(row, preferredTransport, unknownRateClasses, rateNotes, reasoningCapability);
  if (staticModel) {
    return reasoningCapability ? applyReasoningCapability(staticModel, row, reasoningCapability) : staticModel;
  }
  const model = {
    id: row.id,
    name: `${row.name ?? row.id} (0G Compute)`,
    api,
    reasoning: supportsThinking,
    ...(supportsThinking ? { thinkingLevelMap: { high: "high" } } : {}),
    input,
    compat: { supportsDeveloperRole: false },
    cost: {
      input: pricingPerMillion(row, "prompt"),
      output: pricingPerMillion(row, "completion"),
      cacheRead: pricingPerMillion(row, "cache_read"),
      cacheWrite: pricingPerMillion(row, "cache_write"),
    },
    ...(contextWindow ? { contextWindow } : {}),
    maxTokens,
  } as unknown as ModelCatalogEntry;
  return reasoningCapability ? applyReasoningCapability(model, row, reasoningCapability) : model;
}

/**
 * Merge the live router inventory with curated overrides. Unsupported 0G
 * modalities are intentionally omitted from the text-provider catalog; their
 * IDs remain available to capability-specific adapters when those are added.
 */
export function buildModelCatalog(
  rows: readonly RemoteModelCapability[],
  options: {
    includeMissingCurated?: boolean;
    reasoningCapabilities?: ReadonlyMap<string, ReasoningCapability>;
  } = {},
): ModelCatalogEntry[] {
  const includeMissingCurated = options.includeMissingCurated !== false;
  const models = includeMissingCurated ? [...MODEL_CATALOG] : [];
  const seen = new Set(models.map((model) => normalizeModelId(model.id)));
  for (const row of rows) {
    const model = buildModelFromRemote(row, {
      reasoningCapability: options.reasoningCapabilities?.get(normalizeModelId(row.id)),
    });
    if (!model) continue;
    const normalized = normalizeModelId(model.id);
    if (seen.has(normalized)) {
      const index = models.findIndex((entry) => normalizeModelId(entry.id) === normalized);
      if (index >= 0) models[index] = model;
      continue;
    }
    seen.add(normalized);
    models.push(model);
  }
  return models;
}

export function getModelMetadata(modelId: string | undefined): ModelMetadata | undefined {
  const normalized = normalizeModelId(modelId);
  const curated = MODEL_METADATA[normalized as ModelId];
  const dynamic = DYNAMIC_MODEL_METADATA.get(normalized);
  if (!dynamic) return curated;
  return { ...(curated ?? {}), ...dynamic };
}
