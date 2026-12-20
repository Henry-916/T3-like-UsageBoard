import type {
  PriceOverrides, RateCondition, RateMultiplier, UsageCategoryCost, UsageCostSource, UsageModelPrice, UsagePricing, UsageRecord,
} from "../../shared/types";
import { multiplierFactor, scaleTokenRates } from "../../shared/pricingMultipliers";
import { buildRateTable, loadModelsDevSnapshot } from "./modelsDev";
import type { ModelRate, TokenRates } from "./rateModel";

export { buildRateTable };
export type { ModelRate, TokenRates } from "./rateModel";
export type RateTable = ReadonlyMap<string, ModelRate>;

export interface PricingResult {
  readonly rates: RateTable;
  readonly status: UsagePricing;
}

const keyFor = (name: string): string => name.trim().toLowerCase();
const amount = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

/** A custom tier keeps only a usable threshold; the ladder stays highest-first for `ratesAt()`. */
function overrideTiers(price: PriceOverrides[string]): ModelRate["tiers"][number][] {
  const seen = new Set<number>();
  const tiers: ModelRate["tiers"][number][] = [];
  for (const tier of price.tiers ?? []) {
    const { threshold } = tier;
    if (!Number.isSafeInteger(threshold) || threshold <= 0 || seen.has(threshold)) continue;
    seen.add(threshold);
    // An undeclared tier cache price bills exactly like the base price did.
    const cacheRead = tier.cacheReadCostPerMillionTokens ?? price.cacheReadCostPerMillionTokens;
    const cacheWrite = tier.cacheWriteCostPerMillionTokens ?? price.cacheWriteCostPerMillionTokens;
    tiers.push({
      threshold,
      rates: {
        standard: {
          input: tier.inputCostPerMillionTokens / 1e6,
          output: tier.outputCostPerMillionTokens / 1e6,
          ...(cacheRead === undefined ? {} : { cacheRead: cacheRead / 1e6 }),
          ...(cacheWrite === undefined ? {} : { cacheWrite: cacheWrite / 1e6, cacheWrite1h: cacheWrite / 1e6 }),
        },
      },
    });
  }
  return tiers.sort((a, b) => b.threshold - a.threshold);
}

export function createOverrideRateTable(overrides: PriceOverrides): RateTable {
  const table = new Map<string, ModelRate>();
  for (const [name, price] of Object.entries(overrides)) {
    const input = price.inputCostPerMillionTokens / 1e6;
    const cacheWrite = price.cacheWriteCostPerMillionTokens === undefined
      ? undefined
      : price.cacheWriteCostPerMillionTokens / 1e6;
    table.set(keyFor(name), {
      standard: {
        input,
        output: price.outputCostPerMillionTokens / 1e6,
        ...(price.cacheReadCostPerMillionTokens === undefined
          ? {}
          : { cacheRead: price.cacheReadCostPerMillionTokens / 1e6 }),
        ...(cacheWrite === undefined ? {} : { cacheWrite, cacheWrite1h: cacheWrite }),
      },
      tiers: overrideTiers(price),
      // A switched-off peak schedule stays stored but never bills or displays.
      multipliers: price.multipliersEnabled === false ? [] : price.multipliers ?? [],
    });
  }
  return table;
}

const unpriceable = new Set(["<synthetic>", "synthetic", "opus", "sonnet", "haiku", "fable"]);

/** `[1m]` and friends mark a context mode, never a different model. */
function stripContextBracket(model: string): string {
  return model.split("[", 1)[0] ?? model;
}

export function lookupRate(table: RateTable, model: string): ModelRate | undefined {
  const key = keyFor(stripContextBracket(model));
  return unpriceable.has(key.slice(key.lastIndexOf("/") + 1)) ? undefined : table.get(key);
}

// Client-side synonyms only; never strip an unknown or private relay prefix.
const channelAliases = new Map<string, readonly string[]>([
  ["openai-codex", ["openai"]],
  ["openai-chatgpt", ["openai"]],
  ["claude-code", ["anthropic"]],
  ["dashscope", ["alibaba-cn", "alibaba"]],
  ["bedrock", ["amazon-bedrock"]],
]);

// Snapshot-date suffixes such as -20251101 or -2026-10-01 fall back to the base model.
const SNAPSHOT_SUFFIX = /-(?:\d{4}-\d{2}-\d{2}|\d{8})$/;

function withoutSnapshotDate(model: string): string {
  return model.replace(SNAPSHOT_SUFFIX, "");
}

function lookupQualifiedRate(table: RateTable, model: string, slash: number): ModelRate | undefined {
  const provider = model.slice(0, slash);
  const rest = stripContextBracket(model.slice(slash + 1));
  if (!rest || unpriceable.has(rest.split("/").at(-1)!)) return undefined;
  const base = withoutSnapshotDate(rest);
  for (const target of [provider, ...(channelAliases.get(provider) ?? [])]) {
    const exact = table.get(`${target}/${rest}`);
    if (exact) return exact;
    if (base !== rest) {
      const fallback = table.get(`${target}/${base}`);
      if (fallback) return fallback;
    }
  }
  return undefined;
}

