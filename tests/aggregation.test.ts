import { describe, expect, it } from "vitest";
import { aggregateUsage, createUsageAggregation, createUsageWindowFilter } from "../src/main/usage/aggregation";
import { buildModelsDevSnapshot } from "../src/main/usage/modelsDev";
import { buildRateTable, priceUsage, type PricingResult } from "../src/main/usage/pricing";
import { buildRateDocument } from "./helpers/rateDocument";
import { EMPTY_TOTALS, type UsageRecord, type UsageSummaryInput } from "../src/shared/types";

const daily: UsageSummaryInput = { sinceDay: "2026-11-01", untilDay: "2026-11-01", timeZone: "America/New_York" };
const rateTable = (models: Parameters<typeof buildRateDocument>[0]) => buildRateTable(
  buildModelsDevSnapshot(buildRateDocument(models), { source: "test", fetchedAt: new Date().toISOString() })!,
);
const pricing: PricingResult = {
  rates: rateTable({
    "target": { input: 2, output: 10, cacheRead: 1 },
    "original-rate": { input: 1e6, output: 1e6 },
  }),
  status: { status: "cached", source: "test", fetchedAt: null, knownModels: 2 },
};
const record = (model: string, overrides: Partial<UsageRecord> = {}): UsageRecord => ({
  provider: "antigravity", model, timestampMs: Date.parse("2026-11-01T05:30:00Z"),
  sessionId: "a", speed: "standard", dedupeKey: null, reportedCostUsd: null,
  totals: { ...EMPTY_TOTALS, uncachedInputTokens: 10, cachedInputTokens: 10, outputTokens: 5, reasoningTokens: 3 },
  ...overrides,
});

