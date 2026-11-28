import { createHash } from "node:crypto";
import { ROUTER_BASE_URL } from "./identifiers.js";
export { ROUTER_BASE_URL };
export const REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
let modelCache;
let modelRefreshInFlight;
const providerCache = new Map();
const providerRefreshInFlight = new Map();
const reasoningCache = new Map();
const reasoningRefreshInFlight = new Map();
const latestReasoningByModel = new Map();
const reasoningFailureBackoff = new Map();
const MAX_PROVIDER_CACHE_ENTRIES = 128;
const MAX_REASONING_CACHE_ENTRIES = 256;
const REASONING_CAPABILITY_TTL_MS = 24 * 60 * 60 * 1_000;
const REASONING_FAILURE_BACKOFF_MS = 5 * 60 * 1_000;
const REASONING_PROBE_TIMEOUT_MS = 30_000;
const REASONING_PROBE_PROMPT = "Starting with 7, double it, add 9, multiply by 3, then subtract 6. Reply with only the final number.";
function pruneProviderCache(now = Date.now()) {
    for (const [key, cached] of providerCache) {
        if (cached.expiresAt <= now)
            providerCache.delete(key);
    }
    while (providerCache.size >= MAX_PROVIDER_CACHE_ENTRIES) {
        const oldest = providerCache.keys().next().value;
        if (oldest === undefined)
            break;
        providerCache.delete(oldest);
    }
}
function pruneReasoningCaches(now = Date.now()) {
    for (const [key, cached] of reasoningCache) {
        if (cached.expiresAt <= now)
            reasoningCache.delete(key);
    }
    for (const [key, expiresAt] of reasoningFailureBackoff) {
        if (expiresAt <= now)
            reasoningFailureBackoff.delete(key);
    }
    while (reasoningCache.size >= MAX_REASONING_CACHE_ENTRIES) {
        const oldest = reasoningCache.keys().next().value;
        if (oldest === undefined)
            break;
        reasoningCache.delete(oldest);
    }
    while (reasoningFailureBackoff.size >= MAX_REASONING_CACHE_ENTRIES) {
        const oldest = reasoningFailureBackoff.keys().next().value;
        if (oldest === undefined)
            break;
        reasoningFailureBackoff.delete(oldest);
    }
}
export function resetDiscoveryCachesForTests() {
    modelCache = undefined;
    modelRefreshInFlight = undefined;
    providerCache.clear();
    providerRefreshInFlight.clear();
    reasoningCache.clear();
    reasoningRefreshInFlight.clear();
    latestReasoningByModel.clear();
    reasoningFailureBackoff.clear();
}
function ttlMs(config) {
    return Math.max(1, config.ttlSeconds) * 1_000;
}
function providerCacheKey(modelId, apiKey) {
    const fingerprint = createHash("sha256").update(apiKey).digest("hex").slice(0, 16);
    return `${modelId}:${fingerprint}`;
}
function reasoningCacheKey(modelId, apiKey) {
    return providerCacheKey(modelId.trim().toLowerCase(), apiKey);
}
function isRecord(value) {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function collectNestedStrings(value, output, depth = 0) {
    if (depth > 4)
        return;
    if (typeof value === "string") {
        output.push(value);
        const trimmed = value.trim();
        if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
            try {
                collectNestedStrings(JSON.parse(trimmed), output, depth + 1);
            }
            catch {
                // The router often nests provider errors as JSON strings, but plain text is valid too.
            }
        }
        return;
    }
    if (Array.isArray(value)) {
        for (const entry of value)
            collectNestedStrings(entry, output, depth + 1);
        return;
    }
    if (isRecord(value)) {
        for (const entry of Object.values(value))
            collectNestedStrings(entry, output, depth + 1);
    }
}
export function extractReasoningEffortsFromError(body) {
    const strings = [];
    try {
        collectNestedStrings(JSON.parse(body), strings);
    }
    catch {
        strings.push(body);
    }
    const candidates = strings
        .filter((value) => /reasoning[_ ]effort/i.test(value))
        .map((value) => {
        const found = new Set();
        for (const match of value.toLowerCase().matchAll(/\b(none|minimal|low|medium|high|xhigh|max)\b/g)) {
            found.add(match[1]);
        }
        return REASONING_EFFORTS.filter((effort) => found.has(effort));
    })
        .filter((efforts) => efforts.length > 0)
        .sort((left, right) => left.length - right.length);
    return candidates[0] ?? [];
}
function reasoningTokenCount(value) {
    if (!isRecord(value))
        return undefined;
    const usage = isRecord(value.usage) ? value.usage : undefined;
    const completionDetails = usage && isRecord(usage.completion_tokens_details) ? usage.completion_tokens_details : undefined;
    const outputDetails = usage && isRecord(usage.output_tokens_details) ? usage.output_tokens_details : undefined;
    const raw = completionDetails?.reasoning_tokens ?? outputDetails?.reasoning_tokens ?? usage?.reasoning_tokens;
    return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : undefined;
}
async function probeDefaultReasoning(modelId, apiKey, config, signal) {
    const timeout = Math.max(config.timeoutMs, REASONING_PROBE_TIMEOUT_MS);
    const requestSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeout)])
        : AbortSignal.timeout(timeout);
    const response = await fetch(`${ROUTER_BASE_URL}/chat/completions`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            Accept: "application/json",
        },
        body: JSON.stringify({
            model: modelId,
            messages: [{ role: "user", content: REASONING_PROBE_PROMPT }],
            stream: false,
            max_tokens: 8,
        }),
        signal: requestSignal,
    });
    const body = (await response.text()).slice(0, 64 * 1_024);
    if (!response.ok)
        return undefined;
    try {
        return reasoningTokenCount(JSON.parse(body));
    }
    catch {
        return undefined;
    }
}
async function probeReasoningEffort(modelId, apiKey, effort, config, signal) {
    const timeout = Math.max(config.timeoutMs, REASONING_PROBE_TIMEOUT_MS);
    const requestSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeout)])
        : AbortSignal.timeout(timeout);
    const response = await fetch(`${ROUTER_BASE_URL}/chat/completions`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            Accept: "application/json",
        },
        body: JSON.stringify({
            model: modelId,
            messages: [{ role: "user", content: REASONING_PROBE_PROMPT }],
            stream: false,
            max_tokens: 8,
            reasoning_effort: effort,
        }),
        signal: requestSignal,
    });
    const body = (await response.text()).slice(0, 64 * 1_024);
    if (response.ok) {
        let parsed;
        try {
            parsed = JSON.parse(body);
        }
        catch {
            parsed = undefined;
        }
        const reasoningTokens = reasoningTokenCount(parsed);
        return { effort, accepted: true, ...(reasoningTokens === undefined ? {} : { reasoningTokens }) };
    }
    if (response.status === 400 || response.status === 422) {
        const advertisedEfforts = extractReasoningEffortsFromError(body).filter((candidate) => candidate !== effort);
        if (!advertisedEfforts.length && !/reasoning[_ ]effort/i.test(body)) {
            throw new Error(`0G reasoning capability probe was rejected without reasoning-effort evidence (HTTP ${response.status})`);
        }
        return {
            effort,
            accepted: false,
            advertisedEfforts,
        };
    }
    throw new Error(`0G reasoning capability probe HTTP ${response.status}`);
}
function capabilityFromProbeResults(results, defaultReasoningTokens) {
    const supported = new Set();
    for (const result of results)
        if (result.accepted)
            supported.add(result.effort);
    const rejectedWithList = results
        .filter((result) => !result.accepted && result.advertisedEfforts?.length)
        .sort((left, right) => (left.advertisedEfforts?.length ?? 0) - (right.advertisedEfforts?.length ?? 0))[0];
    if (rejectedWithList?.advertisedEfforts) {
        for (const effort of rejectedWithList.advertisedEfforts)
            supported.add(effort);
        for (const result of results)
            if (!result.accepted)
                supported.delete(result.effort);
    }
    const none = results.find((result) => result.effort === "none");
    const offSupport = !none?.accepted
        ? "unsupported"
        : none.reasoningTokens === 0
            ? "verified"
            : none.reasoningTokens === undefined
                ? "accepted"
                : "unsupported";
    if (offSupport === "unsupported")
        supported.delete("none");
    return {
        supportedEfforts: REASONING_EFFORTS.filter((effort) => supported.has(effort)),
        offSupport,
        ...(defaultReasoningTokens === 0
            ? { defaultEffort: "none" }
            : defaultReasoningTokens !== undefined && defaultReasoningTokens > 0
                ? { defaultEffort: "high" }
                : {}),
        source: "probe",
    };
}
async function runReasoningCapabilityProbe(modelId, apiKey, config, signal) {
    const results = [];
    const run = async (effort) => {
        const result = await probeReasoningEffort(modelId, apiKey, effort, config, signal);
        results.push(result);
        return result;
    };
    const [defaultReasoningTokens, none, minimal] = await Promise.all([
        probeDefaultReasoning(modelId, apiKey, config, signal).catch(() => undefined),
        run("none"),
        run("minimal"),
    ]);
    if ([none, minimal].some((result) => !result.accepted && result.advertisedEfforts?.length)) {
        return capabilityFromProbeResults(results, defaultReasoningTokens);
    }
    const max = await run("max");
    if (!max.accepted && max.advertisedEfforts?.length) {
        return capabilityFromProbeResults(results, defaultReasoningTokens);
    }
    await Promise.all(["low", "medium", "high", "xhigh"].map((effort) => run(effort)));
    return capabilityFromProbeResults(results, defaultReasoningTokens);
}
export function getCachedReasoningCapability(modelId) {
    const key = modelId.trim().toLowerCase();
    const cached = latestReasoningByModel.get(key);
    if (!cached)
        return undefined;
    if (cached.expiresAt <= Date.now()) {
        latestReasoningByModel.delete(key);
        return undefined;
    }
    return cached.value;
}
export async function discoverReasoningCapability(modelId, apiKey, config, signal) {
    const key = reasoningCacheKey(modelId, apiKey);
    const now = Date.now();
    pruneReasoningCaches(now);
    const cached = reasoningCache.get(key);
    if (cached && cached.expiresAt > now)
        return cached.value;
    const existing = reasoningRefreshInFlight.get(key);
    if (existing)
        return existing;
    if ((reasoningFailureBackoff.get(key) ?? 0) > now) {
        throw new Error("0G reasoning capability probe is temporarily backed off after a previous failure");
    }
    const refresh = runReasoningCapabilityProbe(modelId, apiKey, config, signal);
    reasoningRefreshInFlight.set(key, refresh);
    try {
        const capability = await refresh;
        const expiresAt = Date.now() + REASONING_CAPABILITY_TTL_MS;
        reasoningCache.set(key, { expiresAt, value: capability });
        reasoningFailureBackoff.delete(key);
        latestReasoningByModel.set(modelId.trim().toLowerCase(), { expiresAt, value: capability });
        return capability;
    }
    catch (error) {
        if (!signal?.aborted)
            reasoningFailureBackoff.set(key, Date.now() + REASONING_FAILURE_BACKOFF_MS);
        throw error;
    }
    finally {
        reasoningRefreshInFlight.delete(key);
    }
}
async function fetchJson(url, init, timeoutMs) {
    const signal = init.signal
        ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs);
    const response = await fetch(url, { ...init, signal });
    if (!response.ok)
        throw new Error(`0G discovery HTTP ${response.status}`);
    return response.json();
}
async function refreshModels(config, signal) {
    if (modelRefreshInFlight)
        return modelRefreshInFlight;
    const refresh = (async () => {
        const raw = await fetchJson(`${ROUTER_BASE_URL}/models`, { signal }, config.timeoutMs);
        const map = new Map();
        for (const row of raw.data ?? [])
            if (row?.id)
                map.set(row.id, row);
        modelCache = { fetchedAt: Date.now(), value: map };
    })();
    modelRefreshInFlight = refresh.finally(() => {
        modelRefreshInFlight = undefined;
    });
    return modelRefreshInFlight;
}
/**
 * Fast-path capability lookup for ordinary inference. Fresh cache is returned
 * immediately. Expired cache is served stale while exactly one refresh runs in
 * the background. A cold miss also starts a background refresh but returns
 * undefined so callers can fall back to plugin-owned static capabilities
 * instead of delaying TTFT on discovery I/O.
 */
