import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { normalizeMultipliers } from "../../shared/pricingMultipliers";
import type { RateMultiplier } from "../../shared/types";
import { FIRST_PARTY_PROVIDERS, PRESET_PROVIDER_IDS } from "./modelsDevProviders";
import { readModelRate } from "./rateModel";
import type { ModelRate, TokenRates } from "./rateModel";
import type { RateTable } from "./pricing";

export const MODELS_DEV_URL = "https://models.dev/experimental/v2.0/api.json?type=all";
export const MODELS_DEV_FALLBACK_URL = "https://models.dev/api.json";
export const MODELS_DEV_SNAPSHOT_VERSION = 8;

const TTL_MS = 24 * 60 * 60 * 1000;
/** A degraded (v1) snapshot is re-checked hourly instead of being pinned for a day. */
const FALLBACK_TTL_MS = 60 * 60 * 1000;
const TIMEOUT_MS = 15_000;
const RETRY_MS = 60_000;

type Row = Record<string, unknown>;

export interface SnapshotRateTier {
  /** Context threshold in tokens. */
  n: number;
  i: number;
  o: number;
  /** Cache prices are present only when the upstream catalog declared them. */
  r?: number;
  w?: number;
  w1?: number;
}

/** One priced model, stored per million tokens to keep the snapshot small. */
export interface SnapshotRate {
  i: number;
  o: number;
  r?: number;
  w?: number;
  w1?: number;
  t?: SnapshotRateTier[];
  m?: RateMultiplier[];
}

export interface SnapshotCatalogModel {
  /** Provider-local alias id (models.dev `id`). */
  i?: string;
  /** Canonical `owner/slug`. */
  c?: string;
  /** Release date used for popularity freshness. */
  r?: string;
  /** Output modalities, when the feed declares them. */
  o?: string[];
}

export interface ModelsDevSnapshot {
  version: number;
  source: string;
  fetchedAt: string;
  etag?: string;
  /** Curated provider rows that feed the price-preset picker. */
  catalog: Record<string, { models: Record<string, SnapshotCatalogModel> }>;
  /** Every priced model, keyed by provider/model, pointing into `rows`. */
  rates: { rows: SnapshotRate[]; keys: Record<string, number> };
  /** How many providers carry each canonical model. */
  adoption: Record<string, number>;
}

const object = (value: unknown): Row | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Row : undefined;

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const million = (value: number): number => Number((value * 1e6).toPrecision(10));

function snapshotAmount(value: number | undefined): number | undefined {
  return value === undefined ? undefined : million(value);
}

function cacheFields(rates: TokenRates): Pick<SnapshotRate, "r" | "w" | "w1"> {
  const cacheRead = snapshotAmount(rates.cacheRead);
  const cacheWrite = snapshotAmount(rates.cacheWrite);
  const cacheWrite1h = snapshotAmount(rates.cacheWrite1h);
  return {
    ...(cacheRead === undefined ? {} : { r: cacheRead }),
    ...(cacheWrite === undefined ? {} : { w: cacheWrite }),
    ...(cacheWrite1h === undefined ? {} : { w1: cacheWrite1h }),
  };
}

function splitCanonical(raw: unknown): { owner: string; slug: string; id: string } | undefined {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim().toLowerCase();
  const slash = value.indexOf("/");
  if (slash < 1 || slash === value.length - 1) return undefined;
  return { owner: value.slice(0, slash), slug: value.slice(slash + 1), id: value };
}

function outputModalities(raw: unknown): string[] | undefined {
  const output = object(raw)?.output;
  if (!Array.isArray(output)) return undefined;
  const values = output.filter((item): item is string => typeof item === "string");
  return values.length ? values : undefined;
}

