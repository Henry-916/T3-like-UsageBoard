import type { RateMultiplier } from "../../shared/types";
import { normalizeMultipliers } from "../../shared/pricingMultipliers";

/** Cache prices are optional: only a declared upstream value is carried through. */
export interface TokenRates {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
}
export type ModelRate = {
  readonly standard: TokenRates;
  readonly tiers: readonly { threshold: number; rates: { standard: TokenRates } }[];
  readonly multipliers: readonly RateMultiplier[];
};

type Row = Record<string, unknown>;

const object = (value: unknown): Row | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Row : undefined;

const amount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

type CacheShape = { read?: unknown; write?: unknown; explicit?: unknown };

/** A usable cache value: a finite non-negative price or a TTL keyed write table. */
const declared = (value: unknown): boolean => amount(value) !== undefined || object(value) !== undefined;

/** A dirty value (text, negative number) must never block the flat fallback field. */
const prefer = (primary: unknown, fallback: unknown): unknown => declared(primary) ? primary : fallback;

function baseRates(input: number, output: number, cache?: CacheShape): TokenRates {
  const explicit = object(cache?.explicit) as CacheShape | undefined;
  const read = amount(cache?.read) ?? amount(explicit?.read);
  const write = cache?.write ?? explicit?.write;
  const scalar = amount(write);
  const writeRow = object(write);
  const short = scalar ?? amount(writeRow?.["5m"]) ?? amount(writeRow?.["30m"]);
  const long = scalar ?? amount(writeRow?.["1h"]) ?? amount(writeRow?.["12h"]) ?? short;
  return {
    input: input / 1e6,
    output: output / 1e6,
    ...(read === undefined ? {} : { cacheRead: read / 1e6 }),
    ...(short === undefined ? {} : { cacheWrite: short / 1e6 }),
    ...(long === undefined ? {} : { cacheWrite1h: long / 1e6 }),
  };
}

/** Two write tables merge key by key so a tier that only restates `5m` keeps its `1h`. */
function mergeWrite(base: unknown, tier: unknown): unknown {
  const tierRow = object(tier);
  const baseRow = object(base);
  if (tierRow && baseRow) return { ...baseRow, ...tierRow };
  return tier ?? base;
}

/** An undeclared cache field on a tier inherits the parent (standard) declaration. */
function mergeCacheShape(base: CacheShape | undefined, tier: CacheShape | undefined): CacheShape | undefined {
  if (!base && !tier) return undefined;
  const baseExplicit = object(base?.explicit);
  const tierExplicit = object(tier?.explicit);
  const explicit = baseExplicit || tierExplicit
    ? { read: tierExplicit?.read ?? baseExplicit?.read, write: mergeWrite(baseExplicit?.write, tierExplicit?.write) }
    : undefined;
  return {
    read: tier?.read ?? base?.read,
    write: mergeWrite(base?.write, tier?.write),
    explicit,
  };
}

/** The flattened v1 cache shape: `cache` first, then the legacy flat sibling fields. */
function rowCache(row: Row): CacheShape | undefined {
  const cache = object(row.cache) as CacheShape | undefined;
  const read = prefer(cache?.read, row.cache_read);
  const write = prefer(cache?.write, row.cache_write);
  if (read === undefined && write === undefined && cache?.explicit === undefined) return undefined;
  return { read, write, explicit: cache?.explicit };
}

interface RateTier {
  threshold: number;
  rates: { standard: TokenRates };
}

/**
 * Collect the v1 context ladder. `context_over_200k` is only a compatibility
 * fallback: when the feed already declares context tiers, it is ignored.
 */
function contextTiers(entry: Row, arrayRows: readonly Row[] | undefined): RateTier[] {
  const baseCache = rowCache(entry);
  const tiers: RateTier[] = [];
  const seen = new Set<number>();
  const add = (size: unknown, row: Row) => {
    const threshold = amount(size);
    if (!threshold || seen.has(threshold)) return;
    const input = amount(row.input);
    const output = amount(row.output);
    if (input === undefined || output === undefined) return;
    seen.add(threshold);
    tiers.push({
      threshold,
      rates: { standard: baseRates(input, output, mergeCacheShape(baseCache, rowCache(row))) },
    });
  };
  const addTiered = (item: unknown) => {
    const row = object(item);
    const tier = object(row?.tier);
    if (tier?.type === "context" && row) add(tier.size, row);
  };
  for (const item of Array.isArray(entry.tiers) ? entry.tiers : []) addTiered(item);
  for (const row of arrayRows ?? []) addTiered(row);
  if (!tiers.length) {
    const legacy = object(entry.context_over_200k);
    if (legacy) add(200_000, legacy);
  }
  return tiers.sort((a, b) => b.threshold - a.threshold);
}

