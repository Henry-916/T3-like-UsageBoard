import { normalizeModelId } from "../../shared/modelNormalize";
import {
  EMPTY_TOTALS,
  modelPriceKey,
  totalTokens,
  type PriceOverrides,
  type UsageBucket,
  type UsageModelPrice,
  type UsageRecord,
  type UsageSummaryInput,
} from "../../shared/types";
import {
  createOverrideRateTable,
  describeRecordRate,
  priceUsage,
  type OpenCodePriceTables,
  type PricingResult,
  type RateResolutionCache,
} from "./pricing";

const HOUR_MS = 3_600_000;
const SLOT_MS = 900_000;

/**
 * The model name as the source wrote it, keeping any `-high` / `-thinking`
 * suffix: only the channel prefix is folded, because a relay may price the
 * un-normalised id separately.
 */
function rawModelKey(raw: string): string {
  const model = raw.trim();
  const slash = model.indexOf("/");
  if (slash <= 0) return model;
  return `${model.slice(0, slash).toLowerCase()}/${model.slice(slash + 1)}`;
}

function createUsageWindow(query: UsageSummaryInput) {
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone: query.timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  });
  const days = new Map<number, string | null>();
  const dayAt = (ms: number): string => {
    const slot = Math.floor(ms / SLOT_MS);
    let day = days.get(slot);
    if (day === undefined) {
      const first = format.format(slot * SLOT_MS);
      day = first === format.format((slot + 1) * SLOT_MS - 1) ? first : null;
      days.set(slot, day);
    }
    return day ?? format.format(ms);
  };
  const start = query.sinceTime === undefined ? NaN : Date.parse(query.sinceTime);
  const end = query.untilTime === undefined ? NaN : Date.parse(query.untilTime);
  const exact = Number.isFinite(start) && Number.isFinite(end);
  if (query.resolution === "hour" && !exact) {
    throw new Error("Hourly usage aggregation requires exact time bounds");
  }
  const includes = (ms: number): boolean => {
    if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return false;
    if (exact) return ms >= start && ms < end;
    const day = dayAt(ms);
    return day >= query.sinceDay && day <= query.untilDay;
  };
  return { includes, dayAt, start };
}

export interface UsageAggregation {
  /** The one window filter shared by the caller's record pass. */
  includes: (timestampMs: number) => boolean;
  /** Aggregate records the caller already filtered with `includes`. */
  aggregate(
    records: readonly UsageRecord[],
    pricing: PricingResult,
    overrides: PriceOverrides,
    opencodePricing?: OpenCodePriceTables,
    modelPrices?: Map<string, UsageModelPrice>,
  ): UsageBucket[];
}

/**
 * Build the window once so `getSummary` and the bucket aggregation share a
 * single `Intl.DateTimeFormat` and a single filtering pass.
 */
export function createUsageAggregation(query: UsageSummaryInput): UsageAggregation {
  const window = createUsageWindow(query);
  return {
    includes: window.includes,
    aggregate: (records, pricing, overrides, opencodePricing, modelPrices) =>
      aggregateRecords(records, query, window, false, pricing, overrides, opencodePricing, modelPrices),
  };
}

export function createUsageWindowFilter(query: UsageSummaryInput): (timestampMs: number) => boolean {
  return createUsageWindow(query).includes;
}

/** Keep the first copy's dimensions, but merge partial copies channel by channel. */
export function mergeUsageCopies(held: UsageRecord, copy: UsageRecord): UsageRecord {
  const a = held.totals;
  const b = copy.totals;
  const cacheCreation1hTokens = Math.max(held.cacheCreation1hTokens ?? 0, copy.cacheCreation1hTokens ?? 0);
  return {
    ...held,
    ...(cacheCreation1hTokens > 0 ? { cacheCreation1hTokens } : {}),
    totals: {
      uncachedInputTokens: Math.max(a.uncachedInputTokens, b.uncachedInputTokens),
      cachedInputTokens: Math.max(a.cachedInputTokens, b.cachedInputTokens),
      cacheCreationTokens: Math.max(a.cacheCreationTokens, b.cacheCreationTokens),
      outputTokens: Math.max(a.outputTokens, b.outputTokens),
      reasoningTokens: Math.max(a.reasoningTokens, b.reasoningTokens),
    },
    reportedCostUsd: held.reportedCostUsd === null || copy.reportedCostUsd === null
      ? (held.reportedCostUsd ?? copy.reportedCostUsd)
      : Math.max(held.reportedCostUsd, copy.reportedCostUsd),
  };
}

type MutableBucket = Omit<UsageBucket, "costSource" | "sessions"> & {
  sessionIds: Set<string>;
  providerReportedRecords: number;
  unpricedTokens: number;
};
const roundUsd = (usd: number) => Math.round(usd * 1e6) / 1e6;

