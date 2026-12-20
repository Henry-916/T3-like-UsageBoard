// Regenerate the bundled models.dev snapshot:
//   pnpm update:models
// The output format must stay in sync with src/main/usage/modelsDev.ts, and the
// rate reader must stay in sync with src/main/usage/rateModel.ts. This file
// stays self-contained on purpose so the snapshot test can run it in a temp dir.
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const SOURCE = "https://models.dev/experimental/v2.0/api.json?type=all";
const FALLBACK = "https://models.dev/api.json";
const VERSION = 8;

const PRESET_PROVIDERS = new Set([
  "openai", "anthropic", "google", "deepseek", "alibaba", "moonshotai", "zai", "minimax",
  "xai", "mistral", "volcengine", "stepfun-ai", "xiaomi", "tencent-tokenhub", "cohere", "meta",
  "alibaba-cn", "siliconflow-cn", "siliconflow", "moonshotai-cn", "zhipuai", "minimax-cn",
  "stepfun", "openrouter", "opencode", "opencode-go", "google-vertex", "amazon-bedrock", "azure",
  "fireworks-ai", "togetherai", "deepinfra",
]);
const FIRST_PARTY = new Set(["openai", "anthropic", "google", "deepseek", "xai", "mistral", "meta"]);

const object = (value) => typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined;
const amount = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const text = (value) => typeof value === "string" && value.trim() ? value.trim() : undefined;
const million = (value) => Number((value * 1e6).toPrecision(10));

/** A usable cache value: a finite non-negative price or a TTL keyed write table. */
const declared = (value) => amount(value) !== undefined || object(value) !== undefined;
/** A dirty value (text, negative number) must never block the flat fallback field. */
const prefer = (primary, fallback) => declared(primary) ? primary : fallback;

