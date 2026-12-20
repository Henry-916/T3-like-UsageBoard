import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildModelsDevSnapshot, loadModelsDevSnapshot, parseModelsDevSnapshot, resetModelsDevState, waitForModelsDevRefresh } from "../src/main/usage/modelsDev";
import { aggregateUsage } from "../src/main/usage/aggregation";
import { buildRateTable, createOverrideRateTable, describeRecordRate, loadPricing, lookupRate, priceUsage } from "../src/main/usage/pricing";
import { describeMultiplierRules } from "../src/shared/pricingMultipliers";
import { EMPTY_TOTALS } from "../src/shared/types";

const cost = (input: number, output: number, extra?: Record<string, unknown>) => ({
  text: {
    input: { price: input, ...(extra ?? {}) },
    output: { price: output },
  },
});

const document = {
  anthropic: {
    models: {
      "claude-test": {
        id: "claude-test-20260101",
        canonical_id: "anthropic/claude-test",
        cost: {
          text: {
            input: {
              price: 2,
              cache: { read: 0.5, write: { "5m": 3, "1h": 4 } },
              overrides: [{
                when: { context: { gt: 1000 } },
                price: 4,
                cache: { read: 1, write: { "5m": 6, "1h": 8 } },
              }],
            },
            output: { price: 10, overrides: [{ when: { context: { gt: 1000 } }, price: 20 }] },
          },
          multipliers: [{ when: { service_tier: { equals: "fast" } }, factor: 2 }],
        },
      },
      "claude-opus-5-5": { canonical_id: "anthropic/claude-opus-5-5", cost: cost(1, 2) },
    },
  },
  openai: { models: { "gpt-5": { canonical_id: "openai/gpt-5", cost: cost(1, 2) } } },
  reseller: { models: { "claude-test": { canonical_id: "anthropic/claude-test", cost: cost(9, 9) } } },
  opencode: {
    models: {
      "model-free": {
        canonical_id: "opencode/model-free",
        cost: { text: { input: { price: 0 }, output: { price: 0 } } },
      },
    },
  },
  "alibaba-cn": {
    models: {
      qwen: { canonical_id: "alibaba/qwen", cost: cost(1, 1) },
      "deepseek-v4.1-flash-1017": { canonical_id: "deepseek/deepseek-v4.1-flash-1017", cost: cost(0.28, 1.13) },
    },
  },
};

const snapshot = buildModelsDevSnapshot(document, { source: "test", fetchedAt: new Date().toISOString() })!;
const table = buildRateTable(snapshot);
const record = (model: string, extra: Record<string, unknown> = {}) => ({
  model,
  speed: "standard" as const,
  reportedCostUsd: null,
  cacheCreation1hTokens: 4,
  timestampMs: Date.parse("2026-11-24T00:00:00Z"),
  totals: { ...EMPTY_TOTALS, uncachedInputTokens: 10, cachedInputTokens: 20, cacheCreationTokens: 10, outputTokens: 5, reasoningTokens: 5 },
  ...extra,
});

