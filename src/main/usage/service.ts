import { lstat, readdir, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { discoverAccounts, pathKey, providers } from '../accounts/discovery'
import { readConfig } from '../configStore'
import { totalTokens, usageSummaryInputSchema } from '../../shared/types'
import { normalizeModelId } from '../../shared/modelNormalize'
import type { PriceOverrides, UsageModelPrice, UsageProviderKind, UsageRecord, UsageSource, UsageSummary, UsageSummaryInput } from '../../shared/types'
import { createUsageAggregation, mergeUsageCopies } from './aggregation'
import { flushModelsDevSnapshot } from './modelsDev'
import { loadOpenCodePricing } from './opencodePricing'
import { loadPricePresets } from './pricePresets'
import { createOverrideRateTable, hasEffectiveRate, loadPricing } from './pricing'
import type { OpenCodePriceTables, PricingResult, RateTable } from './pricing'
import { fileFingerprint, readScanCache, writeProviderScanCache } from './scanCache'
import type { ScanCacheEntry } from './scanCache'
import { mergeAntigravityRecords, scanAntigravityDatabase } from './readers/antigravity'
import * as claudeReader from './readers/claude'
import { readClaudeFile } from './readers/claude'
import { readCodexFile } from './readers/codex'
import { readOpenCodeDatabase, readOpenCodeDatabaseIncremental, readOpenCodeJson } from './readers/opencode'
import type { ClaudeIncrementalRead, JsonlCheckpoint, OpenCodeIncrementalRead } from './readerContract'
import { OPENCODE_READER_VERSION } from './readerContract'

const DAY_MS = 86_400_000
/** Bounded file-level concurrency keeps disk queues short without starving. */
const FILE_CONCURRENCY = 8
/** Aggregated summaries are heavy; the renderer only switches between a few views. */
const SUMMARY_MEMO_LIMIT = 8
/** Quiet window that folds a burst of accepted cache changes into one shard write. */
const CACHE_WRITE_DEBOUNCE_MS = 100
type Reader = (file: string, cutoffMs?: number) => Promise<UsageRecord[]>

/** Merge incrementally appended rows into the retained 92-day cache window. */
function mergeIncremental(
  previous: readonly UsageRecord[],
  added: readonly UsageRecord[],
  cutoff: number
): UsageRecord[] {
  const merged = new Map<string, UsageRecord>()
  const anonymous: UsageRecord[] = []
  const absorb = (records: readonly UsageRecord[]) => {
    for (const record of records) {
      if (record.timestampMs < cutoff) continue
      if (record.dedupeKey === null) anonymous.push(record)
      else merged.set(record.dedupeKey, record)
    }
  }
  absorb(previous)
  absorb(added)
  return [...merged.values(), ...anonymous]
}

/**
 * Claude keeps the first copy's dimensions and the maximum of every numeric
 * field, so a re-read chunk can never lower a reported value. Last-write-wins
 * (the OpenCode delta rule) would be wrong here.
 */
function mergeClaudeCommitted(
  previous: readonly UsageRecord[],
  added: readonly UsageRecord[],
  cutoff: number
): UsageRecord[] {
  const merged = new Map<string, UsageRecord>()
  const anonymous: UsageRecord[] = []
  const absorb = (records: readonly UsageRecord[]) => {
    for (const record of records) {
      if (record.timestampMs < cutoff) continue
      if (record.dedupeKey === null) {
        anonymous.push(record)
        continue
      }
      const held = merged.get(record.dedupeKey)
      merged.set(record.dedupeKey, held ? mergeUsageCopies(held, record) : record)
    }
  }
  absorb(previous)
  absorb(added)
  return [...merged.values(), ...anonymous]
}

type OpenCodeIncremental = (
  file: string,
  cutoffMs: number,
  previous?: Record<string, number>,
  previousReaderVersion?: number
) => Promise<OpenCodeIncrementalRead>

const openCodeIncremental = readOpenCodeDatabaseIncremental as unknown as OpenCodeIncremental

type ClaudeIncremental = (file: string, checkpoint?: JsonlCheckpoint) => Promise<ClaudeIncrementalRead>

/**
 * The Claude reader owns byte-offset continuation. Until it ships, the plain
 * whole-file read still answers (no checkpoint, no provisional records).
 */
const claudeIncremental = (claudeReader as unknown as {
  readClaudeFileIncremental?: ClaudeIncremental
}).readClaudeFileIncremental

interface Candidate {
  path: string
  sqlite: boolean
  read?: Reader
  root: string
}

interface ScanRoot {
  key: string
  dir: string
  allowDirect: boolean
  /** `realpath` resolved a plain directory, so constructed child paths are canonical. */
  plain: boolean
  /** Enumeration met a symbolic link, so per-file `realpath` is still required. */
  linked: boolean
}

/** Staged read outcome for one candidate file. */
interface FreshRead {
  records: UsageRecord[]
  /** `delta`/`append` only when the reader proved safe continuation. */
  mode?: 'replace' | 'delta' | 'append'
  cursors?: Record<string, number>
  readerVersion?: number
  models?: [number, string | null][]
  checkpoint?: JsonlCheckpoint
  provisional?: UsageRecord[]
}

/** True when `child` sits strictly inside `parent`. */
function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  // `..foo` is a sibling name, not a parent step.
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * Fixed branch roots (`projects`, `storage/message`, `sessions`, …) are entered
 * directly by path, so `walk` never sees their own dirents. One lstat plus one
 * realpath per branch proves that path is not a junction or redirected ancestor;
 * otherwise the whole provider root falls back to per-file realpath. Traversal
 * itself is unchanged, matching the baseline that entered a linked directory.
 */
async function verifyBranch(root: ScanRoot, path: string): Promise<void> {
  if (path === root.dir) return
  try {
    const info = await lstat(path)
    if (!info.isDirectory() || info.isSymbolicLink() ||
      pathKey(await realpath(path)) !== pathKey(path)) {
      root.plain = false
    }
  } catch (error) {
    // A missing branch has nothing to redirect; other failures cannot be proven plain.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') root.plain = false
  }
}

async function* walk(
  dir: string,
  matches: (name: string) => boolean,
  stats: { errors: number },
  linked?: { linked: boolean },
  recursive = true
): AsyncGenerator<string> {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      // A reparse point (symlink/junction) is never traversed, and it makes the
      // whole root fall back to per-file realpath so nothing is assumed plain.
      if (entry.isSymbolicLink()) {
        if (linked) linked.linked = true
        continue
      }
      const path = join(dir, entry.name)
      if (entry.isFile() && matches(entry.name)) yield path
      if (recursive && entry.isDirectory()) yield* walk(path, matches, stats, linked, recursive)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') stats.errors++
  }
}