export function discoverModelSWR(modelId, config, onRefreshError) {
    if (!config.enabled)
        return undefined;
    const now = Date.now();
    const cached = modelCache?.value.get(modelId);
    if (modelCache && now - modelCache.fetchedAt < ttlMs(config))
        return cached;
    void refreshModels(config).catch((error) => onRefreshError?.(error));
    return cached;
}
/** Return the cached/live 0G model inventory in router order. */
export async function discoverModels(config, signal) {
    if (!config.enabled)
        return [];
    const now = Date.now();
    if (!modelCache || now - modelCache.fetchedAt >= ttlMs(config))
        await refreshModels(config, signal);
    return [...(modelCache?.value.values() ?? [])];
}
export async function discoverModel(modelId, config) {
    if (!config.enabled)
        return undefined;
    const now = Date.now();
    if (!modelCache || now - modelCache.fetchedAt >= ttlMs(config)) {
        await refreshModels(config);
    }
    return modelCache?.value.get(modelId);
}
async function refreshProviders(modelId, apiKey, config) {
    const cacheKey = providerCacheKey(modelId, apiKey);
    const existing = providerRefreshInFlight.get(cacheKey);
    if (existing)
        return existing;
    pruneProviderCache();
    const refresh = (async () => {
        const url = `${ROUTER_BASE_URL}/providers?model=${encodeURIComponent(modelId)}`;
        const raw = await fetchJson(url, { headers: { Authorization: `Bearer ${apiKey}` } }, config.timeoutMs);
        const rows = Array.isArray(raw) ? raw : raw.data ?? [];
        providerCache.set(cacheKey, { expiresAt: Date.now() + ttlMs(config), value: rows });
        return rows;
    })();
    providerRefreshInFlight.set(cacheKey, refresh);
    try {
        return await refresh;
    }
    finally {
        providerRefreshInFlight.delete(cacheKey);
    }
}
export async function discoverProviders(modelId, apiKey, config) {
    if (!config.enabled)
        return [];
    const now = Date.now();
    pruneProviderCache(now);
    const cached = providerCache.get(providerCacheKey(modelId, apiKey));
    if (cached && cached.expiresAt > now)
        return cached.value;
    return refreshProviders(modelId, apiKey, config);
}