describe("priceUsage", () => {
  it("prefers first-party aliases and separates cache TTLs without double-billing reasoning", () => {
    const priced = priceUsage(table, record(" CLAUDE-TEST[1m]"));
    expect(priced.costSource).toBe("modelPriced");
    expect(priced.categoryCostUsd?.cacheWrite).toBeCloseTo(34e-6, 12);
    expect(priced.costUsd).toBeCloseTo(114e-6, 12);
    expect(priced.cacheSavingsUsd).toBeCloseTo(30e-6, 12);
  });

  it("handles context tiers and fast service-tier multipliers", () => {
    const priced = priceUsage(table, record("claude-test", {
      speed: "fast",
      totals: { ...record("claude-test").totals, uncachedInputTokens: 1000 },
    }));
    expect(priced.categoryCostUsd?.input).toBeCloseTo(0.008, 12);
    expect(priced.speedPremiumUsd).toBeCloseTo(priced.costUsd / 2, 12);
  });

  it("uses override list prices instead of old reported totals and preserves the free fallback", () => {
    const overrides = createOverrideRateTable({
      "claude-test": { inputCostPerMillionTokens: 4, outputCostPerMillionTokens: 1, cacheReadCostPerMillionTokens: 0 },
    });
    expect(priceUsage(table, record("claude-test"), overrides).costUsd).toBeCloseTo(85e-6, 12);
    for (const reportedCostUsd of [0, 0.5]) {
      const repriced = priceUsage(table, record("claude-test", { reportedCostUsd }), overrides);
      expect(repriced.costSource).toBe("modelPriced");
      expect(repriced.costUsd).toBeCloseTo(85e-6, 12);
      expect(repriced.categoryCostUsd?.cacheRead).toBe(0);
    }
    expect(priceUsage(table, record("unknown", { reportedCostUsd: 0 }), overrides))
      .toMatchObject({ costUsd: 0, costSource: "providerReported",
        categoryCostUsd: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
    expect(priceUsage(table, record("unknown", { reportedCostUsd: 0.75 }), overrides)).toEqual({
      costUsd: 0, costSource: "unpriced", categoryCostUsd: null, speedPremiumUsd: 0, cacheSavingsUsd: 0,
    });
    // A zero-priced rate cannot split a positive lump-sum report; do not trust it.
    expect(priceUsage(table, record("opencode/model-free", { reportedCostUsd: 2 }), overrides)).toMatchObject({
      costUsd: 0, costSource: "modelPriced",
      categoryCostUsd: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
  });

  it("only forwards whitelisted gateway synonyms and never strips a private prefix", () => {
    for (const model of ["openai-codex/gpt-5", "openai-chatgpt/gpt-5"]) {
      expect(priceUsage(table, record(model)).costSource).toBe("modelPriced");
    }
    expect(priceUsage(table, record("claude-code/claude-opus-5-5")).costSource).toBe("modelPriced");
    expect(priceUsage(table, record("dashscope/qwen")).costSource).toBe("modelPriced");
    for (const model of ["custom/gpt-5", "cpa/gpt-5", "opencsg/gpt-5"]) {
      expect(priceUsage(table, record(model, { reportedCostUsd: 0.5 }))).toEqual({
        costUsd: 0, costSource: "unpriced", categoryCostUsd: null, speedPremiumUsd: 0, cacheSavingsUsd: 0,
      });
    }
    expect(lookupRate(table, "gpt-5")).toBeDefined();
    expect(lookupRate(table, "reseller/claude-test")).toBeDefined();
  });

  it("falls back from snapshot-date suffixes to the same channel's base model", () => {
    const priced = priceUsage(table, record("anthropic/claude-opus-5-5-20261001"));
    expect(priced.costSource).toBe("modelPriced");
    expect(priced.costUsd).toBeCloseTo(50e-6, 12);
    expect(priceUsage(table, record("anthropic/claude-opus-5-5-2026-10-01")).costSource).toBe("modelPriced");
    expect(priceUsage(table, record("custom/claude-opus-5-5-20261001")).costSource).toBe("unpriced");
  });

  it("folds an already-effective date-only change into the displayed unit price", () => {
    const dated = buildRateTable(buildModelsDevSnapshot({
      openai: {
        models: {
          "gpt-dated": {
            cost: {
              text: { input: { price: 1 }, output: { price: 2 } },
              multipliers: [{ when: { date: { gte: "2020-01-01" } }, factor: 1.5 }],
            },
          },
        },
      },
    }, { source: "test", fetchedAt: new Date().toISOString() })!);
    const described = describeRecordRate(dated, record("gpt-dated"));
    expect(described?.inputCostPerMillionTokens).toBeCloseTo(1.5, 10);
    expect(described?.outputCostPerMillionTokens).toBeCloseTo(3, 10);
    // The peak describer ignores date-only rules because they are already baked in.
    expect(describeMultiplierRules(described?.multipliers, "UTC")).toBeNull();
  });

  it("bills an undeclared cache price at the input fallback without showing it as a rate", () => {
    const bare = buildRateTable(buildModelsDevSnapshot({
      deepseek: {
        models: {
          "ds-flash": {
            cost: { text: { input: { price: 0.15, cache: { read: 0.003 } }, output: { price: 0.6 } } },
          },
        },
      },
    }, { source: "test", fetchedAt: new Date().toISOString() })!);
    const priced = priceUsage(bare, record("deepseek/ds-flash"));
    expect(priced.costSource).toBe("modelPriced");
    expect(priced.categoryCostUsd).toMatchObject({
      input: 1.5e-6, output: 3e-6, cacheRead: 0.06e-6, cacheWrite: 1.5e-6,
    });
    expect(priced.costUsd).toBeCloseTo(6.06e-6, 12);
    expect(priced.cacheSavingsUsd).toBeCloseTo(2.94e-6, 12);

    const described = describeRecordRate(bare, record("deepseek/ds-flash"))!;
    expect(described).toMatchObject({
      inputCostPerMillionTokens: 0.15, outputCostPerMillionTokens: 0.6,
      cacheReadCostPerMillionTokens: 0.003,
    });
    expect(described).not.toHaveProperty("cacheWriteCostPerMillionTokens");

    // The old explicit-input cache write bills identically, so costs and savings are unchanged.
    const explicit = buildRateTable(buildModelsDevSnapshot({
      deepseek: {
        models: {
          "ds-flash": {
            cost: { text: {
              input: { price: 0.15, cache: { read: 0.003, write: 0.15 } }, output: { price: 0.6 },
            } },
          },
        },
      },
    }, { source: "test", fetchedAt: new Date().toISOString() })!);
    const before = priceUsage(explicit, record("deepseek/ds-flash"));
    expect(before.costUsd).toBeCloseTo(priced.costUsd, 12);
    expect(before.cacheSavingsUsd).toBeCloseTo(priced.cacheSavingsUsd, 12);
    expect(before.categoryCostUsd).toEqual(priced.categoryCostUsd);
  });

  it("shows only explicitly declared override cache prices while billing the fallback", () => {
    const undeclared = createOverrideRateTable({
      "claude-test": { inputCostPerMillionTokens: 4, outputCostPerMillionTokens: 1 },
    });
    const described = describeRecordRate(table, record("claude-test"), undeclared)!;
    expect(described).toMatchObject({
      inputCostPerMillionTokens: 4, outputCostPerMillionTokens: 1, custom: true,
    });
    expect(described).not.toHaveProperty("cacheReadCostPerMillionTokens");
    expect(described).not.toHaveProperty("cacheWriteCostPerMillionTokens");
    // Cached reads and writes still bill at the input price: 40 + 5 + 80 + 40 µUSD.
    const priced = priceUsage(table, record("claude-test"), undeclared);
    expect(priced.costUsd).toBeCloseTo(165e-6, 12);
    expect(priced.cacheSavingsUsd).toBe(0);

    const declared = createOverrideRateTable({
      "claude-test": {
        inputCostPerMillionTokens: 4, outputCostPerMillionTokens: 1,
        cacheReadCostPerMillionTokens: 0, cacheWriteCostPerMillionTokens: 2,
      },
    });
    expect(describeRecordRate(table, record("claude-test"), declared)).toMatchObject({
      cacheReadCostPerMillionTokens: 0, cacheWriteCostPerMillionTokens: 2,
    });
    expect(declared.get("claude-test")?.standard).toMatchObject({
      input: 4e-6, output: 1e-6, cacheRead: 0, cacheWrite: 2e-6, cacheWrite1h: 2e-6,
    });
    expect(priceUsage(table, record("claude-test"), declared).costUsd).toBeCloseTo(65e-6, 12);
  });
});

describe("custom override tiers", () => {
  const overrides = createOverrideRateTable({
    "claude-test": {
      inputCostPerMillionTokens: 4, outputCostPerMillionTokens: 1,
      cacheReadCostPerMillionTokens: 0.5, cacheWriteCostPerMillionTokens: 2,
      tiers: [
        { threshold: 200_000, inputCostPerMillionTokens: 16, outputCostPerMillionTokens: 4, cacheReadCostPerMillionTokens: 1 },
        { threshold: 1000, inputCostPerMillionTokens: 8, outputCostPerMillionTokens: 2 },
        // A repeated threshold keeps the band that was declared first.
        { threshold: 1000, inputCostPerMillionTokens: 99, outputCostPerMillionTokens: 99 },
        { threshold: 0, inputCostPerMillionTokens: 99, outputCostPerMillionTokens: 99 },
        { threshold: 1.5, inputCostPerMillionTokens: 99, outputCostPerMillionTokens: 99 },
      ],
    },
  });

  it("bills a custom ladder by the highest crossed threshold and inherits the base cache prices", () => {
    const rate = overrides.get("claude-test")!;
    // Stored highest-first so `ratesAt()` keeps the band the prompt actually crossed.
    expect(rate.tiers.map(({ threshold }) => threshold)).toEqual([200_000, 1000]);
    expect(rate.tiers[0]!.rates.standard).toMatchObject({
      input: 16e-6, output: 4e-6, cacheRead: 1e-6, cacheWrite: 2e-6, cacheWrite1h: 2e-6,
    });
    // The first band declares no cache prices, so it inherits both base prices.
    expect(rate.tiers[1]!.rates.standard).toMatchObject({
      input: 8e-6, output: 2e-6, cacheRead: 0.5e-6, cacheWrite: 2e-6, cacheWrite1h: 2e-6,
    });

    // 200_001 prompt tokens cross both bands and bill entirely at the 200k prices.
    const high = priceUsage(table, record("claude-test", {
      totals: { ...EMPTY_TOTALS, uncachedInputTokens: 200_001, outputTokens: 5 },
    }), overrides);
    expect(high.categoryCostUsd?.input).toBeCloseTo(200_001 * 16e-6, 12);
    expect(high.categoryCostUsd?.output).toBeCloseTo(5 * 4e-6, 12);

    // Between 1k and 200k only the first band applies, with its inherited cache read.
    const mid = priceUsage(table, record("claude-test", {
      totals: { ...EMPTY_TOTALS, uncachedInputTokens: 1_500, cachedInputTokens: 500 },
    }), overrides);
    expect(mid.categoryCostUsd?.input).toBeCloseTo(1_500 * 8e-6, 12);
    expect(mid.categoryCostUsd?.cacheRead).toBeCloseTo(500 * 0.5e-6, 12);

    // Below every threshold the base prices still bill.
    expect(priceUsage(table, record("claude-test"), overrides).categoryCostUsd?.input).toBeCloseTo(10 * 4e-6, 12);

    // With neither a tier nor a base cache price, the band bills at its own input price.
    const bare = createOverrideRateTable({
      "claude-test": {
        inputCostPerMillionTokens: 4, outputCostPerMillionTokens: 1,
        tiers: [{ threshold: 1000, inputCostPerMillionTokens: 8, outputCostPerMillionTokens: 2 }],
      },
    });
    expect(bare.get("claude-test")?.tiers[0]?.rates.standard).not.toHaveProperty("cacheRead");
    expect(bare.get("claude-test")?.tiers[0]?.rates.standard).not.toHaveProperty("cacheWrite");
    expect(priceUsage(table, record("claude-test", {
      totals: { ...EMPTY_TOTALS, uncachedInputTokens: 1_000, cachedInputTokens: 500 },
    }), bare).categoryCostUsd?.cacheRead).toBeCloseTo(500 * 8e-6, 12);
  });

  it("describes the custom ladder for the model dialog", () => {
    const described = describeRecordRate(table, record("claude-test"), overrides)!;
    expect(described).toMatchObject({
      custom: true, inputCostPerMillionTokens: 4, outputCostPerMillionTokens: 1,
      cacheReadCostPerMillionTokens: 0.5, cacheWriteCostPerMillionTokens: 2,
    });
    expect(described.tiers).toEqual([
      { threshold: 200_000, inputCostPerMillionTokens: 16, outputCostPerMillionTokens: 4,
        cacheReadCostPerMillionTokens: 1, cacheWriteCostPerMillionTokens: 2 },
      { threshold: 1000, inputCostPerMillionTokens: 8, outputCostPerMillionTokens: 2,
        cacheReadCostPerMillionTokens: 0.5, cacheWriteCostPerMillionTokens: 2 },
    ]);
  });
});

describe("snapshot cache fields", () => {
  it("stores only cache prices the catalog declared and drops older versions", () => {
    const built = buildModelsDevSnapshot({
      deepseek: {
        models: {
          flash: { cost: { text: { input: { price: 0.15, cache: { read: 0.003 } }, output: { price: 0.6 } } } },
        },
      },
      anthropic: {
        models: {
          "claude-test": {
            cost: { text: {
              input: { price: 3, cache: { read: 0.3, write: { "5m": 3.75, "1h": 6 } } },
              output: { price: 15 },
            } },
          },
        },
      },
    }, { source: "test", fetchedAt: new Date().toISOString() })!;
    expect(built.version).toBe(8);
    expect(built.rates.rows[0]).toEqual({ i: 0.15, o: 0.6, r: 0.003 });
    expect(built.rates.rows[0]).not.toHaveProperty("w");
    expect(built.rates.rows[1]).toMatchObject({ w: 3.75, w1: 6 });
    expect(parseModelsDevSnapshot({ ...built, version: 6 })).toBeNull();
    const table = buildRateTable(built);
    expect(lookupRate(table, "deepseek/flash")?.standard).not.toHaveProperty("cacheWrite");
    expect(lookupRate(table, "anthropic/claude-test")?.standard.cacheWrite).toBeCloseTo(3.75e-6, 12);
  });
});

describe("ladder parsing", () => {
  const built = (document: Record<string, unknown>) =>
    buildRateTable(buildModelsDevSnapshot(document, { source: "test", fetchedAt: new Date().toISOString() })!);

  it("reads flat cache fields, prefers a real context ladder over context_over_200k, and skips dirty cache values", () => {
    const table = built({
      deepseek: {
        models: {
          "ds-tiered": {
            cost: {
              input: 10, output: 20,
              // A dirty value must not block the flat fallback field.
              cache: { read: "n/a" }, cache_read: 1, cache_write: 2,
              context_over_200k: { input: 15, output: 30 },
              tiers: [{ tier: { type: "context", size: 300000 }, input: 30, output: 60 }],
            },
          },
        },
      },
    });
    const rate = lookupRate(table, "deepseek/ds-tiered")!;
    expect(rate.standard).toMatchObject({ input: 10e-6, output: 20e-6, cacheRead: 1e-6, cacheWrite: 2e-6, cacheWrite1h: 2e-6 });
    // The legacy 200k shortcut would shadow the declared 300k band.
    expect(rate.tiers.map(({ threshold }) => threshold)).toEqual([300_000]);
    // The tier declares no cache price of its own and inherits the standard one.
    expect(rate.tiers[0]?.rates.standard).toMatchObject({ input: 30e-6, cacheRead: 1e-6, cacheWrite: 2e-6 });
  });

  it("walks a v2 ladder band by band and ignores region-scoped overrides", () => {
    const table = built({
      anthropic: {
        models: {
          ladder: {
            cost: {
              text: {
                input: { price: 3, overrides: [{ when: { context: { gt: 100000 } }, price: 6 }] },
                output: {
                  price: 15,
                  overrides: [
                    { when: { context: { gt: 200000 }, region: { in: ["us"] } }, price: 99 },
                    { when: { context: { gt: 200000 } }, price: 30 },
                  ],
                },
              },
            },
          },
        },
      },
    });
    const totals = { ...EMPTY_TOTALS, uncachedInputTokens: 150_000 };
    const mid = priceUsage(table, record("anthropic/ladder", { totals }));
    expect(mid.categoryCostUsd?.input).toBeCloseTo(150_000 * 6e-6, 12);
    const high = priceUsage(table, record("anthropic/ladder", {
      totals: { ...EMPTY_TOTALS, uncachedInputTokens: 200_001, outputTokens: 1 },
    }));
    // The 200k band only restates the output price and inherits the 100k input price.
    expect(high.categoryCostUsd?.input).toBeCloseTo(200_001 * 6e-6, 12);
    expect(high.categoryCostUsd?.output).toBeCloseTo(30e-6, 12);
    const described = describeRecordRate(table, record("anthropic/ladder"))!;
    expect(described.tiers?.map(({ threshold, inputCostPerMillionTokens, outputCostPerMillionTokens }) =>
      [threshold, inputCostPerMillionTokens, outputCostPerMillionTokens]))
      .toEqual([[200_000, 6, 30], [100_000, 6, 15]]);
  });

  it("strips a [1m] marker before qualified and snapshot-date lookups", () => {
    for (const model of ["anthropic/claude-opus-5-5[1m]", "anthropic/claude-opus-5-5-20261001[1m]"]) {
      const priced = priceUsage(table, record(model));
      expect(priced.costSource).toBe("modelPriced");
      expect(priced.costUsd).toBeCloseTo(50e-6, 12);
    }
    expect(priceUsage(table, record(" CLAUDE-TEST[1m]")).costUsd).toBeCloseTo(114e-6, 12);
  });

  it("bills the un-normalised model name before the de-suffixed one", () => {
    const relay = built({
      kilo: {
        models: { "deepseek/deepseek-v3.2-thinking": { cost: cost(1, 2) } },
      },
      // A first-party vendor publishes bare shorthands.
      deepseek: {
        models: { "solo-agent": { cost: cost(3, 6) } },
      },
    });
    // `-thinking` is an effort suffix; only the raw name is priced here.
    expect(priceUsage(relay, record("kilo/deepseek/deepseek-v3.2", {
      rateModel: "kilo/deepseek/deepseek-v3.2-thinking",
    })).costSource).toBe("modelPriced");
    // `-agent` names an independent model rather than an effort level.
    expect(priceUsage(relay, record("solo", { rateModel: "solo-agent" })).costSource).toBe("modelPriced");

    // The aggregation wires the raw name in without touching the display id.
    const buckets = aggregateUsage([{
      ...record("kilo/deepseek/deepseek-v3.2-thinking"),
      provider: "opencode", sessionId: "synthetic", dedupeKey: null,
    }], {
      sinceDay: "2026-11-01", untilDay: "2026-11-30", timeZone: "UTC",
    }, {
      rates: relay,
      status: { status: "cached", source: "test", fetchedAt: null, knownModels: relay.size },
    }, {});
    expect(buckets).toHaveLength(1);
    expect(buckets[0]).toMatchObject({ model: "kilo/deepseek/deepseek-v3.2", costSource: "modelPriced" });
    expect(buckets[0]?.costUsd).toBeCloseTo(priceUsage(relay, record("kilo/deepseek/deepseek-v3.2", {
      rateModel: "kilo/deepseek/deepseek-v3.2-thinking",
    })).costUsd, 12);
  });

  it("scales cache savings with a provider-reported total", () => {
    const list = priceUsage(table, record("claude-test"));
    const reported = priceUsage(table, record("claude-test", { reportedCostUsd: 1 }));
    expect(reported.costUsd).toBe(1);
    expect(reported.cacheSavingsUsd).toBeCloseTo(list.cacheSavingsUsd / list.costUsd, 12);
  });

  it("keeps a first-party bare id when a same-price alias and a variant share the canonical id", () => {
    const built = buildModelsDevSnapshot({
      openai: {
        models: {
          "gpt-alias-a": { canonical_id: "openai/gpt-shared", cost: cost(5, 10) },
          "gpt-alias-b": { canonical_id: "openai/gpt-shared", cost: cost(5, 10) },
          "gpt-variant": { canonical_id: "openai/gpt-shared", cost: cost(9, 18) },
        },
      },
    }, { source: "test", fetchedAt: new Date().toISOString() })!;
    const bare = buildRateTable(built);
    // Identical prices share one row, so they never void each other's alias.
    expect(built.rates.keys["openai/gpt-alias-a"]).toBe(built.rates.keys["openai/gpt-alias-b"]);
    expect(lookupRate(bare, "gpt-alias-a")).toBeDefined();
    expect(lookupRate(bare, "gpt-variant")?.standard.input).toBeCloseTo(9e-6, 12);
    // The ambiguous canonical slug publishes no shorthand at all.
    expect(lookupRate(bare, "gpt-shared")).toBeUndefined();
  });
});

const dirs: string[] = [];async function directory(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "usage-rates-"));
  dirs.push(dir);
  return dir;
}
beforeEach(() => resetModelsDevState());
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(dirs.map((dir) => waitForModelsDevRefresh(dir).catch(() => undefined)));
  resetModelsDevState();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)));
});

