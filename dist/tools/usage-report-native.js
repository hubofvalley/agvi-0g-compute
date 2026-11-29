import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { getModelMetadata } from '../catalog.js';
import { normalizeModelId } from '../identifiers.js';
import { buildUsageReport, } from './usage-report.js';
const CLASSES = ['input', 'output', 'cacheRead', 'cacheWrite'];
const UNKNOWN_MODEL = 0xffffffff;
function effectiveBase(modelId, cost) {
    const unknown = getModelMetadata(modelId)?.unknownRateClasses ?? [];
    if (unknown.length === 0)
        return cost;
    const copy = { ...cost };
    for (const cls of unknown)
        delete copy[cls];
    return copy;
}
function nativeRateSet(rates) {
    let knownMask = 0;
    const values = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    for (let i = 0; i < CLASSES.length; i++) {
        const cls = CLASSES[i];
        const value = rates[cls];
        if (typeof value === 'number' && Number.isFinite(value)) {
            values[cls] = value;
            knownMask |= 1 << i;
        }
    }
    return { ...values, knownMask };
}
function nativeRatePlan(modelId, cost) {
    const tiers = [];
    for (const tier of cost.tieredPricing ?? []) {
        const start = tier.range[0];
        const openEnded = tier.range.length < 2 || tier.range[1] === undefined;
        const end = openEnded ? 0 : tier.range[1];
        if (typeof start !== 'number' || Number.isNaN(start) ||
            (!openEnded && (typeof end !== 'number' || Number.isNaN(end)))) {
            throw new TypeError('unsupported tier range');
        }
        tiers.push({ start, end, openEnded, rates: nativeRateSet(tier) });
    }
    return { base: nativeRateSet(effectiveBase(modelId, cost)), tiers };
}
function prepareRuntime(catalog) {
    const byId = new Map();
    const plans = [];
    for (const entry of catalog) {
        if (byId.has(entry.id))
            continue;
        const slot = plans.length;
        const plan = nativeRatePlan(entry.id, entry.cost);
        const prepared = {
            entry,
            slot,
            cost: effectiveBase(entry.id, entry.cost),
            plan,
            notes: [...(getModelMetadata(entry.id)?.rateNotes ?? [])],
        };
        byId.set(entry.id, prepared);
        plans.push(plan);
    }
    return { byId, plans };
}
function parseRecord(line) {
    let parsed;
    try {
        parsed = JSON.parse(line);
    }
    catch {
        return undefined;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
        return undefined;
    return parsed;
}
function numericUsage(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return undefined;
    const source = raw;
    const output = {};
    let any = false;
    for (const cls of CLASSES) {
        const value = source[cls];
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
            output[cls] = value;
            any = true;
        }
    }
    return any ? output : undefined;
}
function normalizedRecordModel(raw) {
    if (typeof raw !== 'string')
        return undefined;
    const id = raw.startsWith('agvi-0g-compute/') ? raw.slice('agvi-0g-compute/'.length) : raw;
    return normalizeModelId(id);
}
function packReport(text, runtime) {
    const lines = text.split(String.fromCharCode(10));
    const capacity = lines.length;
    const groups = [];
    const groupByLabel = new Map();
    const modelSlot = new Uint32Array(capacity);
    const groupSlot = new Uint32Array(capacity);
    const input = new Float64Array(capacity);
    const output = new Float64Array(capacity);
    const cacheRead = new Float64Array(capacity);
    const cacheWrite = new Float64Array(capacity);
    let totalRecords = 0;
    let skippedLines = 0;
    for (const line of lines) {
        if (!line.trim())
            continue;
        const record = parseRecord(line);
        if (!record) {
            skippedLines++;
            continue;
        }
        const usage = numericUsage(record.usage);
        const modelId = normalizedRecordModel(record.model);
        if (!usage || !modelId) {
            skippedLines++;
            continue;
        }
        const plan = runtime.byId.get(modelId);
        const label = plan ? modelId : 'unknown-model';
        let group = groupByLabel.get(label);
        if (!group) {
            group = {
                slot: groups.length,
                label,
                notes: plan ? [...plan.notes] : ['not in plugin catalog: no rate applied'],
            };
            groupByLabel.set(label, group);
            groups.push(group);
        }
        modelSlot[totalRecords] = plan ? plan.slot : UNKNOWN_MODEL;
        groupSlot[totalRecords] = group.slot;
        input[totalRecords] = usage.input ?? 0;
        output[totalRecords] = usage.output ?? 0;
        cacheRead[totalRecords] = usage.cacheRead ?? 0;
        cacheWrite[totalRecords] = usage.cacheWrite ?? 0;
        totalRecords++;
    }
    return {
        runtime,
        groups,
        totalRecords,
        skippedLines,
        batch: {
            modelSlot: modelSlot.subarray(0, totalRecords),
            groupSlot: groupSlot.subarray(0, totalRecords),
            input: input.subarray(0, totalRecords),
            output: output.subarray(0, totalRecords),
            cacheRead: cacheRead.subarray(0, totalRecords),
            cacheWrite: cacheWrite.subarray(0, totalRecords),
        },
    };
}
function decodeUnknown(result, groupSlot) {
    const values = [];
    let ended = false;
    for (let i = 0; i < CLASSES.length; i++) {
        const code = result.unknownOrder[groupSlot * CLASSES.length + i];
        if (code === 255) {
            ended = true;
            continue;
        }
        if (ended || code >= CLASSES.length)
            return undefined;
        values.push(CLASSES[code]);
    }
    return values;
}
function validResult(result, groupCount, expectedRecords) {
    if (!(result.records instanceof Uint32Array) ||
        !(result.tokens instanceof Float64Array) ||
        !(result.usd instanceof Float64Array) ||
        !(result.unknownOrder instanceof Uint8Array) ||
        result.records.length !== groupCount ||
        result.tokens.length !== groupCount * CLASSES.length ||
        result.usd.length !== groupCount ||
        result.unknownOrder.length !== groupCount * CLASSES.length)
        return false;
    let recordCount = 0;
    for (const value of result.records)
        recordCount += value;
    if (recordCount !== expectedRecords)
        return false;
    return [...result.tokens, ...result.usd].every((value) => Number.isFinite(value));
}
function reconstructReport(packed, result) {
    if (!validResult(result, packed.groups.length, packed.totalRecords))
        return undefined;
    const models = [];
    for (const group of packed.groups) {
        const unknownRateClasses = decodeUnknown(result, group.slot);
        if (!unknownRateClasses)
            return undefined;
        const tokens = {
            input: result.tokens[group.slot * 4],
            output: result.tokens[group.slot * 4 + 1],
            cacheRead: result.tokens[group.slot * 4 + 2],
            cacheWrite: result.tokens[group.slot * 4 + 3],
        };
        models.push({
            model: group.label,
            records: result.records[group.slot],
            tokens,
            estimatedUsd: result.usd[group.slot],
            unknownRateClasses,
            notes: [...group.notes],
        });
    }
    return { estimated: true, totalRecords: packed.totalRecords, skippedLines: packed.skippedLines, models };
}
export function packagedUsageAnalyticsNativePath() {
    return fileURLToPath(new URL('../native/' + process.platform + '-' + process.arch + '/usage-analytics-rs.node', import.meta.url));
}
export function loadUsageAnalyticsNative(modulePath = process.env.AGVI_USAGE_ANALYTICS_NATIVE ?? packagedUsageAnalyticsNativePath()) {
    try {
        const loaded = createRequire(import.meta.url)(modulePath);
        return typeof loaded.aggregateUsage === 'function' ? loaded : undefined;
    }
    catch {
        return undefined;
    }
}
export function createUsageReportNativeRunner(catalog, native = loadUsageAnalyticsNative()) {
    const fallback = (jsonlText) => buildUsageReport(jsonlText, catalog);
    if (!native)
        return fallback;
    let runtime;
    try {
        runtime = prepareRuntime(catalog);
    }
    catch {
        return fallback;
    }
    return (jsonlText) => {
        try {
            const packed = packReport(jsonlText, runtime);
            const result = native.aggregateUsage(packed.batch, runtime.plans, packed.groups.length);
            return reconstructReport(packed, result) ?? fallback(jsonlText);
        }
        catch {
            return fallback(jsonlText);
        }
    };
}
export function buildUsageReportNative(jsonlText, catalog, native = loadUsageAnalyticsNative()) {
    return createUsageReportNativeRunner(catalog, native)(jsonlText);
}
/** Runs native and TypeScript during rollout diagnostics, but returns the authoritative TS result. */
export function buildUsageReportNativeShadow(jsonlText, catalog, native = loadUsageAnalyticsNative()) {
    const reference = buildUsageReport(jsonlText, catalog);
    if (!native)
        return reference;
    try {
        const accelerated = createUsageReportNativeRunner(catalog, native)(jsonlText);
        if (JSON.stringify(accelerated) !== JSON.stringify(reference))
            return reference;
    }
    catch {
        // Shadow diagnostics must never affect the authoritative result.
    }
    return reference;
}
export function resolveUsageAnalyticsMode(raw = process.env.AGVI_USAGE_ANALYTICS_MODE) {
    if (raw === 'shadow')
        return 'shadow';
    if (raw === 'typescript')
        return 'typescript';
    return 'native';
}
export function buildUsageReportForMode(jsonlText, catalog, mode = resolveUsageAnalyticsMode(), native = loadUsageAnalyticsNative()) {
    if (mode === 'typescript')
        return buildUsageReport(jsonlText, catalog);
    if (mode === 'shadow')
        return buildUsageReportNativeShadow(jsonlText, catalog, native);
    return buildUsageReportNative(jsonlText, catalog, native);
}