/** The one catalog lookup: qualified ids keep the channel, bare ids may lose their date. */
function lookupCatalogRate(table: RateTable, candidate: string): ModelRate | undefined {
  const key = keyFor(stripContextBracket(candidate));
  if (!key) return undefined;
  const slash = key.indexOf("/");
  if (slash >= 0) return lookupQualifiedRate(table, key, slash);
  const bare = withoutSnapshotDate(key);
  return lookupRate(table, key) ?? (bare !== key ? table.get(bare) : undefined);
}

function ratesAt(
  rate: ModelRate,
  speed: UsageRecord["speed"],
  totals: UsageRecord["totals"],
  timestampMs: number | undefined
): TokenRates {
  const prompt = totals.uncachedInputTokens + totals.cachedInputTokens + totals.cacheCreationTokens;
  const tier = rate.tiers.find(({ threshold }) => prompt > threshold)?.rates;
  const selected = tier?.standard ?? rate.standard;
  return scaleTokenRates(selected, multiplierFactor(rate.multipliers, timestampMs, speed));
}

type PricedRecord = Pick<UsageRecord, "model" | "rateModel" | "totals" | "cacheCreation1hTokens" | "speed" | "reportedCostUsd"> &
  Partial<Pick<UsageRecord, "provider" | "timestampMs">>;

export interface OpenCodePriceTables {
  readonly userRates: RateTable;
}

export interface UsagePriceContext {
  readonly overrides?: RateTable;
  readonly opencodeUserRates?: RateTable;
}

export interface ResolvedModelRate {
  readonly rate: ModelRate;
  readonly explicit: boolean;
  readonly custom: boolean;
}

/** Per-aggregation memo: provider+NUL+model -> rateModel -> resolution. */
export type RateResolutionCache = Map<string, Map<string, ResolvedModelRate | null>>;

function resolutionKey(record: PricedRecord): string {
  return `${record.provider ?? ""}\u0000${keyFor(record.model)}`;
}

function resolveRateUncached(
  table: RateTable,
  record: PricedRecord,
  options?: UsagePriceContext
): ResolvedModelRate | null {
  /** The raw model name, then the de-suffixed one this record was normalised to. */
  const candidates = [record.model, record.rateModel].filter((value): value is string =>
    typeof value === "string" && value.trim() !== "");
  for (const candidate of candidates) {
    const overrideRate = options?.overrides?.get(keyFor(stripContextBracket(candidate)));
    if (overrideRate) return { rate: overrideRate, explicit: true, custom: true };
  }
  // OpenCode config overrides are private relay prices and stay channel-exact.
  // A user may have keyed them on the un-normalised `-high` / `-thinking` id.
  const relay = record.provider === "opencode" || keyFor(record.model).includes("/");
  if (relay) {
    for (const candidate of [record.rateModel, record.model]) {
      if (typeof candidate !== "string" || candidate.trim() === "") continue;
      const userRate = options?.opencodeUserRates?.get(keyFor(stripContextBracket(candidate)));
      if (userRate) return { rate: userRate, explicit: true, custom: false };
    }
  }
  for (const candidate of [record.rateModel, record.model]) {
    if (typeof candidate !== "string" || candidate.trim() === "") continue;
    const rate = lookupCatalogRate(table, candidate);
    if (rate) return { rate, explicit: false, custom: false };
  }
  return null;
}

function resolveRate(
  table: RateTable,
  record: PricedRecord,
  options?: UsagePriceContext,
  cache?: RateResolutionCache
): ResolvedModelRate | null {
  if (!cache) return resolveRateUncached(table, record, options);
  const key = resolutionKey(record);
  let group = cache.get(key);
  if (!group) {
    group = new Map();
    cache.set(key, group);
  }
  const rateKey = record.rateModel ?? "";
  const cached = group.get(rateKey);
  if (cached !== undefined) return cached;
  const resolved = resolveRateUncached(table, record, options);
  group.set(rateKey, resolved);
  return resolved;
}

/** One billing lookup shared with `priceUsage`; false means the record has no effective rate. */
export function hasEffectiveRate(
  table: RateTable,
  record: PricedRecord,
  context?: RateTable | UsagePriceContext
): boolean {
  const options = context && "get" in context ? { overrides: context } : context;
  return resolveRate(table, record, options) !== null;
}

function dateOnly(condition: RateCondition): boolean {
  const keys = Object.keys(condition);
  if (!keys.length) return false;
  if (!keys.every((key) => key === "date" || key === "all")) return false;
  return !condition.all || condition.all.every(dateOnly);
}

/** Scheduled price changes already in effect are folded into the shown unit price. */
function dateFactor(rules: readonly RateMultiplier[], timestampMs: number): number {
  const dated = rules.filter((rule) => dateOnly(rule.when));
  return multiplierFactor(dated, timestampMs);
}