const cacheSnapshot = (fetchedAt: string) => ({ ...snapshot, fetchedAt });

describe("bundled snapshot", () => {
  it("ships version 8 with declared-only cache prices and first-party peak schedules", async () => {
    const parsed = parseModelsDevSnapshot(JSON.parse(
      await readFile(resolve("resources/models-dev-snapshot.json"), "utf8"),
    ));
    expect(parsed?.version).toBe(8);
    const bundled = buildRateTable(parsed!);
    const deepseek = lookupRate(bundled, "deepseek/deepseek-v4-flash");
    expect(deepseek?.standard.input).toBeGreaterThan(0);
    expect(deepseek?.standard.cacheRead).toBeGreaterThan(0);
    // Neither deepseek nor a plain openai chat model declares a cache-write
    // price; the snapshot must not fake one.
    expect(deepseek?.standard).not.toHaveProperty("cacheWrite");
    expect(lookupRate(bundled, "openai/gpt-4.1")?.standard).not.toHaveProperty("cacheWrite");
    for (const [key, index] of Object.entries(parsed!.rates.keys)) {
      if (key.startsWith("deepseek/")) expect(parsed!.rates.rows[index]).not.toHaveProperty("w");
    }
    expect(lookupRate(bundled, "anthropic/claude-sonnet-5")?.standard.cacheWrite).toBeGreaterThan(0);
    expect(lookupRate(bundled, "alibaba-cn/qwen3.8-flash")?.standard.cacheWrite).toBeGreaterThan(0);
    expect(deepseek?.multipliers.length).toBeGreaterThan(0);
    expect(lookupRate(bundled, "alibaba-cn/deepseek-v4.1-flash-1017")).toBeDefined();
    // A first-party bare shorthand still resolves next to the qualified id.
    expect(lookupRate(bundled, "gpt-6.2-sol")).toBeDefined();
  });
});

