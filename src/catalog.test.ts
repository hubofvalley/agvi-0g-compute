import { beforeEach, describe, expect, it } from "vitest";
import {
  buildModelCatalog,
  buildModelFromRemote,
  getModelMetadata,
  inferReasoningCapability,
  MODEL_CATALOG,
  resetCatalogMetadataForTests,
  shouldProbeReasoningCapability,
} from "./catalog.js";
import { resetDiscoveryCachesForTests, type RemoteModelCapability } from "./discovery.js";

const row = (overrides: Partial<RemoteModelCapability>): RemoteModelCapability => ({
  id: "example-chat",
  type: "chatbot",
  architecture: { input_modalities: ["text"], output_modalities: ["text"] },
  supported_formats: ["openai"],
  ...overrides,
});

describe("live 0G model catalog", () => {
  beforeEach(() => {
    resetCatalogMetadataForTests();
    resetDiscoveryCachesForTests();
  });

  it("converts a generic text model using router metadata", () => {
    const model = buildModelFromRemote(row({
      id: "gemini-3.7-flash",
      name: "Gemini 3.7 Flash",
      architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
      supported_formats: ["openai", "responses"],
      supported_parameters: ["tools", "reasoning_effort"],
      context_length: 1_000_000,
      max_completion_tokens: 65_536,
      pricing_usd: { prompt: "0.000001", completion: "0.000004" },
    }));

    expect(model).toMatchObject({
      id: "gemini-3.7-flash",
      api: "openai-completions",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 1_000_000,
      maxTokens: 65_536,
      cost: { input: 1, output: 4, cacheRead: 0, cacheWrite: 0 },
    });
    expect(getModelMetadata("gemini-3.7-flash")?.unknownRateClasses).toEqual(["cacheRead", "cacheWrite"]);
    expect(getModelMetadata("gemini-3.7-flash")?.rateNotes).toEqual([
      "cacheRead rate not published by the 0G Router (unknown, not free)",
      "cacheWrite rate not published by the 0G Router (unknown, not free)",
    ]);
  });

  it("uses Anthropic Messages for Claude rows that advertise it", () => {
    const model = buildModelFromRemote(row({
      id: "claude-sonnet-5.5",
      name: "Claude Sonnet 5.5",
      supported_formats: ["openai", "anthropic"],
    }));
    expect(model?.api).toBe("anthropic-messages");
  });

  it("keeps curated metadata for existing models", () => {
    const model = buildModelFromRemote(row({ id: "glm-5.3", max_completion_tokens: 1 }));
    expect(model).toEqual(MODEL_CATALOG.find((entry) => entry.id === "glm-5.3"));
  });

  it("rejects unknown or incomplete model capability rows", () => {
    expect(buildModelFromRemote(row({ type: "experimental-chat" }))).toBeUndefined();
    expect(buildModelFromRemote({ id: "missing-capabilities", type: "chatbot" })).toBeUndefined();
  });

  it("does not expose non-text output models through the text provider", () => {
    for (const type of ["text-to-image", "video-generation", "text-to-speech", "embedding", "decisions"]) {
      expect(buildModelFromRemote(row({
        id: type + "-model",
        type,
        architecture: { input_modalities: ["text"], output_modalities: [type === "embedding" ? "embedding" : "image"] },
      }))).toBeUndefined();
    }
  });

  it("does not retain a curated model omitted by a successful live inventory", () => {
    const catalog = buildModelCatalog([row({ id: "gpt-5.6-sol" })], { includeMissingCurated: false });
    expect(catalog.map((model) => model.id)).toEqual(["gpt-5.6-sol"]);
    expect(catalog.some((model) => model.id === "glm-5.3")).toBe(false);
  });

  it("merges live chat rows while retaining all curated fallback rows", () => {
    const catalog = buildModelCatalog([
      row({ id: "gpt-5.6-sol" }),
      row({ id: "qwen3.8-flash" }),
      row({ id: "image-model", type: "text-to-image", architecture: { output_modalities: ["image"] } }),
    ]);
    expect(catalog).toHaveLength(MODEL_CATALOG.length + 2);
    expect(catalog.map((model) => model.id)).toEqual(expect.arrayContaining([
      ...MODEL_CATALOG.map((model) => model.id),
      "gpt-5.6-sol",
      "qwen3.8-flash",
    ]));
  });

  it("marks under-reported reasoning rows for authenticated probing without model-specific code", () => {
    const remote = row({
      id: "future-deepseek-build",
      description: "A new reasoning and coding model with tools.",
      supported_parameters: ["tools", "stream"],
    });
    expect(shouldProbeReasoningCapability(remote)).toBe(true);
    expect(inferReasoningCapability(remote)).toEqual({
      supportedEfforts: ["high"],
      offSupport: "unsupported",
      source: "catalog",
    });
    expect(buildModelFromRemote(remote)).toMatchObject({
      reasoning: true,
      thinkingLevelMap: { high: "high" },
      compat: {
        supportsReasoningEffort: true,
        supportedReasoningEfforts: ["high"],
      },
    });
  });

  it("projects exact probed effort levels into OpenClaw thinking metadata", () => {
    const remote = row({
      id: "deepseek-v4.1-flash-1017-abliterated",
      description: "Reasoning, coding and tool use.",
      supported_parameters: ["tools", "response_format", "stream"],
    });
    const model = buildModelFromRemote(remote, {
      reasoningCapability: {
        supportedEfforts: ["none", "low", "high", "xhigh", "max"],
        offSupport: "verified",
        defaultEffort: "none",
        source: "probe",
      },
    });
    expect(model).toMatchObject({
      reasoning: true,
      thinkingLevelMap: {
        off: "none",
        low: "low",
        high: "high",
        xhigh: "xhigh",
        max: "max",
      },
      compat: {
        supportsReasoningEffort: true,
        supportedReasoningEfforts: ["none", "low", "high", "xhigh", "max"],
        defaultThinkingLevel: "off",
        reasoningEffortMap: {
          off: "none",
          low: "low",
          high: "high",
          xhigh: "xhigh",
          max: "max",
        },
      },
    });
    expect(getModelMetadata(remote.id)?.thinkingProfile).toEqual({
      levels: [{ id: "off" }, { id: "low" }, { id: "high" }, { id: "xhigh" }, { id: "max" }],
      defaultLevel: "off",
    });
  });

  it("uses conservative semantic profiles for always-on and hybrid models before probing", () => {
    const alwaysOn = row({
      id: "future-always-on",
      description: "Deep thinking is always on and cannot be disabled.",
      supported_parameters: ["reasoning_effort", "stream"],
    });
    expect(shouldProbeReasoningCapability(alwaysOn)).toBe(true);
    expect(buildModelFromRemote(alwaysOn)).toMatchObject({
      reasoning: true,
      thinkingLevelMap: { high: "high" },
    });
    expect(getModelMetadata(alwaysOn.id)?.thinkingProfile).toEqual({
      levels: [{ id: "high" }],
      defaultLevel: "high",
    });

    expect(buildModelFromRemote(alwaysOn, {
      reasoningCapability: {
        supportedEfforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
        offSupport: "verified",
        defaultEffort: "none",
        source: "probe",
      },
    })).toMatchObject({
      reasoning: true,
      thinkingLevelMap: {
        minimal: "minimal",
        low: "low",
        medium: "medium",
        high: "high",
        xhigh: "xhigh",
        max: "max",
      },
      compat: {
        supportedReasoningEfforts: ["minimal", "low", "medium", "high", "xhigh", "max"],
      },
    });
    expect(getModelMetadata(alwaysOn.id)?.thinkingProfile).toEqual({
      levels: [
        { id: "minimal" },
        { id: "low" },
        { id: "medium" },
        { id: "high" },
        { id: "xhigh" },
        { id: "max" },
      ],
      defaultLevel: "high",
    });

    const hybrid = row({
      id: "future-hybrid",
      description: "Hybrid thinking/non-thinking modes with tool use.",
      supported_parameters: ["tools", "stream"],
    });
    expect(shouldProbeReasoningCapability(hybrid)).toBe(true);
    expect(buildModelFromRemote(hybrid)).toMatchObject({
      reasoning: true,
      thinkingLevelMap: { off: "none", high: "high" },
    });
  });

  it("removes stale reasoning metadata when an exact probe proves a model is non-reasoning", () => {
    const remote = row({
      id: "glm-5.3-flash",
      description: "A compatibility row whose route changed upstream.",
      supported_parameters: ["tools", "stream"],
    });
    const model = buildModelFromRemote(remote, {
      reasoningCapability: {
        supportedEfforts: [],
        offSupport: "verified",
        source: "probe",
      },
    }) as unknown as Record<string, unknown>;
    expect(model.reasoning).toBe(false);
    expect(model).not.toHaveProperty("thinkingLevelMap");
    expect(model).not.toHaveProperty("compat");
  });
});