async function* filesFor(
  provider: UsageProviderKind, root: ScanRoot, stats: { errors: number }
): AsyncGenerator<Candidate> {
  const dir = root.dir
  const jsonl = (name: string) => name.toLowerCase().endsWith('.jsonl')
  switch (provider) {
    case 'antigravity': {
      let conversations = join(dir, 'conversations')
      if (root.allowDirect) {
        try {
          if (!(await stat(conversations)).isDirectory()) conversations = dir
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') conversations = dir
        }
      }
      await verifyBranch(root, conversations)
      for await (const path of walk(conversations, name => name.toLowerCase().endsWith('.db'), stats, root)) {
        yield { path, sqlite: true, root: root.key }
      }
      return
    }
    case 'opencode':
      for await (const path of walk(dir, name => /^opencode(?:-[\w-]+)?\.db$/i.test(name), stats, root, false)) {
        yield { path, sqlite: true, read: readOpenCodeDatabase, root: root.key }
      }
      await verifyBranch(root, join(dir, 'storage', 'message'))
      for await (const path of walk(join(dir, 'storage', 'message'), name => name.toLowerCase().endsWith('.json'), stats, root)) {
        yield { path, sqlite: false, read: readOpenCodeJson, root: root.key }
      }
      return
    case 'codex':
      for (const subDir of ['sessions', 'archived_sessions']) {
        await verifyBranch(root, join(dir, subDir))
        for await (const path of walk(join(dir, subDir), jsonl, stats, root)) yield { path, sqlite: false, read: readCodexFile, root: root.key }
      }
      return
    case 'claude':
      await verifyBranch(root, join(dir, 'projects'))
      for await (const path of walk(join(dir, 'projects'), jsonl, stats, root)) yield { path, sqlite: false, read: readClaudeFile, root: root.key }
  }
}