describe("loadPricing", () => {
  it("uses a fresh local snapshot without fetching", async () => {
    const dir = await directory();
    const fetchedAt = new Date().toISOString();
    await writeFile(join(dir, "models-dev-cache.json"), JSON.stringify(cacheSnapshot(fetchedAt)));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const pricing = await loadPricing(dir, join(dir, "missing.json"));
    expect(pricing.status).toMatchObject({ status: "cached", fetchedAt });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("ignores a version 7 cache and answers from the version 8 bundle", async () => {
    const dir = await directory();
    await writeFile(join(dir, "models-dev-cache.json"), JSON.stringify({
      ...snapshot, version: 7, fetchedAt: new Date().toISOString(),
    }));
    const bundled = join(dir, "models-dev-snapshot.json");
    await writeFile(bundled, JSON.stringify(cacheSnapshot(new Date().toISOString())));
    const fetchMock = vi.fn(async () => { throw new Error("offline"); });
    vi.stubGlobal("fetch", fetchMock);
    const pricing = await loadPricing(dir, bundled);
    expect(pricing.status.status).toBe("cached");
    expect(pricing.rates.size).toBeGreaterThan(0);
    expect(lookupRate(pricing.rates, "gpt-5")).toBeDefined();
    await waitForModelsDevRefresh(dir);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("returns the bundled snapshot instantly and refreshes in the background", async () => {
    const dir = await directory();
    const bundled = join(dir, "models-dev-snapshot.json");
    await writeFile(bundled, JSON.stringify(cacheSnapshot(new Date(Date.now() - 25 * 3_600_000).toISOString())));
    const fetchMock = vi.fn(async () => Response.json(document, { headers: { etag: '"v1"' } }));
    vi.stubGlobal("fetch", fetchMock);
    const pricing = await loadPricing(dir, bundled);
    expect(pricing.status.status).toBe("cached");
    expect(lookupRate(pricing.rates, "gpt-5")).toBeDefined();
    await waitForModelsDevRefresh(dir);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const cache = JSON.parse(await readFile(join(dir, "models-dev-cache.json"), "utf8"));
    expect(cache).toMatchObject({ version: 8, etag: '"v1"', source: "https://models.dev/experimental/v2.0/api.json?type=all" });
  });

  it("deduplicates concurrent refreshes and revalidates with ETag", async () => {
    const dir = await directory();
    const bundled = join(dir, "models-dev-snapshot.json");
    await writeFile(bundled, JSON.stringify(cacheSnapshot(new Date(Date.now() - 25 * 3_600_000).toISOString())));
    const fetchMock = vi.fn(async () => Response.json(document));
    vi.stubGlobal("fetch", fetchMock);
    await Promise.all([loadPricing(dir, bundled), loadPricing(dir, bundled)]);
    await waitForModelsDevRefresh(dir);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await loadModelsDevSnapshot({ userData: dir, bundledSnapshot: bundled }))?.version).toBe(8);
  });

  it("handles 304 Not Modified by refreshing fetchedAt without downloading", async () => {
    const dir = await directory();
    const stale = new Date(Date.now() - 25 * 3_600_000).toISOString();
    await writeFile(join(dir, "models-dev-cache.json"), JSON.stringify({
      ...cacheSnapshot(stale), source: "https://models.dev/experimental/v2.0/api.json?type=all", etag: '"old"',
    }));
    const fetchMock = vi.fn(async () => new Response(null, { status: 304, headers: { etag: '"old"' } }));
    vi.stubGlobal("fetch", fetchMock);
    await loadPricing(dir, join(dir, "missing"));
    await waitForModelsDevRefresh(dir);
    expect(fetchMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      headers: { "If-None-Match": '"old"' },
    }));
    const cache = JSON.parse(await readFile(join(dir, "models-dev-cache.json"), "utf8"));
    expect(Date.parse(cache.fetchedAt)).toBeGreaterThan(Date.parse(stale));
  });

  it("falls back to the stable models.dev feed when the experimental path is gone", async () => {
    const dir = await directory();
    const bundled = join(dir, "models-dev-snapshot.json");
    await writeFile(bundled, JSON.stringify(cacheSnapshot(new Date(Date.now() - 25 * 3_600_000).toISOString())));
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "https://models.dev/experimental/v2.0/api.json?type=all") {
        return new Response("not found", { status: 404 });
      }
      return Response.json(document, { headers: { etag: '"v1"' } });
    });
    vi.stubGlobal("fetch", fetchMock);
    await loadPricing(dir, bundled);
    await waitForModelsDevRefresh(dir);
    const cache = JSON.parse(await readFile(join(dir, "models-dev-cache.json"), "utf8"));
    expect(cache.source).toBe("https://models.dev/api.json");
    // The v1 feed's ETag is never stored: replaying it against v2 would 304 wrongly.
    expect(cache).not.toHaveProperty("etag");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rechecks a degraded v1 snapshot within an hour and never replays its ETag", async () => {
    const dir = await directory();
    // Two hours old: expired for a v1 snapshot, still fresh for the 24h main cache.
    await writeFile(join(dir, "models-dev-cache.json"), JSON.stringify({
      ...snapshot, source: "https://models.dev/api.json", etag: '"v1"',
      fetchedAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
    }));
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json(document));
    vi.stubGlobal("fetch", fetchMock);
    const pricing = await loadPricing(dir, join(dir, "missing.json"));
    expect(pricing.status.status).toBe("cached");
    await waitForModelsDevRefresh(dir);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.at(0)?.[1]?.headers).toBeUndefined();
    const cache = JSON.parse(await readFile(join(dir, "models-dev-cache.json"), "utf8"));
    expect(cache).toMatchObject({ version: 8, source: "https://models.dev/experimental/v2.0/api.json?type=all" });
  });

  it("uses a stale cache before the bundle on failure and is unavailable only with neither", async () => {
    const dir = await directory();
    const fetchedAt = new Date(Date.now() - 25 * 3_600_000).toISOString();
    await writeFile(join(dir, "models-dev-cache.json"), JSON.stringify(cacheSnapshot(fetchedAt)));
    const fetchMock = vi.fn(async () => { throw new Error("offline"); });
    vi.stubGlobal("fetch", fetchMock);
    const stale = await loadPricing(dir, join(dir, "missing.json"));
    expect(stale.status).toMatchObject({ status: "cached", fetchedAt });
    await waitForModelsDevRefresh(dir);
    const empty = await directory();
    expect((await loadPricing(empty, join(empty, "missing"))).status.status).toBe("unavailable");
  });
});