describe("aggregateUsage", () => {
  it("isolates same-name OpenCode models strictly by provider prefix", () => {
    const openCode = { provider: "opencode" as const, reportedCostUsd: 1 };
    const records = [
      record("CPA/qwen3.8-flash", openCode),
      record("alibaba-cn/qwen3.8-flash", openCode),
    ];
    const rates = { ...pricing, rates: rateTable({
      "qwen3.8-flash": { input: 1e6, output: 1e6 },
      "alibaba-cn/qwen3.8-flash": { input: 1, output: 1 },
    }) };
    expect(aggregateUsage(records, daily, rates, {})).toMatchObject([
      { model: "alibaba-cn/qwen3.8-flash", costUsd: 1, costSource: "providerReported" },
      { model: "cpa/qwen3.8-flash", costUsd: 0, costSource: "unpriced" },
    ]);
    expect(aggregateUsage(records, daily, rates, {
      "cpa/qwen3.8-flash": { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 4 },
    })).toMatchObject([
      { model: "alibaba-cn/qwen3.8-flash", costUsd: 1, costSource: "providerReported" },
      { model: "cpa/qwen3.8-flash", costSource: "modelPriced", records: 1 },
    ]);
  });

  it("normalizes effort variants, keeps rateModel hints, and counts distinct sessions", () => {
    const rows = aggregateUsage([
      record("gemini-3.6-flash-high", { rateModel: "target" }),
      record("gemini-3.6-flash-medium", { rateModel: "target" }),
      record("gemini-3.6-flash-low", { sessionId: "b", rateModel: "target" }),
      record("gemini-3.6-flash-low", { timestampMs: Date.parse("2026-11-01T03:59:59Z"), rateModel: "target" }),
    ], daily, pricing, {});
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      day: "2026-11-01", model: "gemini-3.6-flash", sessions: 2, records: 3, costSource: "modelPriced",
      totals: { uncachedInputTokens: 30, cachedInputTokens: 30, outputTokens: 15, reasoningTokens: 9 },
    });
    expect(rows[0].costUsd).toBeCloseTo(0.00024, 12);
    expect(rows[0].cacheSavingsUsd).toBeCloseTo(0.00003, 12);
  });

  it("keeps repeated DST hours distinct and excludes the exact upper bound", () => {
    const query: UsageSummaryInput = {
      ...daily, resolution: "hour", sinceTime: "2026-11-01T05:00:00Z", untilTime: "2026-11-01T07:00:00Z",
    };
    const records = ["05:20", "06:20", "07:00"].map((hhmm) =>
      record("target", { timestampMs: Date.parse(`2026-11-01T${hhmm}:00Z`) }));
    const includes = createUsageWindowFilter(query);
    expect(records.map(({ timestampMs }) => includes(timestampMs))).toEqual([true, true, false]);
    expect(aggregateUsage(records, query, pricing, {}).map((row) => row.hourStart)).toEqual([
      "2026-11-01T05:00:00.000Z", "2026-11-01T06:00:00.000Z",
    ]);
  });

  it("merges partial copies by provider", () => {
    const rows = aggregateUsage([
      record("unknown", { dedupeKey: "id" }),
      record("unknown", { dedupeKey: "id", sessionId: "copy", totals: { ...EMPTY_TOTALS, outputTokens: 12 } }),
      record("unknown", { provider: "claude", dedupeKey: "id" }),
    ], daily, pricing, {});
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      model: "unknown", records: 1, sessions: 1, unpricedTokens: 32, unpricedRecords: 1, costSource: "unpriced",
    });
    expect(rows[1]).toMatchObject({ provider: "claude", unpricedTokens: 25 });
  });

  it("exposes the effective rate, including peak multipliers, for the model dialog", () => {
    const prices = new Map();
    const rows = aggregateUsage([
      record("target", { timestampMs: Date.parse("2026-11-01T05:30:00Z") }),
    ], daily, pricing, {
      target: {
        inputCostPerMillionTokens: 2,
        outputCostPerMillionTokens: 10,
        cacheReadCostPerMillionTokens: 1,
        multipliers: [{ when: { utc_hours: { gte: "05:00", lt: "06:00" } }, factor: 2 }],
      },
    }, undefined, prices);
    expect(prices.get("antigravity:target")).toMatchObject({
      inputCostPerMillionTokens: 2,
      outputCostPerMillionTokens: 10,
      cacheReadCostPerMillionTokens: 1,
      custom: true,
      multipliers: [{ factor: 2 }],
    });
    expect(rows[0]?.costUsd).toBeCloseTo(160e-6, 12);
  });

  it("shares one prefiltered window pass with standalone aggregation", () => {
    const records = [
      record("target", { timestampMs: Date.parse("2026-11-01T05:30:00Z") }),
      record("target", { timestampMs: Date.parse("2026-11-01T04:00:00Z"), sessionId: "b" }),
      record("unknown", { timestampMs: Date.parse("2026-10-31T23:30:00Z") }),
      record("unknown", { provider: "claude", timestampMs: Date.parse("2026-11-01T06:00:00Z") }),
    ];
    const window = createUsageAggregation(daily);
    const prefiltered = records.filter((row) => window.includes(row.timestampMs));
    expect(prefiltered).toHaveLength(3);
    expect(window.aggregate(prefiltered, pricing, {})).toEqual(aggregateUsage(records, daily, pricing, {}));
  });

  it("keeps the baseline dedupe-then-filter and filter-then-dedupe semantics", () => {
    const outside = record("target", {
      dedupeKey: "dup", timestampMs: Date.parse("2026-10-31T05:30:00Z"),
      totals: { ...EMPTY_TOTALS, uncachedInputTokens: 100 },
    });
    const inside = record("target", {
      dedupeKey: "dup", timestampMs: Date.parse("2026-11-01T05:30:00Z"),
      totals: { ...EMPTY_TOTALS, uncachedInputTokens: 10 },
    });
    // Standalone aggregation dedupes before the range check, so the first copy's
    // timestamp decides inclusion (unchanged pre-existing behavior).
    expect(aggregateUsage([outside, inside], daily, pricing, {})).toEqual([]);
    expect(aggregateUsage([inside, outside], daily, pricing, {})).toMatchObject([
      { model: "target", records: 1, totals: { uncachedInputTokens: 100 } },
    ]);
    // The service filters first, matching the old getSummary path; scan already
    // merged dedupe copies before this point.
    const window = createUsageAggregation(daily);
    const servicePath = window.aggregate(
      [outside, inside].filter((row) => window.includes(row.timestampMs)), pricing, {}
    );
    expect(servicePath).toMatchObject([
      { model: "target", records: 1, totals: { uncachedInputTokens: 10 } },
    ]);
  });

  it("caches rate resolution per provider without colliding across providers", () => {
    const rates = { ...pricing, rates: rateTable({ shared: { input: 1, output: 1 } }) };
    const userRates = rateTable({ shared: { input: 2, output: 2 } });
    const totals = { ...EMPTY_TOTALS, uncachedInputTokens: 10 };
    const rows = aggregateUsage([
      record("shared", { provider: "claude", totals }),
      record("shared", { provider: "opencode", totals }),
    ], daily, rates, {}, { userRates });
    expect(rows.map((row) => [row.provider, row.costSource])).toEqual([
      ["claude", "modelPriced"], ["opencode", "modelPriced"],
    ]);
    expect(rows[0]?.costUsd).toBeCloseTo(1e-5, 12);
    expect(rows[1]?.costUsd).toBeCloseTo(2e-5, 12);
  });

  it("keeps NUL-containing model and rateModel keys distinct in the rate memo", () => {
    const rate = (input: number) => ({ standard: { input, output: input }, tiers: [], multipliers: [] });
    const table = new Map([
      ["a\u0000b", rate(1e-6)],
      ["b", rate(2e-6)],
    ]);
    const cache = new Map();
    const priced = (model: string, rateModel: string) => priceUsage(table, {
      model, rateModel, reportedCostUsd: null, speed: "standard",
      totals: { ...EMPTY_TOTALS, uncachedInputTokens: 10 },
    }, undefined, cache);
    // One flat `${provider}\0${model}\0${rateModel}` key would collide these.
    expect(priced("m", "a\u0000b").costUsd).toBeCloseTo(1e-5, 12);
    expect(priced("m\u0000a", "b").costUsd).toBeCloseTo(2e-5, 12);
  });

  it("is deterministic regardless of record order", () => {
    const records = [
      record("gemini-3.6-flash-high", { rateModel: "target", sessionId: "a" }),
      record("gemini-3.6-flash-low", { rateModel: "target", sessionId: "b" }),
      record("unknown", { provider: "claude", sessionId: "c" }),
      record("unknown", { provider: "opencode", sessionId: "d" }),
      record("target", { speed: "fast", dedupeKey: "e" }),
    ];
    expect(aggregateUsage([...records].reverse(), daily, pricing, {})).toEqual(
      aggregateUsage(records, daily, pricing, {})
    );
  });
});
