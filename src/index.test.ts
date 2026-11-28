import { beforeEach, describe, it, expect, vi } from "vitest";
import type { OpenClawPluginApi, ProviderPlugin } from "openclaw/plugin-sdk/plugin-entry";
import entry, { collectActiveZeroGModelIds, DEFAULT_REQUEST_TIMEOUT_SECONDS } from "./index.js";
import { resetDiscoveryCachesForTests } from "./discovery.js";
import { MODEL_CATALOG, resetCatalogMetadataForTests } from "./catalog.js";

describe("agvi-0g-compute", () => {
  beforeEach(() => {
    resetDiscoveryCachesForTests();
    resetCatalogMetadataForTests();
  });

  it("registers a keyed provider without publishing unauthenticated credentials", async () => {
    const providers: ProviderPlugin[] = [];
    const api = { registerProvider: (p: ProviderPlugin) => providers.push(p) } as Partial<OpenClawPluginApi>;
    entry.register(api as OpenClawPluginApi);
    expect(providers).toHaveLength(1);
    const provider = providers[0];
    expect(provider.id).toBe("agvi-0g-compute");
    expect(provider.auth).toMatchObject([{ id: "api-key", kind: "api_key" }]);
    expect(provider.catalog).toBeDefined();
    const context = (apiKey?: string) => ({
      config: { models: { providers: {} } },
      env: {},
      resolveProviderApiKey: () => ({ apiKey }),
    });
    expect(await provider.catalog!.run(context(undefined))).toBeNull();
    resetDiscoveryCachesForTests();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      data: [{ id: "gpt-5.6-sol", type: "chatbot", supported_formats: ["openai"], architecture: { input_modalities: ["text"], output_modalities: ["text"] } }],
    }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    try {
      const result = await provider.catalog!.run(context("test-key"));
      expect(result?.provider?.baseUrl).toBe("https://router-api.0g.ai/v1");
      expect(result?.provider?.timeoutSeconds).toBe(DEFAULT_REQUEST_TIMEOUT_SECONDS);
      expect(result?.provider?.models?.map((m) => [m.id, m.api, m.reasoning])).toEqual([
        ["gpt-5.6-sol", "openai-completions", false],
      ]);
    } finally {
      globalThis.fetch = originalFetch;
      resetDiscoveryCachesForTests();
    }
  });

  it("falls back to curated rows when live catalog refresh fails", async () => {
    const providers: ProviderPlugin[] = [];
    entry.register({ registerProvider: (p: ProviderPlugin) => providers.push(p), pluginConfig: {} } as unknown as OpenClawPluginApi);
    resetDiscoveryCachesForTests();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => { throw new Error("router unavailable"); }) as typeof fetch;
    try {
      const provider = providers[0];
      const result = await provider.catalog!.run({
        config: { models: { providers: {} } },
        env: {},
        resolveProviderApiKey: () => ({ apiKey: "test-key" }),
      } as never);
      expect(result?.provider?.models?.map((model) => model.id)).toEqual(MODEL_CATALOG.map((model) => model.id));
    } finally {
      globalThis.fetch = originalFetch;
      resetDiscoveryCachesForTests();
    }
  });

  it("owns the GLM thinking profile so OpenClaw accepts high for the always-thinking Flash route", () => {
    const providers: ProviderPlugin[] = [];
    entry.register({ registerProvider: (p: ProviderPlugin) => providers.push(p), pluginConfig: {} } as unknown as OpenClawPluginApi);
    const resolve = providers[0].resolveThinkingProfile!;
    expect(resolve({ provider: "agvi-0g-compute", modelId: "glm-5.3-flash" })).toEqual({
      levels: [{ id: "high", label: "always on" }],
      defaultLevel: "high",
    });
    expect(resolve({ provider: "agvi-0g-compute", modelId: "glm-5.3" })).toEqual({
      levels: [{ id: "high", label: "always on" }],
      defaultLevel: "high",
    });
  });

  it("collects only active provider references, not allowlist object keys", () => {
    expect(collectActiveZeroGModelIds({
      agents: {
        defaults: {
          models: { "agvi-0g-compute/allowed-only": {} },
          subagents: { model: { primary: "agvi-0g-compute/active-model" } },
          fallbacks: ["agvi-0g-compute/fallback-model"],
        },
      },
    })).toEqual(["active-model", "fallback-model"]);
  });

  it("automatically probes active under-reported models and exposes their exact effort profile", async () => {
    const providers: ProviderPlugin[] = [];
    entry.register({ registerProvider: (p: ProviderPlugin) => providers.push(p), pluginConfig: {} } as unknown as OpenClawPluginApi);
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).endsWith("/models")) {
        return new Response(JSON.stringify({
          data: [{
            id: "deepseek-v4.1-flash-1017-abliterated",
            name: "DeepSeek V4.1 Flash 1017 Abliterated",
            description: "Reasoning, coding and tool use.",
            type: "chatbot",
            architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
            supported_formats: ["openai", "responses", "anthropic"],
            supported_parameters: ["tools", "response_format", "stream"],
            context_length: 1_048_576,
            max_completion_tokens: 393_216,
          }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      const payload = JSON.parse(String(init?.body)) as { reasoning_effort?: string };
      if (payload.reasoning_effort === undefined) {
        return new Response(JSON.stringify({
          usage: { completion_tokens_details: { reasoning_tokens: 0 } },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (payload.reasoning_effort === "none") {
        return new Response(JSON.stringify({
          usage: { completion_tokens_details: { reasoning_tokens: 0 } },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({
        error: {
          message: JSON.stringify({
            error: { message: "DeepSeek reasoning_effort must be low, high, xhigh, max, or an integer." },
          }),
        },
      }), { status: 400, headers: { "content-type": "application/json" } });
    });
    globalThis.fetch = fetchMock as typeof fetch;
    try {
      const context = {
        config: {
          agents: {
            defaults: {
              subagents: { model: { primary: "agvi-0g-compute/deepseek-v4.1-flash-1017-abliterated" } },
            },
          },
          models: { providers: {} },
        },
        env: {},
        resolveProviderApiKey: () => ({ apiKey: "test-key" }),
      } as never;
      const first = await providers[0].catalog!.run(context);
      const second = await providers[0].catalog!.run(context);
      const model = first?.provider?.models?.find((entry) => entry.id === "deepseek-v4.1-flash-1017-abliterated");
      expect(model).toMatchObject({
        reasoning: true,
        thinkingLevelMap: { off: "none", low: "low", high: "high", xhigh: "xhigh", max: "max" },
        compat: {
          supportedReasoningEfforts: ["none", "low", "high", "xhigh", "max"],
          defaultThinkingLevel: "off",
        },
      });
      expect(second?.provider?.models).toEqual(first?.provider?.models);
      expect(providers[0].resolveThinkingProfile?.({
        provider: "agvi-0g-compute",
        modelId: "deepseek-v4.1-flash-1017-abliterated",
      } as never)).toEqual({
        levels: [{ id: "off" }, { id: "low" }, { id: "high" }, { id: "xhigh" }, { id: "max" }],
        defaultLevel: "off",
      });
      expect(fetchMock).toHaveBeenCalledTimes(4);
    } finally {
      globalThis.fetch = originalFetch;
      resetDiscoveryCachesForTests();
      resetCatalogMetadataForTests();
    }
  });
});
