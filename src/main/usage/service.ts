import { readdir, realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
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
import type { OpenCodePriceTables, PricingResult } from './pricing'
import { fileFingerprint, readScanCache, writeProviderScanCache } from './scanCache'
import type { ScanCacheEntry } from './scanCache'
import { mergeAntigravityRecords, scanAntigravityDatabase } from './readers/antigravity'
import { readClaudeFile } from './readers/claude'
import { readCodexFile } from './readers/codex'
import { readOpenCodeDatabase, readOpenCodeDatabaseIncremental, readOpenCodeJson } from './readers/opencode'

const DAY_MS = 86_400_000
/** Bounded file-level concurrency keeps disk queues short without starving. */
const FILE_CONCURRENCY = 8
type Reader = (file: string, cutoffMs?: number) => Promise<UsageRecord[]>

/** Merge incrementally appended rows into the retained 92-day cache window. */
function mergeIncremental(
  previous: readonly UsageRecord[],
  added: readonly UsageRecord[],
  cutoff: number
): UsageRecord[] {
  const merged = new Map<string, UsageRecord>()
  const anonymous: UsageRecord[] = []
  for (const record of [...previous, ...added]) {
    if (record.timestampMs < cutoff) continue
    if (record.dedupeKey === null) anonymous.push(record)
    else merged.set(record.dedupeKey, record)
  }
  return [...merged.values(), ...anonymous]
}
interface Candidate {
  path: string
  sqlite: boolean
  read?: Reader
}

async function* walk(
  dir: string,
  matches: (name: string) => boolean,
  stats: { errors: number },
  recursive = true
): AsyncGenerator<string> {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isFile() && matches(entry.name)) yield path
      if (recursive && entry.isDirectory() && !entry.isSymbolicLink()) yield* walk(path, matches, stats)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') stats.errors++
  }
}

