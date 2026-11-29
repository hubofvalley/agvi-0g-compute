import { describe, expect, it } from "vitest";
import { buildUsageReport } from "./usage-report.js";
import {
  buildUsageReportForMode,
  buildUsageReportNative,
  packagedUsageAnalyticsNativePath,
  resolveUsageAnalyticsMode,
  type NativeUsageAnalytics,
} from "./usage-report-native.js";

describe("usage-report native production seam", () => {
  const catalog = [{ id: "m", cost: { input: 1, output: 2 } }];
  const text = JSON.stringify({ model: "m", usage: { input: 1, output: 1 } });
  const expected = buildUsageReport(text, catalog);
  const native: NativeUsageAnalytics = {
    aggregateUsage() {
      return {
        records: new Uint32Array([1]),
        tokens: new Float64Array([1, 1, 0, 0]),
        usd: new Float64Array([0.000003]),
        unknownOrder: new Uint8Array([255, 255, 255, 255]),
      };
    },
  };

  it("selects explicit modes without changing the TypeScript authority", () => {
    expect(resolveUsageAnalyticsMode("native")).toBe("native");
    expect(resolveUsageAnalyticsMode("shadow")).toBe("shadow");
    expect(resolveUsageAnalyticsMode("typescript")).toBe("typescript");
    expect(resolveUsageAnalyticsMode("unexpected")).toBe("native");
    expect(buildUsageReportForMode(text, catalog, "typescript", native)).toEqual(expected);
    expect(buildUsageReportForMode(text, catalog, "shadow", native)).toEqual(expected);
  });

  it("accepts a valid native aggregate at the report seam", () => {
    expect(buildUsageReportNative(text, catalog, native)).toEqual(expected);
  });

  it("replays TypeScript on native failure or malformed output", () => {
    const throwing = { aggregateUsage() { throw new Error("native unavailable"); } };
    const malformed = { aggregateUsage() { return { records: new Uint32Array(), tokens: new Float64Array(), usd: new Float64Array(), unknownOrder: new Uint8Array() }; } };
    expect(buildUsageReportNative(text, catalog, throwing)).toEqual(expected);
    expect(buildUsageReportNative(text, catalog, malformed)).toEqual(expected);
  });

  it("computes a package-relative native path", () => {
    expect(packagedUsageAnalyticsNativePath()).toContain("usage-analytics-rs.node");
  });
});
