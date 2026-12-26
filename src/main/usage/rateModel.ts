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

/** The flattened v1 cache shape: `cache` first, then the legacy flat sibling fields. */
function rowCache(row: Row): CacheShape | undefined {
  const cache = object(row.cache) as CacheShape | undefined;
  const read = prefer(cache?.read, row.cache_read);
  const write = prefer(cache?.write, row.cache_write);
  if (read === undefined && write === undefined && cache?.explicit === undefined) return undefined;
  return { read, write, explicit: cache?.explicit };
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
    multipliers: normalizeMultipliers(entry.multipliers),
  };
}

/** Read the v2 `cost.text` shape with peak multipliers. */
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
  // An empty `entry.multipliers` must not hide the ones declared under `text`.
  const declared = Array.isArray(entry?.multipliers) && entry.multipliers.length
    ? entry.multipliers
    : text?.multipliers;
  return { standard, multipliers: normalizeMultipliers(declared) };
}

/** The one cost reader shared by the catalog snapshot and OpenCode user overrides. */
export function readModelRate(raw: unknown): ModelRate | undefined {
  return textRate(raw) ?? flatRate(raw);
}