function toSnapshotRate(rate: ModelRate): SnapshotRate {
  const row: SnapshotRate = {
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

function fromSnapshotRate(row: SnapshotRate): ModelRate {
  const tokenRates = (values: SnapshotRate | SnapshotRateTier): TokenRates => ({
    input: values.i / 1e6,
    output: values.o / 1e6,
    ...(values.r === undefined ? {} : { cacheRead: values.r / 1e6 }),
    ...(values.w === undefined ? {} : { cacheWrite: values.w / 1e6 }),
    ...(values.w1 === undefined ? {} : { cacheWrite1h: values.w1 / 1e6 }),
  });
  return {
    standard: tokenRates(row),
    // Descending order keeps `tiers.find()` on the highest matching threshold.
    tiers: [...(row.t ?? [])]
      .sort((a, b) => b.n - a.n)
      .map((tier) => ({ threshold: tier.n, rates: { standard: tokenRates(tier) } })),
    multipliers: normalizeMultipliers(row.m),
  };
}

/**
 * Project a full models.dev document into the compact snapshot. Only the
 * whitelisted pricing fields become JS values; provider credentials, names and
 * every other subtree are never copied.
 */
export function buildModelsDevSnapshot(
  document: unknown,
  meta: { source: string; fetchedAt: string; etag?: string },
): ModelsDevSnapshot | null {
  const root = object(document);
  if (!root) return null;
  const rows: SnapshotRate[] = [];
  const rowIndex = new Map<string, number>();
  const exactKeys = new Map<string, number>();
  /** Provider-qualified aliases compete for one slot; two different rows void it. */
  const aliasKeys = new Map<string, number | null>();
  const bareExact = new Map<string, number | null>();
  const bareCanonical = new Map<string, number | null>();
  const catalog: ModelsDevSnapshot["catalog"] = Object.create(null);
  const adoption: Record<string, number> = Object.create(null);
  let priced = 0;

  const claim = (target: Map<string, number | null>, key: string, index: number) => {
    const held = target.get(key);
    if (held === undefined) target.set(key, index);
    else if (held !== index) target.set(key, null);
  };

  for (const [rawProviderId, rawProvider] of Object.entries(root)) {
    const providerId = text(rawProviderId)?.toLowerCase();
    const models = object(object(rawProvider)?.models);
    if (!providerId || !models) continue;
    const canonicalSeen = new Set<string>();
    for (const [rawModelId, rawModel] of Object.entries(models)) {
      const model = object(rawModel);
      const modelId = text(rawModelId)?.toLowerCase();
      if (!model || !modelId) continue;
      const canonical = splitCanonical(model.canonical_id ?? model.canonical_model_id);
      if (canonical && !canonicalSeen.has(canonical.id)) {
        canonicalSeen.add(canonical.id);
        adoption[canonical.id] = (adoption[canonical.id] ?? 0) + 1;
      }
      const rate = readModelRate(model.cost);
      if (!rate) continue;
      const id = text(model.id)?.toLowerCase();
      // Aliases that resolve to identical prices share one row instead of voiding each other.
      const snapshotRate = toSnapshotRate(rate);
      const rowKey = JSON.stringify(snapshotRate);
      let index = rowIndex.get(rowKey);
      if (index === undefined) {
        index = rows.length;
        rows.push(snapshotRate);
        rowIndex.set(rowKey, index);
      }
      priced++;
      // Exact provider keys are recorded during the walk; aliases fill the gaps after it.
      exactKeys.set(`${providerId}/${modelId}`, index);
      if (id && id !== modelId) claim(aliasKeys, `${providerId}/${id}`, index);
      if (canonical?.owner === providerId) claim(aliasKeys, `${providerId}/${canonical.slug}`, index);
      if (FIRST_PARTY_PROVIDERS.has(providerId)) {
        claim(bareExact, modelId, index);
        if (canonical?.owner === providerId) claim(bareCanonical, canonical.slug, index);
      }
      if (PRESET_PROVIDER_IDS.has(providerId)) {
        const entry: SnapshotCatalogModel = {};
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

  const keys: Record<string, number> = Object.create(null);
  for (const [key, index] of exactKeys) keys[key] = index;
  for (const [key, index] of aliasKeys) if (index !== null && !(key in keys)) keys[key] = index;
  for (const [key, index] of bareCanonical) if (index !== null && !(key in keys)) keys[key] = index;
  // An exact first-party id always beats a same-vendor canonical alias.
  for (const [key, index] of bareExact) if (index !== null) keys[key] = index;
  if (!priced) return null;
  return {
    version: MODELS_DEV_SNAPSHOT_VERSION,
    source: meta.source,
    fetchedAt: meta.fetchedAt,
    ...(meta.etag ? { etag: meta.etag } : {}),
    catalog,
    rates: { rows, keys },
    adoption,
  };
}

export function snapshotRate(snapshot: ModelsDevSnapshot, key: string): ModelRate | undefined {
  const index = snapshot.rates.keys[key];
  if (!Number.isInteger(index)) return undefined;
  const row = snapshot.rates.rows[index];
  return row ? fromSnapshotRate(row) : undefined;
}

/** The single tables used by the pricing engine, derived from one snapshot. */
const rateTables = new WeakMap<ModelsDevSnapshot, RateTable>();
export function buildRateTable(snapshot: ModelsDevSnapshot): RateTable {
  const cached = rateTables.get(snapshot);
  if (cached) return cached;
  const table = new Map<string, ModelRate>();
  for (const [key, index] of Object.entries(snapshot.rates.keys)) {
    const row = snapshot.rates.rows[index];
    if (row) table.set(key, fromSnapshotRate(row));
  }
  rateTables.set(snapshot, table);
  return table;
}

export function parseModelsDevSnapshot(document: unknown): ModelsDevSnapshot | null {
  const root = object(document);
  if (!root || root.version !== MODELS_DEV_SNAPSHOT_VERSION) return null;
  const rates = object(root.rates);
  const catalog = object(root.catalog);
  if (!rates || !catalog || !Array.isArray(rates.rows) || !object(rates.keys)) return null;
  if (rates.rows.length === 0) return null;
  const fetchedAt = text(root.fetchedAt);
  const source = text(root.source);
  if (!fetchedAt || !Number.isFinite(Date.parse(fetchedAt)) || !source) return null;
  return {
    version: MODELS_DEV_SNAPSHOT_VERSION,
    source,
    fetchedAt,
    ...(text(root.etag) ? { etag: text(root.etag) } : {}),
    catalog: catalog as ModelsDevSnapshot["catalog"],
    rates: rates as unknown as ModelsDevSnapshot["rates"],
    adoption: (object(root.adoption) ?? {}) as Record<string, number>,
  };
}

async function readSnapshotFile(path: string): Promise<ModelsDevSnapshot | null> {
  try {
    return parseModelsDevSnapshot(JSON.parse(await readFile(path, "utf8")));
  } catch {
    return null;
  }
}

/** Resolve `true` only when the snapshot actually reached the cache path. */
async function writeSnapshotFile(path: string, snapshot: ModelsDevSnapshot): Promise<boolean> {
  const partial = `${path}.${randomUUID()}.tmp`;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(partial, JSON.stringify(snapshot), "utf8");
    await rename(partial, path);
    return true;
  } catch {
    await rm(partial, { force: true }).catch(() => {});
    return false;
  }
}

export interface ModelsDevFetchRequest {
  url: string;
  etag?: string;
}

export interface ModelsDevFetchResponse {
  status: number;
  body?: string;
  etag?: string;
}

type Fetcher = (request: ModelsDevFetchRequest) => Promise<ModelsDevFetchResponse | null>;

let injectedFetcher: Fetcher | undefined;

/** The worker injects the main-process bridge so `electron.net.fetch` inherits the system proxy. */
export function setModelsDevFetcher(fetcher: Fetcher | undefined): void {
  injectedFetcher = fetcher;
}

async function request(request: ModelsDevFetchRequest): Promise<ModelsDevFetchResponse | null> {
  if (injectedFetcher) return injectedFetcher(request);
  try {
    const response = await fetch(request.url, {
      headers: request.etag ? { "If-None-Match": request.etag } : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return {
      status: response.status,
      body: response.status === 304 ? undefined : await response.text(),
      etag: response.headers?.get?.("etag") ?? undefined,
    };
  } catch {
    return null;
  }
}

async function download(etag?: string): Promise<{ snapshot: ModelsDevSnapshot } | "not-modified" | null> {
  for (const [index, url] of [MODELS_DEV_URL, MODELS_DEV_FALLBACK_URL].entries()) {
    const result = await request({ url, ...(index === 0 && etag ? { etag } : {}) });
    if (!result) continue;
    if (result.status === 304 && index === 0) return "not-modified";
    // The experimental path can disappear; fall through to the stable feed.
    if (result.status === 404 || result.status >= 500) continue;
    if (result.status < 200 || result.status >= 300 || !result.body) continue;
    let document: unknown;
    try {
      document = JSON.parse(result.body);
    } catch {
      continue;
    }
    const snapshot = buildModelsDevSnapshot(document, {
      source: url,
      fetchedAt: new Date().toISOString(),
      // A degraded feed's ETag must never be replayed against the v2 endpoint.
      ...(index === 0 && result.etag ? { etag: result.etag } : {}),
    });
    if (snapshot) return { snapshot };
  }
  return null;
}

const recent = new Map<string, ModelsDevSnapshot>();
const fromBundle = new Set<string>();
const pending = new Map<string, Promise<void>>();
const retryAfter = new Map<string, number>();
/**
 * Snapshots a refresh already produced but could not write: the cache answers
 * from `recent`, so the only remaining job is the write-back the idle drain
 * retries before it certifies the worker.
 */
const unsaved = new Map<string, ModelsDevSnapshot>();

function isFresh(snapshot: ModelsDevSnapshot, at: number): boolean {
  const age = at - Date.parse(snapshot.fetchedAt);
  const ttl = snapshot.source === MODELS_DEV_FALLBACK_URL ? FALLBACK_TTL_MS : TTL_MS;
  return age >= 0 && age < ttl;
}

/** Only a main-source ETag may drive a conditional request. */
function conditionalEtag(snapshot: ModelsDevSnapshot | null): string | undefined {
  return snapshot?.source === MODELS_DEV_URL ? snapshot.etag : undefined;
}

/** Keep a refreshed snapshot when the write fails instead of pretending it landed. */
async function persistSnapshot(cachePath: string, snapshot: ModelsDevSnapshot): Promise<void> {
  if (await writeSnapshotFile(cachePath, snapshot)) unsaved.delete(cachePath);
  else unsaved.set(cachePath, snapshot);
}

function refresh(cachePath: string, etag: string | undefined, now: () => number): Promise<void> {
  const task = (async () => {
    const result = await download(etag);
    if (result === "not-modified") {
      const cached = recent.get(cachePath) ?? await readSnapshotFile(cachePath);
      if (!cached) return;
      const refreshed: ModelsDevSnapshot = { ...cached, fetchedAt: new Date(now()).toISOString() };
      recent.set(cachePath, refreshed);
      fromBundle.delete(cachePath);
      await persistSnapshot(cachePath, refreshed);
      return;
    }
    if (!result) {
      retryAfter.set(cachePath, now() + RETRY_MS);
      return;
    }
    recent.set(cachePath, result.snapshot);
    fromBundle.delete(cachePath);
    retryAfter.delete(cachePath);
    await persistSnapshot(cachePath, result.snapshot);
  })();
  pending.set(cachePath, task);
  void task.finally(() => { if (pending.get(cachePath) === task) pending.delete(cachePath); });
  return task;
}

export interface LoadModelsDevOptions {
  userData: string;
  bundledSnapshot: string;
  now?: () => number;
}

/**
 * Return a usable snapshot immediately. A cache younger than 24h is returned
 * as-is; otherwise the expired cache (or the bundled snapshot) answers the
 * first frame while one deduplicated background refresh runs.
 */
export async function loadModelsDevSnapshot({
  userData, bundledSnapshot, now = Date.now,
}: LoadModelsDevOptions): Promise<ModelsDevSnapshot | null> {
  const cachePath = join(userData, "models-dev-cache.json");
  const cached = recent.get(cachePath) ?? await readSnapshotFile(cachePath);
  if (cached && !fromBundle.has(cachePath)) {
    recent.set(cachePath, cached);
    if (isFresh(cached, now())) return cached;
    if (!pending.has(cachePath) && now() >= (retryAfter.get(cachePath) ?? 0)) {
      void refresh(cachePath, conditionalEtag(cached), now);
    }
    return cached;
  }
  // First install: answer from the bundled snapshot and still refresh at once.
  const bundled = cached ?? await readSnapshotFile(bundledSnapshot);
  if (bundled) {
    recent.set(cachePath, bundled);
    fromBundle.add(cachePath);
  }
  if (!pending.has(cachePath) && now() >= (retryAfter.get(cachePath) ?? 0)) {
    void refresh(cachePath, conditionalEtag(bundled), now);
  }
  return bundled;
}

/** Wait for an in-flight snapshot refresh; used by tests and graceful shutdown. */
export async function waitForModelsDevRefresh(userData: string): Promise<void> {
  const cachePath = join(userData, "models-dev-cache.json");
  await pending.get(cachePath);
}

/**
 * Settle the catalog cache before the worker is reclaimed: wait out a running
 * refresh, then retry the write-back it could not finish. A refresh whose disk
 * write failed keeps its snapshot in memory, so a drain never certifies a cache
 * that never reached the disk. Throws when the write still fails; the caller
 * retries on its own bounded attempt instead of looping here.
 */
export async function flushModelsDevSnapshot(userData: string): Promise<void> {
  const cachePath = join(userData, "models-dev-cache.json");
  await pending.get(cachePath);
  const snapshot = unsaved.get(cachePath);
  if (!snapshot) return;
  if (await writeSnapshotFile(cachePath, snapshot)) unsaved.delete(cachePath);
  else throw new Error("Unable to save the models.dev snapshot");
}

export function resetModelsDevState(): void {
  recent.clear();
  fromBundle.clear();
  pending.clear();
  retryAfter.clear();
  unsaved.clear();
  injectedFetcher = undefined;
}