function aggregateRecords(
  records: readonly UsageRecord[],
  query: UsageSummaryInput,
  window: ReturnType<typeof createUsageWindow>,
  filterRecords: boolean,
  pricing: PricingResult,
  overrides: PriceOverrides,
  opencodePricing?: OpenCodePriceTables,
  modelPrices?: Map<string, UsageModelPrice>,
): UsageBucket[] {
  const priceContext = {
    overrides: createOverrideRateTable(overrides),
    opencodeUserRates: opencodePricing?.userRates,
  };
  // One resolution per provider/model pair instead of one per record.
  const rateCache: RateResolutionCache = new Map();
  const buckets = new Map<string, MutableBucket>();
  const keyed = new Map<string, UsageRecord>();

  function accumulate(input: UsageRecord) {
    if (filterRecords && !window.includes(input.timestampMs)) return;
    const model = normalizeModelId(input.provider, input.model);
    const rawNormalized = rawModelKey(input.model);
    const record = {
      ...input,
      model,
      // Keep the un-normalised name for an exact catalog/override hit without
      // touching the display id the buckets are keyed by.
      ...(input.rateModel === undefined && rawNormalized !== model ? { rateModel: rawNormalized } : {}),
    };
    const day = window.dayAt(record.timestampMs);
    const hourStart = query.resolution === "hour"
      ? new Date(window.start + Math.floor((record.timestampMs - window.start) / HOUR_MS) * HOUR_MS).toISOString()
      : undefined;
    // Zero-serialization key instead of JSON.stringify per record.
    const key = `${day}\u0000${hourStart ?? ""}\u0000${record.provider}\u0000${model}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        day, ...(hourStart === undefined ? {} : { hourStart }), provider: record.provider, model,
        totals: { ...EMPTY_TOTALS }, costUsd: 0, cacheSavingsUsd: 0, records: 0,
        unpricedRecords: 0, unpricedTokens: 0, providerReportedRecords: 0, sessionIds: new Set(),
      };
      buckets.set(key, bucket);
    }
    const priced = priceUsage(pricing.rates, record, priceContext, rateCache);
    if (modelPrices) {
      const key = modelPriceKey(record.provider, model);
      if (!modelPrices.has(key)) {
        const summary = describeRecordRate(pricing.rates, record, priceContext, rateCache);
        if (summary) modelPrices.set(key, summary);
      }
    }
    const { totals } = bucket;
    totals.uncachedInputTokens += record.totals.uncachedInputTokens;
    totals.cachedInputTokens += record.totals.cachedInputTokens;
    totals.cacheCreationTokens += record.totals.cacheCreationTokens;
    totals.outputTokens += record.totals.outputTokens;
    totals.reasoningTokens += record.totals.reasoningTokens;
    bucket.costUsd += priced.costUsd;
    bucket.cacheSavingsUsd += priced.cacheSavingsUsd;
    if (priced.categoryCostUsd !== null) {
      const sum = bucket.categoryCostUsd ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      sum.input += priced.categoryCostUsd.input;
      sum.output += priced.categoryCostUsd.output;
      sum.cacheRead += priced.categoryCostUsd.cacheRead;
      sum.cacheWrite += priced.categoryCostUsd.cacheWrite;
      bucket.categoryCostUsd = sum;
    }
    if (record.speed === "fast") bucket.fastCostUsd = (bucket.fastCostUsd ?? 0) + priced.costUsd;
    if (record.speed === "ultrafast") bucket.ultrafastCostUsd = (bucket.ultrafastCostUsd ?? 0) + priced.costUsd;
    bucket.speedPremiumUsd = (bucket.speedPremiumUsd ?? 0) + priced.speedPremiumUsd;
    bucket.records += 1;
    if (record.sessionId) bucket.sessionIds.add(record.sessionId);
    if (priced.costSource === "unpriced") {
      bucket.unpricedRecords += 1;
      bucket.unpricedTokens += totalTokens(record.totals);
    } else if (priced.costSource === "providerReported") {
      bucket.providerReportedRecords += 1;
    }
  }

  for (const record of records) {
    if (record.dedupeKey === null) {
      accumulate(record);
    } else {
      const key = `${record.provider}:${record.dedupeKey}`;
      const held = keyed.get(key);
      keyed.set(key, held === undefined ? record : mergeUsageCopies(held, record));
    }
  }
  for (const record of keyed.values()) accumulate(record);

  return [...buckets.values()].map(({
    sessionIds, providerReportedRecords, categoryCostUsd, fastCostUsd, ultrafastCostUsd, speedPremiumUsd, ...bucket
  }): UsageBucket => ({
    ...bucket,
    sessions: sessionIds.size,
    costSource: bucket.unpricedRecords === bucket.records ? "unpriced"
      : providerReportedRecords === bucket.records ? "providerReported" : "modelPriced",
    ...(categoryCostUsd === undefined ? {} : {
      categoryCostUsd: {
        input: roundUsd(categoryCostUsd.input), output: roundUsd(categoryCostUsd.output),
        cacheRead: roundUsd(categoryCostUsd.cacheRead), cacheWrite: roundUsd(categoryCostUsd.cacheWrite),
      },
    }),
    ...(roundUsd(fastCostUsd ?? 0) === 0 ? {} : { fastCostUsd: roundUsd(fastCostUsd!) }),
    ...(roundUsd(ultrafastCostUsd ?? 0) === 0 ? {} : { ultrafastCostUsd: roundUsd(ultrafastCostUsd!) }),
    ...(roundUsd(speedPremiumUsd ?? 0) === 0 ? {} : { speedPremiumUsd: roundUsd(speedPremiumUsd!) }),
  })).sort((a, b) =>
    a.day.localeCompare(b.day) || (a.hourStart ?? "").localeCompare(b.hourStart ?? "") ||
    a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));
}

export function aggregateUsage(
  records: readonly UsageRecord[],
  query: UsageSummaryInput,
  pricing: PricingResult,
  overrides: PriceOverrides,
  opencodePricing?: OpenCodePriceTables,
  modelPrices?: Map<string, UsageModelPrice>,
): UsageBucket[] {
  return aggregateRecords(records, query, createUsageWindow(query), true, pricing, overrides, opencodePricing, modelPrices);
}
