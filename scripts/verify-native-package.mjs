import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const platformDir = process.platform + "-" + process.arch;
const nativePath = join(root, "dist", "native", platformDir, "usage-analytics-rs.node");
if (!existsSync(nativePath)) {
  throw new Error("missing packaged native artifact: " + nativePath);
}

const nativeAdapter = await import(pathToFileURL(join(root, "dist", "tools", "usage-report-native.js")).href);
const reportModule = await import(pathToFileURL(join(root, "dist", "tools", "usage-report.js")).href);
const catalogModule = await import(pathToFileURL(join(root, "dist", "catalog.js")).href);
const native = nativeAdapter.loadUsageAnalyticsNative(nativePath);
assert.ok(native, "packaged native module must expose aggregateUsage");

const text = [
  JSON.stringify({ model: "deepseek-chat", usage: { input: 1000000, output: 2 } }),
  JSON.stringify({ model: "missing-model", usage: { input: 4, cacheRead: 3 } }),
  "not json",
].join("\\n");
const expected = reportModule.buildUsageReport(text, catalogModule.MODEL_CATALOG);
const accelerated = nativeAdapter.buildUsageReportNative(text, catalogModule.MODEL_CATALOG, native);
assert.deepStrictEqual(accelerated, expected, "native package must preserve report parity");
assert.deepStrictEqual(
  nativeAdapter.buildUsageReportForMode(text, catalogModule.MODEL_CATALOG, "typescript", native),
  expected,
  "typescript mode must remain available",
);
assert.deepStrictEqual(
  nativeAdapter.buildUsageReportForMode(text, catalogModule.MODEL_CATALOG, "shadow", native),
  expected,
  "shadow mode must return the authoritative TypeScript report",
);
const throwing = { aggregateUsage() { throw new Error("injected native failure"); } };
assert.deepStrictEqual(
  nativeAdapter.buildUsageReportNative(text, catalogModule.MODEL_CATALOG, throwing),
  expected,
  "native failure must replay TypeScript",
);

const packed = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
  cwd: root,
  encoding: "utf8",
  maxBuffer: 16 * 1024 * 1024,
}));
const result = Array.isArray(packed) ? packed[0] : packed.files ? packed : Object.values(packed)[0];
const paths = (result.files ?? []).map((entry) => entry.path);
assert.ok(paths.includes("dist/tools/usage-report-native.js"));
assert.ok(paths.includes("dist/native/" + platformDir + "/usage-analytics-rs.node"));
console.log(JSON.stringify({ nativePath, packagePath: "dist/native/" + platformDir + "/usage-analytics-rs.node", parity: "pass", fallback: "pass" }));