function baseRates(input, output, cache) {
  const explicit = object(cache?.explicit);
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
function mergeWrite(base, tier) {
  const tierRow = object(tier);
  const baseRow = object(base);
  if (tierRow && baseRow) return { ...baseRow, ...tierRow };
  return tier ?? base;
}

/** An undeclared cache field on a tier inherits the parent (standard) declaration. */
function mergeCacheShape(base, tier) {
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
function rowCache(row) {
  const cache = object(row.cache);
  const read = prefer(cache?.read, row.cache_read);
  const write = prefer(cache?.write, row.cache_write);
  if (read === undefined && write === undefined && cache?.explicit === undefined) return undefined;
  return { read, write, explicit: cache?.explicit };
}

// --- Multiplier normalisation, a port of src/shared/pricingMultipliers.ts ---
const DAY_ORDER = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const CONDITION_KEYS = new Set(["utc_days", "utc_hours", "date", "service_tier", "all", "any", "not"]);
const DATE_KEYS = new Set(["gte", "gt", "lt", "equals", "in"]);
// A rule we cannot evaluate offline can never be assumed to apply.
const UNSATISFIABLE = Symbol("unsatisfiable");

function clockMinutes(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (minutes > 59 || hours > 24 || (hours === 24 && minutes !== 0)) return null;
  return hours * 60 + minutes;
}

function formatClock(minutes) {
  const bounded = ((Math.round(minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(bounded / 60)).padStart(2, "0")}:${String(bounded % 60).padStart(2, "0")}`;
}

/** Only holiday exclusions (lunar calendar shifts) are safe to ignore. */
function ignoredNot(raw) {
  const row = object(raw);
  if (!row) return false;
  const keys = Object.keys(row);
  return keys.length > 0 && keys.every((key) => key === "holiday");
}

function normalizeCondition(raw, negated = false) {
  const row = object(raw);
  if (!row) return null;
  if (Object.keys(row).some((key) => !CONDITION_KEYS.has(key))) return UNSATISFIABLE;
  const result = {};
  const days = object(row.utc_days);
  if (days && Array.isArray(days.in)) {
    const valid = days.in
      .filter((day) => typeof day === "string")
      .map((day) => day.trim().toLowerCase().slice(0, 3))
      .filter((day) => DAY_ORDER.includes(day));
    if (valid.length) result.utc_days = { in: [...new Set(valid)] };
  }
  const hours = object(row.utc_hours);
  if (hours) {
    const hasStart = hours.gte !== undefined;
    const hasEnd = hours.lt !== undefined;
    const start = hasStart ? clockMinutes(hours.gte) : null;
    const end = hasEnd ? clockMinutes(hours.lt) : null;
    if ((hasStart && (start === null || start >= 1440)) || (hasEnd && end === null)) return UNSATISFIABLE;
    if (start !== null || end !== null) {
      result.utc_hours = {
        ...(start !== null ? { gte: formatClock(start) } : {}),
        ...(end !== null ? { lt: end === 1440 ? "24:00" : formatClock(end) } : {}),
      };
    }
  }
  const date = object(row.date);
  if (date) {
    if (Object.keys(date).some((key) => !DATE_KEYS.has(key))) return UNSATISFIABLE;
    const window = {};
    for (const key of ["gte", "gt", "lt", "equals"]) {
      const value = date[key];
      if (typeof value === "string" && value.trim()) window[key] = value.trim();
    }
    if (Array.isArray(date.in)) {
      const values = date.in.filter((value) => typeof value === "string" && value.trim() !== "");
      if (values.length) window.in = values;
    }
    if (!Object.keys(window).length) return UNSATISFIABLE;
    result.date = window;
  }
  const tier = object(row.service_tier);
  if (tier) {
    const window = {};
    if (typeof tier.equals === "string" && tier.equals.trim()) window.equals = tier.equals.trim();
    if (Array.isArray(tier.in)) {
      const values = tier.in.filter((value) => typeof value === "string" && value.trim() !== "");
      if (values.length) window.in = values;
    }
    if (Object.keys(window).length) result.service_tier = window;
  }
  if (Array.isArray(row.all)) {
    const children = [];
    for (const item of row.all) {
      const child = normalizeCondition(item, negated);
      if (child === UNSATISFIABLE || child === null) return UNSATISFIABLE;
      children.push(child);
    }
    if (children.length) result.all = children;
  }
  if (Array.isArray(row.any)) {
    const children = [];
    for (const item of row.any) {
      const child = normalizeCondition(item, negated);
      if (child === UNSATISFIABLE) {
        if (negated) return UNSATISFIABLE;
        continue;
      }
      if (child !== null) children.push(child);
    }
    if (!children.length) return UNSATISFIABLE;
    result.any = children;
  }
  if (row.not !== undefined && !ignoredNot(row.not)) {
    const not = normalizeCondition(row.not, !negated);
    if (not === UNSATISFIABLE) return UNSATISFIABLE;
    if (not !== null) result.not = not;
  }
  // A rule that only carries conditions we cannot evaluate offline is not a pricing rule.
  return Object.keys(result).length ? result : null;
}

const multiplierOf = (value) => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
const direction = (value) => value > 1 ? 1 : value < 1 ? -1 : 0;

/** A `factor.text` object folds into a scalar only when input and output agree. */
function textFactor(textValue) {
  const inputPrice = multiplierOf(textValue.input) ?? multiplierOf(object(textValue.input)?.price);
  const outputPrice = multiplierOf(textValue.output) ?? multiplierOf(object(textValue.output)?.price);
  if (inputPrice === undefined || outputPrice === undefined) return null;
  if (Math.abs(inputPrice - outputPrice) >= 1e-9) return null;
  const cache = object(object(textValue.input)?.cache);
  for (const value of [cache?.read, cache?.write]) {
    const declaredMultiplier = multiplierOf(value);
    if (declaredMultiplier !== undefined && direction(declaredMultiplier) !== direction(inputPrice)) return null;
  }
  return inputPrice;
}

function normalizeFactor(raw) {
  const scalar = multiplierOf(raw);
  if (scalar !== undefined) return scalar;
  const row = object(raw);
  if (!row) return null;
  const direct = multiplierOf(row.text);
  if (direct !== undefined) return direct;
  const textRow = object(row.text);
  return textRow ? textFactor(textRow) : null;
}

function normalizeMultipliers(raw) {
  if (!Array.isArray(raw)) return [];
  const result = [];
  for (const item of raw) {
    const row = object(item);
    if (!row) continue;
    const factor = normalizeFactor(row.factor);
    const when = normalizeCondition(row.when);
    if (factor === null || when === null || when === UNSATISFIABLE) continue;
    result.push({ when, factor });
  }
  return result;
}

/**
 * Collect the v1 context ladder. `context_over_200k` is only a compatibility
 * fallback: when the feed already declares context tiers, it is ignored.
 */function contextTiers(entry, arrayRows) {
  const baseCache = rowCache(entry);
  const tiers = [];
  const seen = new Set();
  const add = (size, row) => {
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
  const addTiered = (item) => {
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
function flatRate(raw) {
  let entry = object(raw);
  let arrayRows;
  if (Array.isArray(raw)) {
    entry = undefined;
    arrayRows = raw.map((item) => object(item)).filter((row) => row !== undefined);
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
function contextThreshold(when) {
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
function textRate(raw) {
  const entry = object(raw);
  const value = object(entry?.text);
  const inputSide = object(value?.input);
  const outputSide = object(value?.output);
  const inputPrice = amount(inputSide?.price);
  const outputPrice = amount(outputSide?.price);
  if (inputPrice === undefined || outputPrice === undefined) return undefined;
  const cache = inputSide?.cache;
  const standard = baseRates(inputPrice, outputPrice, cache);
  const overrides = new Map();
  const collect = (side, key) => {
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
        rates: { standard: baseRates(input, output, mergeCacheShape(cache, object(tier.cache))) },
      };
    })
    .sort((a, b) => b.threshold - a.threshold);
  // An empty `entry.multipliers` must not hide the ones declared under `text`.
  const declaredMultipliers = Array.isArray(entry?.multipliers) && entry.multipliers.length
    ? entry.multipliers
    : value?.multipliers;
  return {
    standard,
    tiers,
    multipliers: normalizeMultipliers(declaredMultipliers),
  };
}

function cacheFields(rates) {
  const cacheRead = rates.cacheRead === undefined ? undefined : million(rates.cacheRead);
  const cacheWrite = rates.cacheWrite === undefined ? undefined : million(rates.cacheWrite);
  const cacheWrite1h = rates.cacheWrite1h === undefined ? undefined : million(rates.cacheWrite1h);
  return {
    ...(cacheRead === undefined ? {} : { r: cacheRead }),
    ...(cacheWrite === undefined ? {} : { w: cacheWrite }),
    ...(cacheWrite1h === undefined ? {} : { w1: cacheWrite1h }),
  };
}

function toSnapshotRate(rate) {
  const row = {
    i: million(rate.standard.input),
    o: million(rate.standard.output),
    ...cacheFields(rate.standard),
  };
  if (rate.tiers.length) {
    row.t = rate.tiers.map(({ threshold, rates }) => ({
      n: threshold,
      i: million(rates.standard.input),
      o: million(rates.standard.output),
      ...cacheFields(rates.standard),
    }));
  }
  if (rate.multipliers.length) row.m = [...rate.multipliers];
  return row;
}

function readRate(raw) {
  const rate = textRate(raw) ?? flatRate(raw);
  return rate ? toSnapshotRate(rate) : undefined;
}

function splitCanonical(raw) {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim().toLowerCase();
  const slash = value.indexOf("/");
  if (slash < 1 || slash === value.length - 1) return undefined;
  return { owner: value.slice(0, slash), slug: value.slice(slash + 1), id: value };
}

function outputModalities(raw) {
  const output = object(raw)?.output;
  if (!Array.isArray(output)) return undefined;
  const values = output.filter((item) => typeof item === "string");
  return values.length ? values : undefined;
}

async function fetchDocument() {
  for (const [index, url] of [SOURCE, FALLBACK].entries()) {
    const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
    if (response.status === 404 || response.status >= 500) continue;
    if (!response.ok) continue;
    // A degraded feed's ETag must never be replayed against the v2 endpoint.
    const etag = index === 0 ? response.headers.get("etag") ?? undefined : undefined;
    return { url, document: await response.json(), etag };
  }
  throw new Error("models.dev did not answer on either catalogue path");
}

const { url, document, etag } = await fetchDocument();
const rows = [];
const rowIndex = new Map();
const exactKeys = new Map();
/** Provider-qualified aliases compete for one slot; two different rows void it. */
const aliasKeys = new Map();
const bareExact = new Map();
const bareCanonical = new Map();
const catalog = Object.create(null);
const adoption = Object.create(null);
let priced = 0;

const claim = (target, key, index) => {
  const held = target.get(key);
  if (held === undefined) target.set(key, index);
  else if (held !== index) target.set(key, null);
};

for (const [rawProviderId, rawProvider] of Object.entries(document)) {
  const providerId = text(rawProviderId)?.toLowerCase();
  const models = object(object(rawProvider)?.models);
  if (!providerId || !models) continue;
  const canonicalSeen = new Set();
  for (const [rawModelId, rawModel] of Object.entries(models)) {
    const model = object(rawModel);
    const modelId = text(rawModelId)?.toLowerCase();
    if (!model || !modelId) continue;
    const canonical = splitCanonical(model.canonical_id ?? model.canonical_model_id);
    if (canonical && !canonicalSeen.has(canonical.id)) {
      canonicalSeen.add(canonical.id);
      adoption[canonical.id] = (adoption[canonical.id] ?? 0) + 1;
    }
    const rate = readRate(model.cost);
    if (!rate) continue;
    const id = text(model.id)?.toLowerCase();
    // Aliases that resolve to identical prices share one row instead of voiding each other.
    const rowKey = JSON.stringify(rate);
    let index = rowIndex.get(rowKey);
    if (index === undefined) {
      index = rows.length;
      rows.push(rate);
      rowIndex.set(rowKey, index);
    }
    priced++;
    // Exact provider keys are recorded during the walk; aliases fill the gaps after it.
    exactKeys.set(`${providerId}/${modelId}`, index);
    if (id && id !== modelId) claim(aliasKeys, `${providerId}/${id}`, index);
    if (canonical?.owner === providerId) claim(aliasKeys, `${providerId}/${canonical.slug}`, index);
    if (FIRST_PARTY.has(providerId)) {
      claim(bareExact, modelId, index);
      if (canonical?.owner === providerId) claim(bareCanonical, canonical.slug, index);
    }
    if (PRESET_PROVIDERS.has(providerId)) {
      const entry = {};
      if (id) entry.i = id;
      if (canonical) entry.c = canonical.id;
      const release = text(model.release_date);
      if (release) entry.r = release;
      const outputs = outputModalities(model.modalities);
      if (outputs) entry.o = outputs;
      (catalog[providerId] ??= { models: Object.create(null) }).models[modelId] = entry;
    }
  }
}

const keys = Object.create(null);
for (const [key, index] of exactKeys) keys[key] = index;
for (const [key, index] of aliasKeys) if (index !== null && !(key in keys)) keys[key] = index;
for (const [key, index] of bareCanonical) if (index !== null && !(key in keys)) keys[key] = index;
// An exact first-party id always beats a same-vendor canonical alias.
for (const [key, index] of bareExact) if (index !== null) keys[key] = index;
if (!priced) throw new Error("No priced model in the models.dev catalogue");

const snapshot = {
  version: VERSION,
  source: url,
  fetchedAt: new Date().toISOString(),
  ...(etag ? { etag } : {}),
  catalog,
  rates: { rows, keys },
  adoption,
};
const json = JSON.stringify(snapshot);
const output = join(dirname(fileURLToPath(import.meta.url)), "..", "resources", "models-dev-snapshot.json");
await writeFile(output, json, "utf8");
console.log(`models.dev snapshot: ${rows.length} priced rows, ${Object.keys(keys).length} keys, ${Object.keys(catalog).length} preset providers`);
console.log(`${output} (${(json.length / 1024).toFixed(0)} KB)`);