async function* filesFor(
  provider: UsageProviderKind, dir: string, stats: { errors: number }, allowDirect = false
): AsyncGenerator<Candidate> {
  const jsonl = (name: string) => name.toLowerCase().endsWith('.jsonl')
  switch (provider) {
    case 'antigravity': {
      let conversations = join(dir, 'conversations')
      if (allowDirect) {
        try {
          if (!(await stat(conversations)).isDirectory()) conversations = dir
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') conversations = dir
        }
      }
      for await (const path of walk(conversations, name => name.toLowerCase().endsWith('.db'), stats)) {
        yield { path, sqlite: true }
      }
      return
    }
    case 'opencode':
      for await (const path of walk(dir, name => /^opencode(?:-[\w-]+)?\.db$/i.test(name), stats, false)) {
        yield { path, sqlite: true, read: readOpenCodeDatabase }
      }
      for await (const path of walk(join(dir, 'storage', 'message'), name => name.toLowerCase().endsWith('.json'), stats)) {
        yield { path, sqlite: false, read: readOpenCodeJson }
      }
      return
    case 'codex':
      for (const subDir of ['sessions', 'archived_sessions']) {
        for await (const path of walk(join(dir, subDir), jsonl, stats)) yield { path, sqlite: false, read: readCodexFile }
      }
      return
    case 'claude':
      for await (const path of walk(join(dir, 'projects'), jsonl, stats)) yield { path, sqlite: false, read: readClaudeFile }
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

export interface UsageServiceOptions {
  userData: string
  bundledSnapshot: string
  home?: string
  env?: NodeJS.ProcessEnv
  now?: () => number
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
 * reuse the same snapshot, config and OpenCode rate identity.
 */
export function createModelInventoryCache() {
  let memo: {
    byProvider: ReadonlyMap<UsageProviderKind, readonly UsageRecord[]>
    overrides: string
    userRates: OpenCodePriceTables['userRates'] | undefined
    value: ModelInventory
  } | undefined
  return {
    get(
      byProvider: ReadonlyMap<UsageProviderKind, readonly UsageRecord[]>,
      pricing: PricingResult,
      overrides: PriceOverrides,
      opencodePricing: OpenCodePriceTables
    ): ModelInventory {
      const key = JSON.stringify(overrides)
      if (memo && memo.byProvider === byProvider && memo.overrides === key &&
        memo.userRates === opencodePricing.userRates) return memo.value
      const value = modelInventory(byProvider, pricing, overrides, opencodePricing)
      memo = { byProvider, overrides: key, userRates: opencodePricing.userRates, value }
      return value
    },
  }
}

export function createUsageService({ userData, bundledSnapshot, home, env, now = Date.now }: UsageServiceOptions) {
  interface ScanResult {
    byProvider: Map<UsageProviderKind, UsageRecord[]>
    sources: UsageSource[]
    pricing: PricingResult
    readAt: string
    elapsed: number
  }
  /** A scan result plus the staged provider cache slices it would commit. */
  interface ScanOutput {
    result: ScanResult
    staged: Map<UsageProviderKind, Map<string, ScanCacheEntry>>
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

  // Per-provider background writes: serialized, coalesced, and started from a
  // macrotask so the worker can post the finished summary before a multi-MB
  // JSON serialization occupies its thread.
  let cacheWrites: Promise<void> = Promise.resolve()
  const dirtyProviders = new Set<UsageProviderKind>()
  const queuedProviders = new Set<UsageProviderKind>()
  /** Shards whose last write failed; only a drain retries them, so no hot loop. */
  const failedProviders = new Set<UsageProviderKind>()
  let activeSummaries = 0
  let drainScheduled = false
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
            // Keep the shard marked for a later cycle instead of dropping the
            // write; retrying here would spin the cache-write chain.
            failedProviders.add(provider)
            dirtyProviders.add(provider)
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

  /**
   * Driven by getSummary's finally and warmup completion, never by scan
   * acceptance: a shared summary may still be awaiting config/pricing.
   */
  function requestDrain(): void {
    if (drainScheduled || activeSummaries > 0) return
    // A failed shard is retried only by an explicit drain. Any other dirty
    // provider (or a pending legacy split) must still be written meanwhile.
    const retryable = providers.some(provider =>
      dirtyProviders.has(provider) && !failedProviders.has(provider))
    if (!retryable && !(migrationReady && pendingLegacyMigration)) return
    drainScheduled = true
    setImmediate(() => {
      drainScheduled = false
      if (activeSummaries > 0) { requestDrain(); return }
      drainCacheWrites()
    })
  }

  function markProviderDirty(provider: UsageProviderKind): void {
    dirtyProviders.add(provider)
  }

  /**
   * Start the deferred writer and wait for the whole chain. A task consumes its
   * `dirty` flag (and the migration clears its handle) before the disk work
   * finishes, so the chain itself is the only reliable completion signal.
   */
  async function persistWrites(): Promise<void> {
    // A shard whose write failed is still dirty. Clearing the marker hands it
    // back to the serialized writer for exactly one more attempt: writing it
    // directly could race a task that is already queued for the same shard.
    failedProviders.clear()
    if (dirtyProviders.size || (migrationReady && pendingLegacyMigration)) drainCacheWrites()
    await cacheWrites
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
          !(migrationReady && pendingLegacyMigration)) return
    }
    throw new Error('Usage scanner is still writing')
  }

  function publishLegacyMigration(): void {
    if (pendingLegacyMigration) migrationReady = true
  }

  interface ScannedProvider {
    provider: UsageProviderKind
    records: UsageRecord[]
    source: UsageSource
    cache: Map<string, ScanCacheEntry>
  }

  /** Scan one provider: enumerate, then fingerprint/parse in a bounded pool, then merge in file order. */
  async function scanProvider(provider: UsageProviderKind, accounts: Accounts, cutoff: number): Promise<ScannedProvider> {
    // Stage a shallow copy: the authoritative map is only replaced at acceptance.
    const cache = new Map(cacheFor(provider))
    const roots = new Map<string, { dir: string; allowDirect: boolean }>()
    for (const account of accounts) {
      if ((account.origin === 'manual' && !account.enabled) || account.provider !== provider || !account.dataDir) continue
      const dir = await realpath(account.dataDir).catch(() => account.dataDir!)
      const key = pathKey(dir)
      roots.set(key, { dir, allowDirect: account.origin === 'manual' || roots.get(key)?.allowDirect === true })
    }
    const stats = { errors: 0 }
    const seen = new Set<string>()
    let scannedFiles = 0
    let skippedFiles = 0
    const records: UsageRecord[] = []
    const deduped = new Map<string, UsageRecord>()
    const antigravityModels: [number, string | null][] = []

    function collect(items: UsageRecord[], models?: [number, string | null][]): void {
      if (models) for (const pair of models) antigravityModels.push(pair)
      for (const item of items) {
        if (provider !== 'antigravity' && item.timestampMs < cutoff) continue
        if (provider === 'antigravity' || item.dedupeKey === null) { records.push(item); continue }
        const held = deduped.get(item.dedupeKey)
        deduped.set(item.dedupeKey, held ? mergeUsageCopies(held, item) : item)
      }
    }

    const candidates: (Candidate & { root: string })[] = []
    for (const [root, { dir, allowDirect }] of roots) {
      for await (const file of filesFor(provider, dir, stats, allowDirect)) candidates.push({ ...file, root })
    }
    // Canonicalize in a bounded pool, then dedupe in deterministic file order.
    const resolved = await boundedMap(candidates, FILE_CONCURRENCY, async (file) => ({
      file, canonical: await realpath(file.path).catch(() => file.path),
    }))
    const files: { file: Candidate & { root: string }; canonical: string; key: string }[] = []
    for (const { file, canonical } of resolved) {
      const key = `${provider}:${pathKey(canonical)}`
      if (seen.has(key)) continue
      seen.add(key)
      files.push({ file, canonical, key })
    }

    type Prepared =
      | { kind: 'skip'; entry: ScanCacheEntry }
      | { kind: 'fresh'; fingerprint: string; read: { records: UsageRecord[]; cursors?: Record<string, number>; models?: [number, string | null][] } }
      | { kind: 'error'; entry: ScanCacheEntry | undefined }
    const prepared = await boundedMap(files, FILE_CONCURRENCY, async ({ file, canonical, key }): Promise<Prepared> => {
      const held = cache.get(key)
      try {
        const fingerprint = await fileFingerprint(canonical, file.sqlite)
        if (held?.fingerprint === fingerprint && held.root === file.root) return { kind: 'skip', entry: held }
        const read = file.read === readOpenCodeDatabase
          ? await readOpenCodeDatabaseIncremental(canonical, cutoff, held?.cursors)
          : file.read
            ? { records: await file.read(canonical, cutoff), cursors: undefined }
            : { ...await scanAntigravityDatabase(canonical), cursors: undefined }
        return { kind: 'fresh', fingerprint, read }
      } catch {
        return { kind: 'error', entry: held }
      }
    })

    // Apply in file order so dedupeKey and antigravityModels merging match a serial scan.
    for (let index = 0; index < files.length; index++) {
      const { file, key } = files[index]
      const outcome = prepared[index]
      if (outcome.kind === 'skip') {
        skippedFiles++
        collect(outcome.entry.records, outcome.entry.models)
        continue
      }
      if (outcome.kind === 'error') {
        stats.errors++
        if (outcome.entry) collect(outcome.entry.records, outcome.entry.models)
        continue
      }
      const current = cache.get(key)
      // Another pass may have stored the same fingerprint while this one ran.
      if (current?.fingerprint === outcome.fingerprint && current.root === file.root) {
        skippedFiles++
        collect(current.records, current.models)
        continue
      }
      const fresh = outcome.read.records
      let retained = provider === 'antigravity' ? fresh : fresh.filter(item => item.timestampMs >= cutoff)
      if (outcome.read.cursors && current) retained = mergeIncremental(current.records, retained, cutoff)
      cache.set(key, {
        provider, root: file.root, fingerprint: outcome.fingerprint, records: retained, models: outcome.read.models,
        ...(outcome.read.cursors ? { cursors: outcome.read.cursors } : {}),
      })
      scannedFiles++
      collect(retained, outcome.read.models)
    }
    // Auto-pruned transcript files still contribute until the retention cutoff.
    // Disabled or removed data sources no longer contribute from the cache.
    for (const [key, held] of cache) {
      // Older candidates in a live DB can still resolve a newer copy's real timestamp or identity.
      const retained = provider === 'antigravity' && seen.has(key)
        ? held.records : held.records.filter(record => record.timestampMs >= cutoff)
      if (retained.length !== held.records.length || (!retained.length && !seen.has(key))) {
        if (!retained.length && !seen.has(key)) cache.delete(key)
        else cache.set(key, { ...held, records: retained })
      }
      if (!seen.has(key) && roots.has(held.root)) collect(retained, retained.length ? held.models : undefined)
    }
    for (const record of deduped.values()) records.push(record)
    const merged = provider === 'antigravity' ? mergeAntigravityRecords(records, cutoff, antigravityModels) : records
    return {
      provider, records: merged, cache,
      source: {
        provider, scannedFiles, skippedFiles, distinctSessions: 0,
        status: stats.errors ? (scannedFiles || skippedFiles || merged.length ? 'partial' : 'failed')
          : scannedFiles || skippedFiles || merged.length ? 'ok' : 'missing',
      },
    }
  }

  async function scan(onlyProvider?: UsageProviderKind): Promise<ScanOutput> {
    const started = performance.now()
    const readAt = new Date(now()).toISOString()
    const cutoff = Date.parse(readAt) - 92 * DAY_MS
    const previous = onlyProvider ? snapshot : undefined
    const [, config, pricing] = await Promise.all([
      ensureProviderCaches(), readConfig(userData), loadPricing(userData, bundledSnapshot)
    ])
    const accounts = await discoverAccounts(config, { home, env })
    // Four providers scan in parallel; assembly below restores canonical order.
    const targets = onlyProvider ? [onlyProvider] : [...providers]
    const scanned = await Promise.all(targets.map(provider => scanProvider(provider, accounts, cutoff)))
    const results = new Map(scanned.map(result => [result.provider, result]))
    const byProvider = new Map<UsageProviderKind, UsageRecord[]>()
    const sources: UsageSource[] = []
    const staged = new Map<UsageProviderKind, Map<string, ScanCacheEntry>>()
    for (const provider of providers) {
      if (previous && provider !== onlyProvider) {
        byProvider.set(provider, previous.byProvider.get(provider) ?? [])
        const held = previous.sources.find(source => source.provider === provider)
        if (held) sources.push(held)
        continue
      }
      const result = results.get(provider)
      if (!result) continue
      byProvider.set(provider, result.records)
      sources.push(result.source)
      staged.set(provider, result.cache)
    }
    return {
      result: { byProvider, sources, pricing, readAt, elapsed: Math.round(performance.now() - started) },
      staged,
    }
  }

  function sameEntry(a: ScanCacheEntry | undefined, b: ScanCacheEntry | undefined): boolean {
    return a === b || (a !== undefined && b !== undefined &&
      a.provider === b.provider && a.root === b.root && a.fingerprint === b.fingerprint &&
      a.models === b.models && a.cursors === b.cursors && a.records === b.records)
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
    snapshot = mergeProviderResult(output.result, provider)
    const staged = output.staged.get(provider)
    if (staged) commitProviderCache(provider, staged)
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
    // Newer local providers already committed their own cache at acceptance.
    for (const provider of providers) {
      if (newer.includes(provider)) continue
      const staged = output.staged.get(provider)
      if (staged) commitProviderCache(provider, staged)
    }
    snapshot = merged
    return merged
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
          const [result, config, opencodePricing] = await Promise.all([
            refresh
              ? (refreshProvider && snapshot ? refreshProviderSnapshot(refreshProvider) : refreshAll())
              : (snapshot ?? refreshAll()),
            readConfig(userData),
            loadOpenCodePricing({ home, env })
          ])
          // One window object feeds both the session pass and the aggregation.
          const window = createUsageAggregation(query)
          const records: UsageRecord[] = []
          const distinct = new Map<UsageProviderKind, number>()
          for (const source of result.sources) {
            const sessions = new Set<string>()
            for (const record of result.byProvider.get(source.provider) ?? []) {
              if (!window.includes(record.timestampMs)) continue
              records.push(record)
              if (record.sessionId) sessions.add(record.sessionId)
            }
            distinct.set(source.provider, sessions.size)
          }
          // Keep the canonical provider order even when one source was reused.
          const sources = providers.flatMap(provider => {
            const source = result.sources.find(entry => entry.provider === provider)
            return source ? [{ ...source, distinctSessions: distinct.get(provider) ?? 0 }] : []
          })
          const modelPriceMap = new Map<string, UsageModelPrice>()
          const buckets = window.aggregate(records, result.pricing, config.priceOverrides, opencodePricing, modelPriceMap)
          const inventory = inventoryCache.get(result.byProvider, result.pricing, config.priceOverrides, opencodePricing)
          return {
            readAt: result.readAt, timeZone: query.timeZone, sinceDay: query.sinceDay, untilDay: query.untilDay,
            buckets, sources, pricing: result.pricing.status, scanDurationMs: result.elapsed,
            modelPrices: Object.fromEntries(modelPriceMap),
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