/** Run `run` over `items` with at most `limit` in flight, preserving result order. */
async function boundedMap<T, R>(
  items: readonly T[], limit: number, run: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++
      if (index >= items.length) return
      results[index] = await run(items[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

type Accounts = Awaited<ReturnType<typeof discoverAccounts>>
type ModelInventory = Required<Pick<UsageSummary, 'seenModels' | 'unpricedModels' | 'seenModelTokens'>>

/** A provider's computed query view and the inputs it was computed from. */
interface ProviderView {
  signature: string
  records: UsageRecord[]
  /** Timestamp at which the earliest retained record crosses the 92-day window. */
  nextExpiryAt: number
}

interface SummaryMemo {
  queryKey: string
  revisions: string
  rates: RateTable
  overrides: PriceOverrides
  userRates: RateTable
  buckets: UsageSummary['buckets']
  modelPrices: UsageSummary['modelPrices']
  inventory: ModelInventory
  distinct: Map<UsageProviderKind, number>
}

/** Cache-expiry cleanup is batched per day, so it may keep under one extra day. */
function trimEntry(entry: ScanCacheEntry, cutoff: number, seen: boolean): ScanCacheEntry | undefined {
  const records = entry.records.filter(record => record.timestampMs >= cutoff)
  const provisional = entry.provisional?.filter(record => record.timestampMs >= cutoff)
  const changed = records.length !== entry.records.length ||
    (entry.provisional !== undefined && provisional!.length !== entry.provisional.length)
  if (!changed) return entry
  // An entry for a still-present file must stay so its fingerprint keeps skipping it.
  if (!records.length && !provisional?.length && !seen) return undefined
  const next: ScanCacheEntry = { ...entry, records }
  if (entry.provisional !== undefined) {
    if (provisional?.length) next.provisional = provisional
    else delete next.provisional
  }
  return next
}

function viewExpiryAt(records: readonly UsageRecord[]): number {
  let earliest = Infinity
  for (const record of records) if (record.timestampMs < earliest) earliest = record.timestampMs
  return earliest === Infinity ? Infinity : earliest + 92 * DAY_MS
}

function viewSignature(provider: UsageProviderKind, contributions: readonly { key: string; entry: ScanCacheEntry }[]): string {
  const parts: string[] = [provider]
  for (const { key, entry } of contributions) {
    parts.push([
      key, entry.root, entry.fingerprint, entry.readerVersion ?? '',
      entry.checkpoint?.byteOffset ?? '', entry.checkpoint?.identity ?? '',
      entry.models?.length ?? -1,
    ].join('\u0000'))
  }
  return parts.join('\u0001')
}

function buildProviderView(
  provider: UsageProviderKind,
  contributions: readonly { key: string; entry: ScanCacheEntry }[],
  cutoff: number,
  signature: string
): ProviderView {
  const anonymous: UsageRecord[] = []
  const deduped = new Map<string, UsageRecord>()
  const raw: UsageRecord[] = []
  const models: [number, string | null][] = []
  const add = (entry: ScanCacheEntry) => {
    if (provider === 'antigravity') {
      for (const pair of entry.models ?? []) models.push(pair)
      for (const record of entry.records) raw.push(record)
      return
    }
    const absorb = (record: UsageRecord) => {
      if (record.timestampMs < cutoff) return
      if (record.dedupeKey === null) {
        anonymous.push(record)
        return
      }
      const held = deduped.get(record.dedupeKey)
      deduped.set(record.dedupeKey, held ? mergeUsageCopies(held, record) : record)
    }
    for (const record of entry.records) absorb(record)
    // A Claude provisional tail is a queryable record until its line commits.
    if (entry.provisional) for (const record of entry.provisional) absorb(record)
  }
  for (const { entry } of contributions) add(entry)
  for (const record of deduped.values()) anonymous.push(record)
  const records = provider === 'antigravity'
    ? mergeAntigravityRecords(raw, cutoff, models)
    : anonymous
  return { signature, records, nextExpiryAt: viewExpiryAt(records) }
}

/** Time-only advance: trim the merged view, never rebuild the identity union-find. */
function pruneProviderView(view: ProviderView, cutoff: number): ProviderView {
  const records = view.records.filter(record => record.timestampMs >= cutoff)
  if (records.length === view.records.length) return view
  return { signature: view.signature, records, nextExpiryAt: viewExpiryAt(records) }
}

function applyFreshRead(
  provider: UsageProviderKind,
  file: Candidate,
  current: ScanCacheEntry | undefined,
  fingerprint: string,
  read: FreshRead,
  cutoff: number
): ScanCacheEntry {
  if (provider === 'antigravity') {
    return {
      provider, root: file.root, fingerprint, records: read.records,
      ...(read.models === undefined ? {} : { models: read.models }),
    }
  }
  if (provider === 'claude') {
    // A whole-file re-read replaces the cache entry; an append extends committed
    // records with max-per-field semantics and replaces the provisional tail.
    const committed = read.mode === 'append' && current !== undefined
      ? mergeClaudeCommitted(current.records, read.records, cutoff)
      : read.records.filter(record => record.timestampMs >= cutoff)
    const provisional = (read.provisional ?? []).filter(record => record.timestampMs >= cutoff)
    return {
      provider, root: file.root, fingerprint, records: committed,
      ...(read.checkpoint === undefined ? {} : { checkpoint: read.checkpoint }),
      ...(provisional.length ? { provisional } : {}),
    }
  }
  if (provider === 'opencode' && file.sqlite) {
    const retained = read.mode === 'delta' && current !== undefined
      ? mergeIncremental(current.records, read.records, cutoff)
      : read.records.filter(record => record.timestampMs >= cutoff)
    return {
      provider, root: file.root, fingerprint, records: retained,
      readerVersion: read.readerVersion ?? OPENCODE_READER_VERSION,
      ...(read.cursors === undefined ? {} : { cursors: read.cursors }),
    }
  }
  return {
    provider, root: file.root, fingerprint,
    records: read.records.filter(record => record.timestampMs >= cutoff),
  }
}

async function readOpenCodeFresh(
  file: string, cutoff: number, held: ScanCacheEntry | undefined
): Promise<FreshRead> {
  const read = await openCodeIncremental(file, cutoff, held?.cursors, held?.readerVersion)
  if (read.mode === 'replace' || read.mode === 'delta') {
    return { ...read, readerVersion: read.readerVersion ?? OPENCODE_READER_VERSION }
  }
  // A reader without the explicit contract cannot tell a whole-DB pass from an
  // appended one. Re-read instead of guessing: an accidental full read unioned
  // with stale rows resurrects fork-evicted or deleted usage.
  return {
    mode: 'replace',
    records: await readOpenCodeDatabase(file, cutoff),
    readerVersion: OPENCODE_READER_VERSION,
  }
}

async function readClaudeFresh(
  file: string, held: ScanCacheEntry | undefined
): Promise<FreshRead> {
  if (claudeIncremental) return claudeIncremental(file, held?.checkpoint)
  return { mode: 'replace', records: await readClaudeFile(file) }
}

async function readCandidate(
  provider: UsageProviderKind,
  file: Candidate,
  canonical: string,
  cutoff: number,
  held: ScanCacheEntry | undefined
): Promise<FreshRead> {
  if (provider === 'opencode' && file.sqlite) return readOpenCodeFresh(canonical, cutoff, held)
  if (provider === 'claude') return readClaudeFresh(canonical, held)
  if (file.read) return { records: await file.read(canonical, cutoff) }
  const scan = await scanAntigravityDatabase(canonical)
  return { records: scan.records, models: scan.models }
}

export interface UsageServiceOptions {
  userData: string
  bundledSnapshot: string
  home?: string
  env?: NodeJS.ProcessEnv
  now?: () => number
  /** Background shard-write quiet window in ms; defaults to CACHE_WRITE_DEBOUNCE_MS. */
  writeDebounceMs?: number
}

/**
 * The whole retained window, not the request window: the price overrides dialog
 * needs every model that appeared in the last 92 days and which of them still
 * bills as unpriced. Resolution is the exact billing lookup, once per
 * provider/model pair, so channel fallbacks and user overrides count too.
 */
function modelInventory(
  byProvider: ReadonlyMap<UsageProviderKind, readonly UsageRecord[]>,
  pricing: PricingResult,
  overrides: PriceOverrides,
  opencodePricing: OpenCodePriceTables
): ModelInventory {
  const seen = new Map<string, number>()
  const unpriced = new Set<string>()
  // One representative per provider/model pair: a rateModel-carrying copy when
  // available, plus whether any copy reported a real (non-zero) total.
  const groups = new Map<string, { model: string; probe: UsageRecord; hasNonZeroReport: boolean }>()
  const context = {
    overrides: createOverrideRateTable(overrides),
    opencodeUserRates: opencodePricing.userRates,
  }
  for (const provider of providers) {
    for (const record of byProvider.get(provider) ?? []) {
      const model = normalizeModelId(provider, record.model)
      seen.set(model, (seen.get(model) ?? 0) + totalTokens(record.totals))
      const key = `${provider}\u0000${model}`
      const nonZero = record.reportedCostUsd !== 0
      const group = groups.get(key)
      if (!group) {
        groups.set(key, { model, probe: record, hasNonZeroReport: nonZero })
        continue
      }
      if (group.probe.rateModel === undefined && record.rateModel !== undefined) group.probe = record
      if (nonZero) group.hasNonZeroReport = true
    }
  }
  for (const { model, probe, hasNonZeroReport } of groups.values()) {
    if (hasEffectiveRate(pricing.rates, { ...probe, model }, context)) continue
    // A duplicate that reported an explicit $0 is a free provider report, but it
    // must not hide another copy of the same model that has no rate and no zero.
    if (hasNonZeroReport) unpriced.add(model)
  }
  return {
    seenModels: [...seen.keys()].sort(),
    unpricedModels: [...unpriced].sort(),
    seenModelTokens: Object.fromEntries(seen),
  }
}

/**
 * Memoized `modelInventory`: switching 24h/7d/30d/90d and opening day details
 * reuse the same snapshot, config and OpenCode rate identity. The key is the
 * stable provider data revision plus the price object identities, so a refreshed
 * Map instance with unchanged inputs no longer misses.
 */
export function createModelInventoryCache() {
  let memo: {
    revisions: string
    rates: RateTable
    overrides: PriceOverrides
    userRates: RateTable
    value: ModelInventory
  } | undefined
  return {
    get(
      byProvider: ReadonlyMap<UsageProviderKind, readonly UsageRecord[]>,
      pricing: PricingResult,
      overrides: PriceOverrides,
      opencodePricing: OpenCodePriceTables,
      revisions: string
    ): ModelInventory {
      if (memo && memo.revisions === revisions && memo.rates === pricing.rates &&
        memo.overrides === overrides && memo.userRates === opencodePricing.userRates) return memo.value
      const value = modelInventory(byProvider, pricing, overrides, opencodePricing)
      memo = { revisions, rates: pricing.rates, overrides, userRates: opencodePricing.userRates, value }
      return value
    },
  }
}

export function createUsageService({ userData, bundledSnapshot, home, env, now = Date.now, writeDebounceMs }: UsageServiceOptions) {
  const debounceMs = typeof writeDebounceMs === 'number' && Number.isFinite(writeDebounceMs) && writeDebounceMs >= 0
    ? writeDebounceMs
    : CACHE_WRITE_DEBOUNCE_MS
  interface ScanResult {
    byProvider: Map<UsageProviderKind, UsageRecord[]>
    sources: UsageSource[]
    pricing: PricingResult
    readAt: string
    elapsed: number
    /**
     * Provider-data revision signature this exact result was accepted with.
     * Bound at acceptance, never read from the live counters later: a scan that
     * commits while a summary awaits config must not lend its revision to older
     * records, or the memo would serve stale buckets under a newer key.
     */
    revisions: string
  }
  /** A scan result plus the staged provider cache slices it would commit. */
  interface ScanOutput {
    result: ScanResult
    staged: Map<UsageProviderKind, Map<string, ScanCacheEntry>>
    views: Map<UsageProviderKind, ProviderView>
    /** Per-provider expiry-pass day to record only when the slice is accepted. */
    trimDays: Map<UsageProviderKind, number>
  }

  let snapshot: ScanResult | undefined
  let fullScan: Promise<ScanResult> | undefined
  const providerScans = new Map<UsageProviderKind, Promise<ScanOutput>>()
  // Incremented when a provider scan starts; a full scan preserves providers
  // whose local refresh started after it did.
  const providerEpoch = new Map<UsageProviderKind, number>()
  const providerApplied = new Map<UsageProviderKind, number>()
  let scanSequence = 0
  let lastFullApplied = 0
  const inventoryCache = createModelInventoryCache()

  // Accepted provider query views and their data revisions. A revision changes
  // only when the view's records array changes, so an unchanged refresh reuses
  // both the records and every aggregation keyed on them.
  const providerViews = new Map<UsageProviderKind, ProviderView>()
  const providerRevisions = new Map<UsageProviderKind, number>()
  const lastTrimDay = new Map<UsageProviderKind, number>()
  const summaryMemo: SummaryMemo[] = []
  let overridesMemo: { json: string; value: PriceOverrides } | undefined

  /**
   * Shards live in memory for the whole worker lifetime. `cacheInit` is a
   * single shared promise so concurrent first requests read the disk once.
   * The legacy split is deferred so a cold summary never waits on serializing
   * the old monolith.
   */
  let providerCaches: Map<UsageProviderKind, Map<string, ScanCacheEntry>> | undefined
  let cacheInit: Promise<void> | undefined
  let pendingLegacyMigration: ((latest: Map<string, ScanCacheEntry>) => Promise<void>) | undefined
  let migrationReady = false
  function ensureProviderCaches(): Promise<void> {
    cacheInit ??= readScanCache(userData, {
      deferMigration: (migrate) => { pendingLegacyMigration = migrate },
    }).then((flat) => {
      const caches = new Map<UsageProviderKind, Map<string, ScanCacheEntry>>()
      for (const provider of providers) caches.set(provider, new Map())
      for (const [key, entry] of flat) caches.get(entry.provider)?.set(key, entry)
      providerCaches = caches
    })
    return cacheInit
  }
  function cacheFor(provider: UsageProviderKind): Map<string, ScanCacheEntry> {
    return providerCaches?.get(provider) ?? new Map()
  }
  function flattenProviderCaches(): Map<string, ScanCacheEntry> {
    const flat = new Map<string, ScanCacheEntry>()
    for (const provider of providers) {
      for (const [key, entry] of cacheFor(provider)) flat.set(key, entry)
    }
    return flat
  }

  // Per-provider background writes: serialized, coalesced, and started a short
  // quiet window after the last accepted real change so a burst becomes one
  // write. An explicit drain cancels the window and flushes immediately.
  let cacheWrites: Promise<void> = Promise.resolve()
  const dirtyProviders = new Set<UsageProviderKind>()
  const queuedProviders = new Set<UsageProviderKind>()
  /** Shards whose last write failed; only a drain retries them, so no hot loop. */
  const failedProviders = new Set<UsageProviderKind>()
  let activeSummaries = 0
  let drainTimer: ReturnType<typeof setTimeout> | undefined
  /**
   * Promises a drain must await: request handlers (and their scans), warmups and
   * preset loads. Idle drain resolves only after this set is empty.
   */
  const inflight = new Set<Promise<unknown>>()
  function track<T>(work: Promise<T>): Promise<T> {
    inflight.add(work)
    void work.then(() => inflight.delete(work), () => inflight.delete(work))
    return work
  }

  function drainCacheWrites(): void {
    if (migrationReady && pendingLegacyMigration) {
      migrationReady = false
      const migrate = pendingLegacyMigration
      pendingLegacyMigration = undefined
      const run = () => migrate(flattenProviderCaches())
      cacheWrites = cacheWrites.then(run, run).catch(() => {
        console.warn('T3-like UsageBoard: unable to migrate scan cache')
        pendingLegacyMigration ??= migrate
        migrationReady = true
      })
    }
    for (const provider of providers) {
      if (!dirtyProviders.has(provider) || queuedProviders.has(provider) || failedProviders.has(provider)) continue
      queuedProviders.add(provider)
      const task = () => {
        // Consume at task start, not enqueue: mutations queued behind another
        // write fold into this one; mutations during it schedule one follow-up.
        dirtyProviders.delete(provider)
        return writeProviderScanCache(userData, cacheFor(provider), provider).then(
          () => { failedProviders.delete(provider) },
          (error) => {
            // A mutation accepted while this write was in flight sets `dirty`
            // again. That newer work must not be parked behind the failed
            // marker: its already scheduled window writes the current cache.
            // Without newer work, keep the shard for one explicit-drain retry
            // instead of spinning a hot loop.
            if (!dirtyProviders.has(provider)) {
              failedProviders.add(provider)
              dirtyProviders.add(provider)
            }
            throw error
          }
        )
      }
      cacheWrites = cacheWrites
        .then(task, task)
        .catch(() => { console.warn('T3-like UsageBoard: unable to save scan cache') })
        .finally(() => {
          queuedProviders.delete(provider)
          if (dirtyProviders.has(provider) && !failedProviders.has(provider)) requestDrain()
        })
    }
  }

  function cancelDrainTimer(): void {
    if (drainTimer !== undefined) {
      clearTimeout(drainTimer)
      drainTimer = undefined
    }
  }

  function hasPendingWrites(): boolean {
    return providers.some(provider =>
      dirtyProviders.has(provider) && !failedProviders.has(provider)) ||
      (migrationReady && pendingLegacyMigration !== undefined)
  }

  /**
   * Schedule the quiet window. `restart` is used only for accepted real cache
   * mutations: each one cancels the old deadline immediately (even while a
   * summary is active) and the summary's finally arms a full new window, so a
   * burst collapses into a single shard write carrying the newest data.
   */
  function scheduleDrain(restart: boolean): void {
    if (restart) cancelDrainTimer()
    if (activeSummaries > 0) return
    if (!hasPendingWrites()) {
      cancelDrainTimer()
      return
    }
    if (drainTimer !== undefined && !restart) return
    cancelDrainTimer()
    const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
      if (drainTimer === timer) drainTimer = undefined
      if (activeSummaries > 0 || !hasPendingWrites()) return
      drainCacheWrites()
    }, debounceMs)
    // Never hold the worker/app alive for a write an explicit drain will flush.
    ;(timer as { unref?: () => void }).unref?.()
    drainTimer = timer
  }

  /**
   * Driven by getSummary's finally and warmup completion, never by scan
   * acceptance: a shared summary may still be awaiting config/pricing.
   */
  function requestDrain(): void {
    scheduleDrain(false)
  }

  function markProviderDirty(provider: UsageProviderKind): void {
    // New real data revives a shard a failed write had parked. A zero-change
    // refresh never reaches this point, so the bounded-failure parking still
    // prevents a no-op retry loop.
    failedProviders.delete(provider)
    dirtyProviders.add(provider)
    scheduleDrain(true)
  }

  /**
   * Start the deferred writer and wait for the whole chain. A task consumes its
   * `dirty` flag (and the migration clears its handle) before the disk work
   * finishes, so the chain itself is the only reliable completion signal.
   */
  async function persistWrites(): Promise<void> {
    // An explicit drain flushes now instead of waiting out the quiet window.
    cancelDrainTimer()
    // A shard whose write failed is still dirty. Clearing the marker hands it
    // back to the serialized writer for exactly one more attempt: writing it
    // directly could race a task that is already queued for the same shard.
    failedProviders.clear()
    if (dirtyProviders.size || (migrationReady && pendingLegacyMigration)) drainCacheWrites()
    await cacheWrites
    if (!hasPendingWrites()) cancelDrainTimer()
  }

  /**
   * Settle everything the idle drain must not lose: in-flight requests and
   * their scans, the queued shard write-backs, the deferred legacy split and a
   * models.dev refresh/write-back. Rejects instead of resolving early when the
   * disk cannot finish, so the main process keeps the worker for another cycle
   * and never certifies a lost write. Retries are bounded to one per drain.
   */
  async function drain(): Promise<void> {
    let retries = 0
    for (let pass = 0; pass < 100; pass++) {
      if (inflight.size) {
        await Promise.allSettled([...inflight])
        continue
      }
      await persistWrites()
      let catalogSaved = true
      try {
        await flushModelsDevSnapshot(userData)
      } catch {
        catalogSaved = false
      }
      if (failedProviders.size || (migrationReady && pendingLegacyMigration) || !catalogSaved) {
        if (retries++ >= 1) throw new Error('Usage scanner could not save its cache')
        continue
      }
      if (!inflight.size && !dirtyProviders.size && !queuedProviders.size &&
          !(migrationReady && pendingLegacyMigration)) {
        cancelDrainTimer()
        return
      }
    }
    throw new Error('Usage scanner is still writing')
  }

  function publishLegacyMigration(): void {
    if (pendingLegacyMigration) {
      migrationReady = true
      scheduleDrain(true)
    }
  }

  function acceptProviderView(provider: UsageProviderKind, view: ProviderView): void {
    const previous = providerViews.get(provider)
    providerViews.set(provider, view)
    // Same array means the view was reused verbatim: no data, no revision bump.
    if (previous?.records !== view.records) {
      providerRevisions.set(provider, (providerRevisions.get(provider) ?? 0) + 1)
    }
  }

  function revisionKey(): string {
    return providers.map(provider => `${provider}:${providerRevisions.get(provider) ?? 0}`).join(',')
  }

  function stableOverrides(overrides: PriceOverrides): PriceOverrides {
    const json = JSON.stringify(overrides)
    if (overridesMemo?.json === json) return overridesMemo.value
    overridesMemo = { json, value: overrides }
    return overrides
  }

  function queryFingerprint(query: UsageSummaryInput): string {
    return JSON.stringify([
      query.timeZone, query.sinceDay, query.untilDay,
      query.resolution ?? null, query.sinceTime ?? null, query.untilTime ?? null,
    ])
  }

  function takeSummaryMemo(
    queryKey: string, revisions: string, rates: RateTable,
    overrides: PriceOverrides, userRates: RateTable
  ): SummaryMemo | undefined {
    for (let index = 0; index < summaryMemo.length; index++) {
      const item = summaryMemo[index]
      if (item.queryKey !== queryKey || item.revisions !== revisions ||
        item.rates !== rates || item.overrides !== overrides || item.userRates !== userRates) continue
      summaryMemo.splice(index, 1)
      summaryMemo.push(item)
      return item
    }
    return undefined
  }

  function storeSummaryMemo(item: SummaryMemo): void {
    summaryMemo.push(item)
    if (summaryMemo.length > SUMMARY_MEMO_LIMIT) summaryMemo.shift()
  }

  interface ScannedProvider {
    provider: UsageProviderKind
    view: ProviderView
    source: UsageSource
    cache: Map<string, ScanCacheEntry>
    /** Expiry-pass day this slice ran for; recorded only when the slice is accepted. */
    trimDay: number
  }

  /** Scan one provider: enumerate, then fingerprint/parse in a bounded pool, then merge in file order. */
  async function scanProvider(
    provider: UsageProviderKind, accounts: Accounts, cutoff: number, nowMs: number
  ): Promise<ScannedProvider> {
    // Stage a shallow copy: the authoritative map is only replaced at acceptance.
    const cache = new Map(cacheFor(provider))
    const roots = new Map<string, ScanRoot>()
    for (const account of accounts) {
      if ((account.origin === 'manual' && !account.enabled) || account.provider !== provider || !account.dataDir) continue
      const original = account.dataDir
      let dir = original
      let plain = false
      try {
        // Trust requires the configured path to already be the normalized real
        // path: a linked ancestor or drive redirect changes it lexically.
        const info = await lstat(original)
        dir = await realpath(original)
        plain = info.isDirectory() && !info.isSymbolicLink() &&
          pathKey(original) === pathKey(dir)
      } catch {
        /* Missing or unreadable root: keep the configured path and verify per file. */
      }
      const key = pathKey(dir)
      const held = roots.get(key)
      if (held) {
        held.allowDirect = held.allowDirect || account.origin === 'manual'
        // Any account reaching this canonical root through a link downgrades it,
        // even when the first account was plain.
        held.plain = held.plain && plain
      } else {
        roots.set(key, { key, dir, allowDirect: account.origin === 'manual', plain, linked: false })
      }
    }
    // Overlapping roots would map one physical file to two constructed paths.
    const rootList = [...roots.values()]
    for (let a = 0; a < rootList.length; a++) {
      for (let b = a + 1; b < rootList.length; b++) {
        if (inside(rootList[a].dir, rootList[b].dir) || inside(rootList[b].dir, rootList[a].dir)) {
          rootList[a].plain = false
          rootList[b].plain = false
        }
      }
    }
    const stats = { errors: 0 }
    const seen = new Set<string>()
    let scannedFiles = 0
    let skippedFiles = 0
    let mutated = false

    const candidates: Candidate[] = []
    for (const root of roots.values()) {
      for await (const file of filesFor(provider, root, stats)) candidates.push(file)
    }
    // A plain, link-free root already yields canonical paths; only unverifiable
    // trees pay for one realpath per file.
    const resolved = await boundedMap(candidates, FILE_CONCURRENCY, async (file) => {
      const root = roots.get(file.root)
      if (root?.plain && !root.linked) return { file, canonical: file.path }
      return { file, canonical: await realpath(file.path).catch(() => file.path) }
    })
    const files: { file: Candidate; canonical: string; key: string }[] = []
    for (const { file, canonical } of resolved) {
      const key = `${provider}:${pathKey(canonical)}`
      if (seen.has(key)) continue
      seen.add(key)
      files.push({ file, canonical, key })
    }

    type Prepared =
      | { kind: 'skip'; entry: ScanCacheEntry }
      | { kind: 'fresh'; fingerprint: string; read: FreshRead }
      // Vanished between enumeration and read: an auto-pruned file, not a failure.
      | { kind: 'deleted' }
      | { kind: 'error' }
    const prepared = await boundedMap(files, FILE_CONCURRENCY, async ({ file, canonical, key }): Promise<Prepared> => {
      const held = cache.get(key)
      try {
        // Fingerprint before reading: a database that changes mid-scan must be
        // verified again next round instead of certifying the newer state.
        const fingerprint = await fileFingerprint(canonical, file.sqlite)
        const staleReader = provider === 'opencode' && file.sqlite && held !== undefined &&
          held.readerVersion !== OPENCODE_READER_VERSION
        if (held?.fingerprint === fingerprint && held.root === file.root && !staleReader) {
          return { kind: 'skip', entry: held }
        }
        return { kind: 'fresh', fingerprint, read: await readCandidate(provider, file, canonical, cutoff, held) }
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ENOENT'
          ? { kind: 'deleted' }
          : { kind: 'error' }
      }
    })

    // Apply in file order so dedupeKey and antigravityModels merging match a serial scan.
    for (let index = 0; index < files.length; index++) {
      const { file, key } = files[index]
      const outcome = prepared[index]
      if (outcome.kind === 'skip') {
        skippedFiles++
        continue
      }
      if (outcome.kind === 'deleted') continue
      if (outcome.kind === 'error') {
        stats.errors++
        continue
      }
      const current = cache.get(key)
      // Another pass may have stored the same fingerprint while this one ran.
      const staleReader = provider === 'opencode' && file.sqlite && current !== undefined &&
        current.readerVersion !== OPENCODE_READER_VERSION
      if (current?.fingerprint === outcome.fingerprint && current.root === file.root && !staleReader) {
        skippedFiles++
        continue
      }
      cache.set(key, applyFreshRead(provider, file, current, outcome.fingerprint, outcome.read, cutoff))
      scannedFiles++
      mutated = true
    }

    // Expired rows leave the disk shard once a day (or when the scan itself
    // changed something), so a rolling cutoff never rewrites a 41 MB shard.
    // Antigravity raw rows are never dropped by time while their DB is present:
    // old candidates still bridge identities for newer copies.
    const trimDay = Math.floor(nowMs / DAY_MS)
    if (mutated || lastTrimDay.get(provider) !== trimDay) {
      const trimCutoff = trimDay * DAY_MS - 92 * DAY_MS
      for (const [key, held] of cache) {
        if (provider === 'antigravity') {
          if (seen.has(key)) continue
          const retained = held.records.filter(record => record.timestampMs >= cutoff)
          if (!retained.length) {
            cache.delete(key)
            continue
          }
          if (retained.length !== held.records.length) cache.set(key, { ...held, records: retained })
          continue
        }
        const trimmed = trimEntry(held, trimCutoff, seen.has(key))
        if (trimmed === undefined) cache.delete(key)
        else if (trimmed !== held) cache.set(key, trimmed)
      }
    }

    // Auto-pruned transcript files still contribute until the retention cutoff.
    // Disabled or removed data sources no longer contribute from the cache.
    const contributions: { key: string; entry: ScanCacheEntry }[] = []
    for (const { key } of files) {
      const entry = cache.get(key)
      if (entry) contributions.push({ key, entry })
    }
    for (const [key, entry] of cache) {
      if (seen.has(key) || !roots.has(entry.root)) continue
      contributions.push({ key, entry })
    }
    const signature = viewSignature(provider, contributions)
    const existing = providerViews.get(provider)
    let view: ProviderView
    if (existing && existing.signature === signature) {
      view = nowMs >= existing.nextExpiryAt ? pruneProviderView(existing, cutoff) : existing
    } else {
      view = buildProviderView(provider, contributions, cutoff, signature)
    }

    return {
      provider, view, cache, trimDay,
      source: {
        provider, scannedFiles, skippedFiles, distinctSessions: 0,
        // `ok` means this pass read what it enumerated without errors. Files
        // that vanished are not an error: their retained rows keep contributing
        // until the 92-day cutoff, exactly as before. A failed read is `partial`
        // when any rows survive (old entry kept, source not certified fresh) and
        // `failed` when nothing does.
        status: stats.errors ? (scannedFiles || skippedFiles || view.records.length ? 'partial' : 'failed')
          : scannedFiles || skippedFiles || view.records.length ? 'ok' : 'missing',
      },
    }
  }

  async function scan(onlyProvider?: UsageProviderKind): Promise<ScanOutput> {
    const started = performance.now()
    const nowMs = now()
    const readAt = new Date(nowMs).toISOString()
    const cutoff = nowMs - 92 * DAY_MS
    const previous = onlyProvider ? snapshot : undefined
    const [, config, pricing] = await Promise.all([
      ensureProviderCaches(), readConfig(userData), loadPricing(userData, bundledSnapshot)
    ])
    const accounts = await discoverAccounts(config, { home, env })
    // Four providers scan in parallel; assembly below restores canonical order.
    const targets = onlyProvider ? [onlyProvider] : [...providers]
    const scanned = await Promise.all(targets.map(provider => scanProvider(provider, accounts, cutoff, nowMs)))
    const results = new Map(scanned.map(result => [result.provider, result]))
    const byProvider = new Map<UsageProviderKind, UsageRecord[]>()
    const sources: UsageSource[] = []
    const staged = new Map<UsageProviderKind, Map<string, ScanCacheEntry>>()
    const views = new Map<UsageProviderKind, ProviderView>()
    const trimDays = new Map<UsageProviderKind, number>()
    for (const provider of providers) {
      if (previous && provider !== onlyProvider) {
        byProvider.set(provider, previous.byProvider.get(provider) ?? [])
        const held = previous.sources.find(source => source.provider === provider)
        if (held) sources.push(held)
        continue
      }
      const result = results.get(provider)
      if (!result) continue
      byProvider.set(provider, result.view.records)
      sources.push(result.source)
      staged.set(provider, result.cache)
      views.set(provider, result.view)
      trimDays.set(provider, result.trimDay)
    }
    return {
      result: {
        byProvider, sources, pricing, readAt, elapsed: Math.round(performance.now() - started),
        // Bound to this result at acceptance; never re-read from live counters.
        revisions: '',
      },
      staged, views, trimDays,
    }
  }

  function sameCheckpoint(a: JsonlCheckpoint | undefined, b: JsonlCheckpoint | undefined): boolean {
    return a === b || (a !== undefined && b !== undefined &&
      a.version === b.version && a.byteOffset === b.byteOffset && a.size === b.size &&
      a.identity === b.identity && a.tailHash === b.tailHash)
  }

  function sameEntry(a: ScanCacheEntry | undefined, b: ScanCacheEntry | undefined): boolean {
    return a === b || (a !== undefined && b !== undefined &&
      a.provider === b.provider && a.root === b.root && a.fingerprint === b.fingerprint &&
      a.models === b.models && a.cursors === b.cursors && a.records === b.records &&
      a.readerVersion === b.readerVersion && sameCheckpoint(a.checkpoint, b.checkpoint) &&
      a.provisional === b.provisional)
  }

  function sameProviderCache(a: Map<string, ScanCacheEntry>, b: Map<string, ScanCacheEntry>): boolean {
    if (a === b) return true
    if (a.size !== b.size) return false
    for (const [key, entry] of a) if (!sameEntry(entry, b.get(key))) return false
    return true
  }

  /** Replace a provider slice only at the scan's acceptance point. */
  function commitProviderCache(provider: UsageProviderKind, staged: Map<string, ScanCacheEntry>): void {
    if (!providerCaches) return
    if (sameProviderCache(cacheFor(provider), staged)) return
    providerCaches.set(provider, staged)
    markProviderDirty(provider)
  }

  function mergeProviderResult(result: ScanResult, provider: UsageProviderKind): ScanResult {
    const current = snapshot
    if (!current) return result
    const byProvider = new Map(current.byProvider)
    byProvider.set(provider, result.byProvider.get(provider) ?? [])
    const sources = [...current.sources]
    const replacement = result.sources.find((source) => source.provider === provider)
    if (replacement) {
      const index = sources.findIndex((source) => source.provider === provider)
      if (index >= 0) sources[index] = replacement
      else sources.push(replacement)
    }
    return {
      ...current, byProvider, sources,
      pricing: result.pricing, readAt: result.readAt, elapsed: result.elapsed,
    }
  }

  /** A local refresh never waits for a background full scan. */
  async function refreshProviderSnapshot(provider: UsageProviderKind): Promise<ScanResult> {
    if (!snapshot) return refreshAll()
    const start = ++scanSequence
    const epoch = (providerEpoch.get(provider) ?? 0) + 1
    providerEpoch.set(provider, epoch)
    const task = scan(provider)
    providerScans.set(provider, task)
    let output: ScanOutput
    try {
      output = await task
    } finally {
      if (providerScans.get(provider) === task) providerScans.delete(provider)
    }
    // A full scan that started later and already applied is newer.
    if (lastFullApplied > start) return snapshot ?? output.result
    if ((providerEpoch.get(provider) ?? 0) !== epoch) return snapshot ?? output.result
    // Commit cache and snapshot together; a stale scan never reaches this point.
    publishLegacyMigration()
    const merged = mergeProviderResult(output.result, provider)
    const staged = output.staged.get(provider)
    if (staged) commitProviderCache(provider, staged)
    const view = output.views.get(provider)
    if (view) acceptProviderView(provider, view)
    const trimDay = output.trimDays.get(provider)
    if (trimDay !== undefined) lastTrimDay.set(provider, trimDay)
    // Bind the revision signature to exactly the data accepted above.
    snapshot = { ...merged, revisions: revisionKey() }
    providerApplied.set(provider, epoch)
    return snapshot
  }

  async function refreshAllNow(): Promise<ScanResult> {
    const start = ++scanSequence
    const startEpoch = new Map(providerEpoch)
    const output = await scan()
    const result = output.result
    const started = providers.filter(provider =>
      (providerEpoch.get(provider) ?? 0) > (startEpoch.get(provider) ?? 0))
    if (started.length) {
      // Wait for local scans that were already newer than this full pass.
      await Promise.all(started.map(provider => providerScans.get(provider)?.catch(() => undefined)))
    }
    // Only a scan that actually merged is newer; a failed one leaves the full result.
    const newer = providers.filter(provider =>
      (providerApplied.get(provider) ?? 0) > (startEpoch.get(provider) ?? 0))
    lastFullApplied = start
    let merged = result
    if (snapshot) {
      // Preserve any provider whose local scan began after this full pass.
      const byProvider = new Map(result.byProvider)
      const sources = [...result.sources]
      for (const provider of newer) {
        if (snapshot.byProvider.has(provider)) byProvider.set(provider, snapshot.byProvider.get(provider)!)
        const source = snapshot.sources.find((entry) => entry.provider === provider)
        if (source) {
          const index = sources.findIndex((entry) => entry.provider === provider)
          if (index >= 0) sources[index] = source
          else sources.push(source)
        }
      }
      merged = { ...result, byProvider, sources }
    }
    publishLegacyMigration()
    // Newer local providers already committed their own cache and view.
    for (const provider of providers) {
      if (newer.includes(provider)) continue
      const staged = output.staged.get(provider)
      if (staged) commitProviderCache(provider, staged)
      const view = output.views.get(provider)
      if (view) acceptProviderView(provider, view)
      const trimDay = output.trimDays.get(provider)
      if (trimDay !== undefined) lastTrimDay.set(provider, trimDay)
    }
    // One immutable signature for this accepted snapshot.
    snapshot = { ...merged, revisions: revisionKey() }
    return snapshot
  }

  function refreshAll(): Promise<ScanResult> {
    if (!fullScan) {
      const task = refreshAllNow()
      fullScan = task
      // Settle the dedupe slot on failure too, so the next request retries.
      void task.finally(() => { if (fullScan === task) fullScan = undefined }).catch(() => undefined)
    }
    return fullScan
  }

  return {
    /**
     * Prewarm the first scan so the first summary reuses its in-flight result.
     * Best effort: a failed warmup never rejects, and the cleared `fullScan`
     * lets the next `getSummary` retry the scan.
     */
    warmup(): Promise<void> {
      return track(refreshAll()
        .then(() => undefined, () => undefined)
        .finally(() => requestDrain()))
    },
    getSummary(input: UsageSummaryInput, refresh = false, refreshProvider?: UsageProviderKind): Promise<UsageSummary> {
      return track((async (): Promise<UsageSummary> => {
        activeSummaries++
        try {
          const query = usageSummaryInputSchema.parse(input)
          // Build the window first so an invalid hourly query still rejects when
          // its aggregation result would have been memoized.
          const window = createUsageAggregation(query)
          const [result, config, opencodePricing] = await Promise.all([
            refresh
              ? (refreshProvider && snapshot ? refreshProviderSnapshot(refreshProvider) : refreshAll())
              : (snapshot ?? refreshAll()),
            readConfig(userData),
            loadOpenCodePricing({ home, env })
          ])
          const overrides = stableOverrides(config.priceOverrides)
          const queryKey = queryFingerprint(query)
          // The result carries the revision signature of exactly the data it was
          // accepted with, so a commit that lands while config/pricing resolve
          // cannot lend a newer revision to older buckets.
          const revisions = result.revisions
          const memo = takeSummaryMemo(queryKey, revisions, result.pricing.rates, overrides, opencodePricing.userRates)
          let buckets: UsageSummary['buckets']
          let modelPrices: UsageSummary['modelPrices']
          let inventory: ModelInventory
          let distinct: Map<UsageProviderKind, number>
          if (memo) {
            buckets = memo.buckets
            modelPrices = memo.modelPrices
            inventory = memo.inventory
            distinct = memo.distinct
          } else {
            // One window object feeds both the session pass and the aggregation.
            const records: UsageRecord[] = []
            distinct = new Map()
            for (const source of result.sources) {
              const sessions = new Set<string>()
              for (const record of result.byProvider.get(source.provider) ?? []) {
                if (!window.includes(record.timestampMs)) continue
                records.push(record)
                if (record.sessionId) sessions.add(record.sessionId)
              }
              distinct.set(source.provider, sessions.size)
            }
            const modelPriceMap = new Map<string, UsageModelPrice>()
            buckets = window.aggregate(records, result.pricing, overrides, opencodePricing, modelPriceMap)
            modelPrices = Object.fromEntries(modelPriceMap)
            inventory = inventoryCache.get(result.byProvider, result.pricing, overrides, opencodePricing, revisions)
            storeSummaryMemo({
              queryKey, revisions, rates: result.pricing.rates, overrides,
              userRates: opencodePricing.userRates, buckets, modelPrices, inventory, distinct,
            })
          }
          // Keep the canonical provider order even when one source was reused.
          const sources = providers.flatMap(provider => {
            const source = result.sources.find(entry => entry.provider === provider)
            return source ? [{ ...source, distinctSessions: distinct.get(provider) ?? 0 }] : []
          })
          // A zero-change refresh still reports its own readAt, duration and file counts.
          return {
            readAt: result.readAt, timeZone: query.timeZone, sinceDay: query.sinceDay, untilDay: query.untilDay,
            buckets, sources, pricing: result.pricing.status, scanDurationMs: result.elapsed,
            modelPrices,
            ...inventory,
          }
        } finally {
          // The summary promise has resolved to the worker; a macrotask drain
          // lets it post before any cache JSON serialization starts.
          activeSummaries--
          requestDrain()
        }
      })())
    },
    getPricePresets() {
      return track(loadPricePresets({ userData, bundledSnapshot }))
    },
    drain
  }
}