export function describeRecordRate(
  table: RateTable,
  record: PricedRecord,
  context?: RateTable | UsagePriceContext,
  cache?: RateResolutionCache
): UsageModelPrice | undefined {
  const options = context && "get" in context ? { overrides: context } : context;
  const resolved = resolveRate(table, record, options, cache);
  if (!resolved) return undefined;
  const perMillion = (value: number): number => Number((value * 1e6).toPrecision(10));
  const factor = dateFactor(resolved.rate.multipliers, Date.now());
  const priceOf = (rates: TokenRates): Omit<UsageModelPrice, "custom" | "tiers" | "multipliers"> => {
    const priced = scaleTokenRates(rates, factor);
    return {
      inputCostPerMillionTokens: perMillion(priced.input),
      outputCostPerMillionTokens: perMillion(priced.output),
      ...(priced.cacheRead === undefined ? {} : { cacheReadCostPerMillionTokens: perMillion(priced.cacheRead) }),
      ...(priced.cacheWrite === undefined ? {} : { cacheWriteCostPerMillionTokens: perMillion(priced.cacheWrite) }),
    };
  };
  const standard = priceOf(resolved.rate.standard);
  const tiers = resolved.rate.tiers.map(({ threshold, rates }) => ({
    threshold,
    ...priceOf(rates.standard),
  }));
  return {
    ...standard,
    ...(resolved.custom ? { custom: true } : {}),
    ...(tiers.length ? { tiers } : {}),
    ...(resolved.rate.multipliers.length ? { multipliers: [...resolved.rate.multipliers] } : {}),
  };
}

function categoryCosts(record: PricedRecord, rates: TokenRates): UsageCategoryCost {
  const { totals } = record;
  const oneHour = Math.min(record.cacheCreation1hTokens ?? 0, totals.cacheCreationTokens);
  // A missing cache price bills exactly as the input price did before the split.
  const read = rates.cacheRead ?? rates.input;
  const write = rates.cacheWrite ?? rates.input;
  const write1h = rates.cacheWrite1h ?? write;
  return {
    input: totals.uncachedInputTokens * rates.input,
    output: totals.outputTokens * rates.output,
    cacheRead: totals.cachedInputTokens * read,
    cacheWrite: (totals.cacheCreationTokens - oneHour) * write + oneHour * write1h,
  };
}

export function priceUsage(
  table: RateTable,
  record: PricedRecord,
  context?: RateTable | UsagePriceContext,
  cache?: RateResolutionCache
): {
  costUsd: number;
  costSource: UsageCostSource;
  categoryCostUsd: UsageCategoryCost | null;
  speedPremiumUsd: number;
  cacheSavingsUsd: number;
} {
  const options = context && "get" in context ? { overrides: context } : context;
  const resolved = resolveRate(table, record, options, cache);
  const reported = resolved?.explicit ? null : amount(record.reportedCostUsd);
  if (!resolved) {
    // A provider total that cannot be split across token categories is not an estimate.
    if (reported === 0) {
      return { costUsd: 0, costSource: "providerReported",
        categoryCostUsd: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        speedPremiumUsd: 0, cacheSavingsUsd: 0 };
    }
    return { costUsd: 0, costSource: "unpriced", categoryCostUsd: null, speedPremiumUsd: 0, cacheSavingsUsd: 0 };
  }
  const rate = resolved.rate;
  const selected = ratesAt(rate, record.speed, record.totals, record.timestampMs);
  const costs = categoryCosts(record, selected);
  const sum = (c: UsageCategoryCost) => c.input + c.output + c.cacheRead + c.cacheWrite;
  const listCost = sum(costs);
  const cacheSavingsUsd = record.totals.cachedInputTokens * (selected.input - (selected.cacheRead ?? selected.input));
  if (listCost <= 0) {
    // A known free model stays at zero; a lump-sum report for a zero-priced rate is not trusted.
    return { costUsd: 0, costSource: "modelPriced",
      categoryCostUsd: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      speedPremiumUsd: 0, cacheSavingsUsd };
  }
  const scale = reported === null ? 1 : reported / listCost;
  return {
    costUsd: reported ?? listCost,
    costSource: reported === null ? "modelPriced" : "providerReported",
    categoryCostUsd: {
      input: costs.input * scale, output: costs.output * scale,
      cacheRead: costs.cacheRead * scale, cacheWrite: costs.cacheWrite * scale,
    },
    speedPremiumUsd: record.speed === "standard"
      ? 0 : (listCost - sum(categoryCosts(record, ratesAt(rate, "standard", record.totals, record.timestampMs)))) * scale,
    cacheSavingsUsd: cacheSavingsUsd * scale,
  };
}

function result(rates: RateTable, status: UsagePricing["status"], source: string, fetchedAt: string | null): PricingResult {
  return { rates, status: { status, source, fetchedAt, knownModels: rates.size } };
}

/**
 * The one official catalog source. A fresh local snapshot answers instantly;
 * an expired cache or the bundled snapshot answers the first frame while the
 * main process refreshes in the background.
 */
export async function loadPricing(userData: string, bundledSnapshot: string): Promise<PricingResult> {
  const snapshot = await loadModelsDevSnapshot({ userData, bundledSnapshot });
  if (!snapshot) return result(new Map(), "unavailable", "https://models.dev/api.json", null);
  return result(buildRateTable(snapshot), "cached", snapshot.source, snapshot.fetchedAt);
}