/** Read the flattened v1 cost shape, used by models.dev's stable feed. */
function flatRate(raw: unknown): ModelRate | undefined {
  let entry = object(raw);
  let arrayRows: Row[] | undefined;
  if (Array.isArray(raw)) {
    entry = undefined;
    arrayRows = raw.flatMap((item): Row[] => {
      const row = object(item);
      return row ? [row] : [];
    });
    for (const candidate of arrayRows) {
      if (Object.hasOwn(candidate, "tier")) continue;
      if (amount(candidate.input) === undefined || amount(candidate.output) === undefined) continue;
      entry = candidate;
      break;
    }
  }
  if (!entry) return undefined;
  const input = amount(entry.input);
  const output = amount(entry.output);
  if (input === undefined || output === undefined) return undefined;
  return {
    standard: baseRates(input, output, rowCache(entry)),
    tiers: contextTiers(entry, arrayRows),
    multipliers: normalizeMultipliers(entry.multipliers),
  };
}

/** Only a pure `context.gt` condition describes a global prompt-length ladder. */
function contextThreshold(when: unknown): number | undefined {
  const condition = object(when);
  if (!condition) return undefined;
  const keys = Object.keys(condition);
  if (keys.length !== 1 || keys[0] !== "context") return undefined;
  const context = object(condition.context);
  if (!context) return undefined;
  const contextKeys = Object.keys(context);
  if (contextKeys.length !== 1 || contextKeys[0] !== "gt") return undefined;
  const threshold = amount(context.gt);
  return threshold !== undefined && threshold > 0 ? threshold : undefined;
}

/** Read the v2 `cost.text` shape with context overrides and peak multipliers. */
function textRate(raw: unknown): ModelRate | undefined {
  const entry = object(raw);
  const text = object(entry?.text);
  const inputSide = object(text?.input);
  const outputSide = object(text?.output);
  const inputPrice = amount(inputSide?.price);
  const outputPrice = amount(outputSide?.price);
  if (inputPrice === undefined || outputPrice === undefined) return undefined;
  const cache = inputSide?.cache as CacheShape | undefined;
  const standard = baseRates(inputPrice, outputPrice, cache);
  const overrides = new Map<number, { inputPrice?: number; outputPrice?: number; cache?: unknown }>();
  const collect = (side: Row | undefined, key: "inputPrice" | "outputPrice") => {
    for (const item of Array.isArray(side?.overrides) ? side.overrides : []) {
      const override = object(item);
      const threshold = contextThreshold(override?.when);
      const price = amount(override?.price);
      if (threshold === undefined || price === undefined) continue;
      const tier = overrides.get(threshold) ?? {};
      tier[key] = price;
      if (side === inputSide) tier.cache = override?.cache;
      overrides.set(threshold, tier);
    }
  };
  collect(inputSide, "inputPrice");
  collect(outputSide, "outputPrice");
  // Widen the ladder one band at a time: an override that moves only one side
  // inherits the neighbouring lower band instead of snapping back to the base.
  let carriedInput = inputPrice;
  let carriedOutput = outputPrice;
  const tiers = [...overrides.entries()]
    .sort(([a], [b]) => a - b)
    .map(([threshold, tier]) => {
      const input = tier.inputPrice ?? carriedInput;
      const output = tier.outputPrice ?? carriedOutput;
      carriedInput = input;
      carriedOutput = output;
      return {
        threshold,
        rates: {
          standard: baseRates(input, output, mergeCacheShape(cache, object(tier.cache) as CacheShape | undefined)),
        },
      };
    })
    .sort((a, b) => b.threshold - a.threshold);
  // An empty `entry.multipliers` must not hide the ones declared under `text`.
  const declared = Array.isArray(entry?.multipliers) && entry.multipliers.length
    ? entry.multipliers
    : text?.multipliers;
  return { standard, tiers, multipliers: normalizeMultipliers(declared) };
}

/** The one cost reader shared by the catalog snapshot and OpenCode user overrides. */
export function readModelRate(raw: unknown): ModelRate | undefined {
  return textRate(raw) ?? flatRate(raw);
}
