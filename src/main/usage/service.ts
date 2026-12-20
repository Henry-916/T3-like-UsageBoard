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
import { fileFingerprint, readProviderScanCache, readScanCache, writeProviderScanCache } from './scanCache'
import type { ScanCacheEntry } from './scanCache'
import {
  compactAntigravityRecords, mergeAntigravityRecords, scanAntigravityDatabase,
} from './readers/antigravity'
import * as claudeReader from './readers/claude'
import { readClaudeFile } from './readers/claude'
import { readCodexFile } from './readers/codex'
import { readOpenCodeJson } from './readers/opencode'
import type { ClaudeIncrementalRead, JsonlCheckpoint, OpenCodeIncrementalRead } from './readerContract'
import { OPENCODE_READER_VERSION } from './readerContract'

const DAY_MS = 86_400_000
/** Bounded file-level concurrency keeps disk queues short without starving. */
const FILE_CONCURRENCY = 8
/** Aggregated summaries are heavy; the renderer only switches between a few views. */
const SUMMARY_MEMO_LIMIT = 8
/** Quiet window that folds a burst of accepted cache changes into one shard write. */
const CACHE_WRITE_DEBOUNCE_MS = 100
/**
 * The two-phase foreground path only covers the short navigation windows
 * (24h / 7d / 30d, at most 30 calendar days plus the trailing day). A 90-day
 * view touches the retained 92-day horizon and must run one full scan, even
 * when an API caller asks for `twoPhase: true`.
 */
const NARROW_WINDOW_MAX_MS = 31 * DAY_MS
/** The retained window every full pass and every cache entry is bounded by. */
const RETENTION_MS = 92 * DAY_MS
type Reader = (file: string, cutoffMs?: number) => Promise<UsageRecord[]>

/** The dedicated OpenCode SQLite reader (a child worker in production). */
export interface OpenCodeWindowReader {
  read(
    filePath: string,
    cutoffMs: number,
    windowStartMs?: number
  ): Promise<OpenCodeIncrementalRead & { complete?: boolean }>
  terminate(): Promise<void>
}

function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10)
}

/**
 * The first instant of `day` in `timeZone`, resolved to the millisecond. Day
 * queries carry calendar days only, so the exact window start must be derived
 * here rather than from a UTC guess (which is off at DST and offset changes).
 */
function startOfDayMs(day: string, timeZone: string): number {
  const format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
  let low = Date.parse(`${day}T00:00:00.000Z`) - 2 * DAY_MS
  let high = Date.parse(`${day}T00:00:00.000Z`) + 2 * DAY_MS
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (format.format(mid) >= day) high = mid
    else low = mid + 1
  }
  return low
}

/** Exact half-open `[start, end)` window of a parsed summary query. */
function queryWindowBounds(query: UsageSummaryInput): { startMs: number; endMs: number } | undefined {
  const startMs = query.sinceTime !== undefined
    ? Date.parse(query.sinceTime)
    : startOfDayMs(query.sinceDay, query.timeZone)
  const endMs = query.untilTime !== undefined
    ? Date.parse(query.untilTime)
    : startOfDayMs(addDays(query.untilDay, 1), query.timeZone)
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return undefined
  return { startMs, endMs }
}

/**
 * The foreground window start for a two-phase refresh, or `undefined` when the
 * query must run as one full scan: outside retained history, or a window as
 * wide as 90 days. Eligibility follows the parsed query bounds, never the
 * caller's `twoPhase` flag alone.
 */
function narrowWindowStart(query: UsageSummaryInput, nowMs: number): number | undefined {
  const bounds = queryWindowBounds(query)
  if (!bounds) return undefined
  if (bounds.startMs <= nowMs - RETENTION_MS) return undefined
  if (bounds.endMs - bounds.startMs > NARROW_WINDOW_MAX_MS) return undefined
  return bounds.startMs
}

/**
 * Query is fully inside the foreground coverage, a half-open
 * `[windowStartMs, coveredUntilMs)` window. The lower bound keeps a wider past
 * range from being answered by a narrower scan; the query's real exclusive end
 * keeps a range that extends past what the scan covered (a later day, a shifted
 * or future anchor) from borrowing the overlay.
 */
function insideForeground(
  foreground: { windowStartMs: number; coveredUntilMs: number } | undefined,
  query: UsageSummaryInput
): boolean {
  if (!foreground) return false
  const bounds = queryWindowBounds(query)
  return bounds !== undefined &&
    bounds.startMs >= foreground.windowStartMs &&
    bounds.endMs <= foreground.coveredUntilMs
}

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
  /** OpenCode only: false when the records cover just the foreground window. */
  complete?: boolean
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
        // The dedicated reader owns every SQLite read; `read` stays unset so
        // no in-process candidate path can ever open the database.
        yield { path, sqlite: true, root: root.key }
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

/**
 * Compact legacy uncompacted Antigravity entries and prune records whose whole
 * identity component has aged past `trimCutoff`. Entries for still-present DBs
 * stay in the cache with `records: []` so their fingerprints and model catalog
 * observations remain intact without re-reading old SQLite files.
 */
function pruneAntigravityCache(
  cache: Map<string, ScanCacheEntry>,
  seen: ReadonlySet<string>,
  trimCutoff: number
): void {
  const parent: number[] = []
  const size: number[] = []
  const alive: boolean[] = []
  const identities = new Map<string, number>()
  const ranges: { key: string; held: ScanCacheEntry; records: UsageRecord[]; start: number }[] = []

  const find = (index: number): number => {
    let root = index
    while (parent[root]! !== root) root = parent[root]!
    while (index !== root) {
      const next = parent[index]!
      parent[index] = root
      index = next
    }
    return root
  }
  const union = (left: number, right: number) => {
    let a = find(left)
    let b = find(right)
    if (a === b) return
    if (size[a]! < size[b]!) [a, b] = [b, a]
    parent[b] = a
    size[a] = size[a]! + size[b]!
    alive[a] = alive[a]! || alive[b]!
  }

  for (const [key, held] of cache) {
    const records = compactAntigravityRecords(held.records)
    const start = parent.length
    ranges.push({ key, held, records, start })
    for (let i = 0; i < records.length; i++) {
      const idx = start + i
      parent.push(idx)
      size.push(1)
      alive.push(records[i]!.timestampMs >= trimCutoff)
      const keys = records[i]!.antigravity?.keys
      if (!keys?.length) continue
      for (const id of keys) {
        const existing = identities.get(id)
        if (existing !== undefined) union(idx, existing)
        identities.set(id, idx)
      }
    }
  }

  for (const { key, held, records, start } of ranges) {
    let dropped = false
    for (let i = 0; i < records.length; i++) {
      if (!alive[find(start + i)]!) {
        dropped = true
        break
      }
    }
    const retained = dropped
      ? records.filter((_, i) => alive[find(start + i)]!)
      : records
    if (!retained.length && !seen.has(key)) {
      cache.delete(key)
      continue
    }
    if (retained !== held.records) {
      cache.set(key, { ...held, records: retained })
    }
  }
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
  /** Worker generation used in refresh ids; defaults to 0. */
  generation?: number
  /** Test seam for the dedicated OpenCode reader. */
  openCodeReader?: OpenCodeWindowReader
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
    // `normalizeModelId` is a per-provider regex pass; a retained snapshot can
    // hold ~95k records, so each raw model name is normalized only once.
    const normalized = new Map<string, string>()
    for (const record of byProvider.get(provider) ?? []) {
      let model = normalized.get(record.model)
      if (model === undefined) {
        model = normalizeModelId(provider, record.model)
        normalized.set(record.model, model)
      }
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

export interface UsagePanelOptions {
  refresh?: boolean
  refreshProvider?: UsageProviderKind
  twoPhase?: boolean
}

export interface UsagePanelResult {
  summary: UsageSummary
  refreshId?: string
}

export function createUsageService({
  userData, bundledSnapshot, home, env, now = Date.now, writeDebounceMs,
  generation = 0, openCodeReader: injectedOpenCodeReader,
}: UsageServiceOptions) {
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
    /** Account/path signature the scan was measured under. */
    configSignature: string
    /** OpenCode DB keys read completely during this pass. */
    openCodeFullKeys: Set<string>
    /** OpenCode DB keys read only for the foreground window. */
    openCodeNarrowKeys: Set<string>
  }

  interface ScanContext {
    config: Awaited<ReturnType<typeof readConfig>>
    accounts: Accounts
    signature: string
  }

  interface ScanOptions {
    onlyProvider?: UsageProviderKind
    /** Reuse a context already read for this refresh instead of reading it twice. */
    context?: ScanContext
    /** Start each provider slice from this staged cache (phase-2 reuse). */
    baseCaches?: Map<UsageProviderKind, Map<string, ScanCacheEntry>>
    /** Narrow OpenCode window; absent means complete 92-day reads. */
    windowStartMs?: number
  }

  let snapshot: ScanResult | undefined
  /** Account/path signature the current snapshot was accepted under. */
  let snapshotSignature: string | undefined
  /**
   * Cold single-provider refresh results, used by the immediately following
   * exact-window read. A narrow OpenCode result records the window it really
   * scanned so it only answers queries that window covers.
   */
  const providerOnlySnapshots = new Map<UsageProviderKind, {
    result: ScanResult
    configSignature: string
    windowStartMs?: number
    coveredUntilMs?: number
  }>()
  let fullScan: Promise<FullRefreshOutcome | undefined> | undefined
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

  // --- On-demand window refresh (SPEC 024) ----------------------------------

  /**
   * A narrow-window view: queryable now, published in memory only. OpenCode
   * rows never enter the authoritative scan cache from this path, so the disk
   * shard always keeps the last complete 92-day read.
   */
  interface ForegroundPhase {
    seq: number
    windowStartMs: number
    /** Exclusive end of the initiating query's window. */
    coveredUntilMs: number
    result: ScanResult
    inventoryByProvider: ReadonlyMap<UsageProviderKind, readonly UsageRecord[]>
    inventoryRevisions: string
    configSignature: string
  }

  interface NarrowScanState {
    windowStartMs: number
    coveredUntilMs: number
    configSignature: string
    promise: Promise<ReadTarget>
  }

  let foreground: ForegroundPhase | undefined
  let foregroundSequence = 0
  let narrowScan: NarrowScanState | undefined
  let readerInstance: OpenCodeWindowReader | undefined = injectedOpenCodeReader
  let readerUnavailable = false
  function configSignatureFor(accounts: Accounts): string {
    return accounts
      .map(account => [
        account.provider, account.id, account.origin, account.enabled ? '1' : '0',
        account.dataDir ?? '', account.credentialPath ?? '',
      ].join('\u0000'))
      .sort()
      .join('\u0001')
  }

  async function loadScanContext(): Promise<ScanContext> {
    const config = await readConfig(userData)
    const accounts = await discoverAccounts(config, { home, env })
    return { config, accounts, signature: configSignatureFor(accounts) }
  }

  /**
   * Lazily start the dedicated reader. This is the only OpenCode SQLite reader
   * in production: there is no in-process fallback, so an unavailable worker
   * surfaces as a partial provider source (old entries retained) and the next
   * request retries it. A drain closes the child; a later request (the main
   * process decided not to recycle the worker) lazily creates a new one.
   */
  async function openCodeWindowReader(): Promise<OpenCodeWindowReader> {
    if (readerInstance) return readerInstance
    if (readerUnavailable) throw new Error('OpenCode database reader unavailable')
    try {
      const module = await import('./opencodeDbClient')
      readerInstance ??= new module.OpenCodeDbClient()
      return readerInstance
    } catch (error) {
      readerUnavailable = true
      console.warn('T3-like UsageBoard: OpenCode reader worker unavailable', error)
      throw new Error('OpenCode database reader unavailable')
    }
  }

  async function closeOpenCodeReader(): Promise<void> {
    const reader = readerInstance
    readerInstance = undefined
    // A recycle point also clears a failed construction: the next request may
    // try the worker again instead of the service staying reader-less forever.
    readerUnavailable = false
    if (!reader) return
    try {
      await reader.terminate()
    } catch {
      /* A reader that already exited has nothing left to stop. */
    }
  }

  /**
   * Shards live in memory for the whole worker lifetime. `cacheInit` is a
   * single shared promise so concurrent first requests read the disk once.
   * The legacy split is deferred so a cold summary never waits on serializing
   * the old monolith.
   */
  let providerCaches: Map<UsageProviderKind, Map<string, ScanCacheEntry>> | undefined
  let cacheInit: Promise<void> | undefined
  const loadedProviderCaches = new Set<UsageProviderKind>()
  const providerCacheInit = new Map<UsageProviderKind, Promise<void>>()
  let pendingLegacyMigration: ((latest: Map<string, ScanCacheEntry>) => Promise<void>) | undefined
  let migrationReady = false
  function providerCacheMap(): Map<UsageProviderKind, Map<string, ScanCacheEntry>> {
    if (!providerCaches) {
      providerCaches = new Map()
      for (const provider of providers) providerCaches.set(provider, new Map())
    }
    return providerCaches
  }
  function ensureProviderCaches(): Promise<void> {
    providerCacheMap()
    cacheInit ??= readScanCache(userData, {
      deferMigration: (migrate) => { pendingLegacyMigration = migrate },
    }).then((flat) => {
      const caches = providerCacheMap()
      for (const provider of providers) {
        if (!caches.has(provider)) caches.set(provider, new Map())
      }
      for (const [key, entry] of flat) {
        if (!loadedProviderCaches.has(entry.provider)) caches.get(entry.provider)?.set(key, entry)
      }
      for (const provider of providers) loadedProviderCaches.add(provider)
    })
    return cacheInit
  }
  async function legacyMonolithExists(): Promise<boolean> {
    try {
      await stat(join(userData, 'scan-cache.json'))
      return true
    } catch {
      return false
    }
  }
  /**
   * Cold partial load: read only this provider's shard. The legacy monolith is
   * consulted only when this shard is missing/corrupt, never on the happy path.
   */
  function ensureProviderCache(provider: UsageProviderKind): Promise<void> {
    if (loadedProviderCaches.has(provider)) return Promise.resolve()
    if (cacheInit) return cacheInit
    const running = providerCacheInit.get(provider)
    if (running) return running
    const task = (async () => {
      const caches = providerCacheMap()
      const shard = await readProviderScanCache(userData, provider)
      if (shard.valid) {
        if (!loadedProviderCaches.has(provider)) {
          caches.set(provider, shard.entries)
          loadedProviderCaches.add(provider)
        }
        return
      }
      if (await legacyMonolithExists()) {
        await ensureProviderCaches()
        return
      }
      if (!loadedProviderCaches.has(provider)) {
        caches.set(provider, new Map())
        loadedProviderCaches.add(provider)
      }
    })()
    providerCacheInit.set(provider, task)
    void task.finally(() => {
      if (providerCacheInit.get(provider) === task) providerCacheInit.delete(provider)
    }).catch(() => undefined)
    return task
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
  /** Bumped on every accepted cache mutation; keys cache-only summaries. */
  let cacheEpoch = 0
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
      cacheWrites = cacheWrites.then(task, task).catch(() => {
        console.warn('T3-like UsageBoard: unable to save scan cache')
      })
      cacheWrites = cacheWrites.finally(() => {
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
  async function drainNow(): Promise<void> {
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

  /**
   * The idle drain also stops the dedicated OpenCode reader before the worker
   * is destroyed. A drain that could not persist is retried by the caller and
   * keeps the reader alive for that cycle.
   */
  async function drain(): Promise<void> {
    await drainNow()
    await closeOpenCodeReader()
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
    /** OpenCode DB keys fully read this pass (reusable by the background phase). */
    openCodeFullKeys: string[]
    /** OpenCode DB keys read only for the foreground window (never reusable). */
    openCodeNarrowKeys: string[]
  }

  interface ScanProviderOptions {
    /** Start from this staged slice instead of the live authoritative cache. */
    base?: Map<string, ScanCacheEntry>
    /** Foreground OpenCode window; `undefined` means a complete read. */
    windowStartMs?: number
  }

  /** Scan one provider: enumerate, then fingerprint/parse in a bounded pool, then merge in file order. */
  async function scanProvider(
    provider: UsageProviderKind, accounts: Accounts, cutoff: number, nowMs: number,
    options: ScanProviderOptions = {}
  ): Promise<ScannedProvider> {
    // Stage a shallow copy: the authoritative map is only replaced at acceptance.
    const cache = new Map(options.base ?? cacheFor(provider))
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
    const openCodeFullKeys: string[] = []
    const openCodeNarrowKeys: string[] = []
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
        const read = provider === 'opencode' && file.sqlite
          ? await readOpenCodeWindowed(canonical, cutoff, options.windowStartMs)
          : await readCandidate(provider, file, canonical, cutoff, held)
        return { kind: 'fresh', fingerprint, read }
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
      if (provider === 'opencode' && file.sqlite) {
        if (outcome.read.complete === false) openCodeNarrowKeys.push(key)
        else openCodeFullKeys.push(key)
      }
      scannedFiles++
      mutated = true
    }

    // Expired rows leave the disk shard once a day (or when the scan itself
    // changed something), so a rolling cutoff never rewrites a large shard.
    // Antigravity prunes only whole connected identity components that have
    // aged past `trimCutoff`, preserving transitive bridges and model catalogs.
    // Its full 1,100+ file compaction/union-find pass runs once a day: a file
    // that changed has already been compacted by `scanAntigravityDatabase()`,
    // so a same-day single-file change must not redo the whole pass.
    const trimDay = Math.floor(nowMs / DAY_MS)
    const trimCutoff = trimDay * DAY_MS - 92 * DAY_MS
    if (provider === 'antigravity') {
      if (lastTrimDay.get(provider) !== trimDay) pruneAntigravityCache(cache, seen, trimCutoff)
    } else if (mutated || lastTrimDay.get(provider) !== trimDay) {
      for (const [key, held] of cache) {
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
      provider, view, cache, trimDay, openCodeFullKeys, openCodeNarrowKeys,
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

  async function scan(options: ScanOptions = {}): Promise<ScanOutput> {
    const started = performance.now()
    const nowMs = now()
    const readAt = new Date(nowMs).toISOString()
    const cutoff = nowMs - RETENTION_MS
    const onlyProvider = options.onlyProvider
    const previous = onlyProvider ? snapshot : undefined
    const [context, , pricing] = await Promise.all([
      options.context ?? loadScanContext(),
      onlyProvider ? ensureProviderCache(onlyProvider) : ensureProviderCaches(),
      loadPricing(userData, bundledSnapshot),
    ])
    // Four providers scan in parallel; assembly below restores canonical order.
    const targets = onlyProvider ? [onlyProvider] : [...providers]
    const scanned = await Promise.all(targets.map(provider => scanProvider(
      provider, context.accounts, cutoff, nowMs, {
        base: options.baseCaches?.get(provider),
        windowStartMs: provider === 'opencode' ? options.windowStartMs : undefined,
      }
    )))
    const results = new Map(scanned.map(result => [result.provider, result]))
    const byProvider = new Map<UsageProviderKind, UsageRecord[]>()
    const sources: UsageSource[] = []
    const staged = new Map<UsageProviderKind, Map<string, ScanCacheEntry>>()
    const views = new Map<UsageProviderKind, ProviderView>()
    const trimDays = new Map<UsageProviderKind, number>()
    const openCodeFullKeys = new Set<string>()
    const openCodeNarrowKeys = new Set<string>()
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
      for (const key of result.openCodeFullKeys) openCodeFullKeys.add(key)
      for (const key of result.openCodeNarrowKeys) openCodeNarrowKeys.add(key)
    }
    return {
      result: {
        byProvider, sources, pricing, readAt, elapsed: Math.round(performance.now() - started),
        // Bound to this result at acceptance; never re-read from live counters.
        revisions: '',
      },
      staged, views, trimDays,
      configSignature: context.signature,
      openCodeFullKeys, openCodeNarrowKeys,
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
  /** Commit one provider slice; true when it changed the authoritative cache. */
  function commitProviderCache(provider: UsageProviderKind, staged: Map<string, ScanCacheEntry>): boolean {
    if (!providerCaches) return false
    if (sameProviderCache(cacheFor(provider), staged)) return false
    providerCaches.set(provider, staged)
    cacheEpoch++
    markProviderDirty(provider)
    return true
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

  /**
   * Cold single-provider refresh: scan only this provider, commit its shard and
   * remember the result so the immediately following window read can reuse it.
   * It never starts a full 4-provider scan or loads another provider's shard.
   */
  async function singleProviderSnapshot(provider: UsageProviderKind): Promise<ReadTarget> {
    const runAttempt = async (context: ScanContext) => {
      const start = ++scanSequence
      const epoch = (providerEpoch.get(provider) ?? 0) + 1
      providerEpoch.set(provider, epoch)
      const task = scan({ onlyProvider: provider, context })
      providerScans.set(provider, task)
      try {
        return { start, epoch, output: await task }
      } finally {
        if (providerScans.get(provider) === task) providerScans.delete(provider)
      }
    }

    let attempt = await runAttempt(await loadScanContext())
    const check = await loadScanContext()
    if (check.signature !== attempt.output.configSignature) {
      attempt = await runAttempt(check)
    }
    const { start, epoch, output } = attempt
    // A newer full scan or newer scan for this provider already supersedes us.
    if (lastFullApplied > start || (providerEpoch.get(provider) ?? 0) !== epoch) {
      const current = snapshot ?? output.result
      return { result: current, inventoryByProvider: current.byProvider, inventoryRevisions: current.revisions }
    }
    publishLegacyMigration()
    const staged = output.staged.get(provider)
    if (staged) commitProviderCache(provider, staged)
    const view = output.views.get(provider)
    if (view) acceptProviderView(provider, view)
    const trimDay = output.trimDays.get(provider)
    if (trimDay !== undefined) lastTrimDay.set(provider, trimDay)
    providerApplied.set(provider, epoch)
    if (snapshot) {
      const merged = mergeProviderResult(output.result, provider)
      snapshot = { ...merged, revisions: revisionKey() }
      snapshotSignature = output.configSignature
      providerOnlySnapshots.clear()
      if (foreground && foreground.configSignature === output.configSignature) {
        foreground = syncForegroundProvider(foreground, provider, output.result, snapshot.revisions)
      }
      return { result: snapshot, inventoryByProvider: snapshot.byProvider, inventoryRevisions: snapshot.revisions }
    }
    const result: ScanResult = { ...output.result, revisions: revisionKey() }
    providerOnlySnapshots.set(provider, { result, configSignature: output.configSignature })
    return { result, inventoryByProvider: result.byProvider, inventoryRevisions: result.revisions }
  }

  /**
   * One provider-only narrow pass, with no cold snapshot required. It reads
   * only this provider's cache shard (never another provider's), keeps the
   * authoritative snapshot and shard untouched, and remembers the exact window
   * it read so the immediately following exact-window read can reuse it.
   *
   * When the reader falls back to a complete read (fingerprint hit or an
   * unprovable window) the result is a normal complete single-provider result
   * and is committed exactly like `singleProviderSnapshot`.
   */
  async function singleProviderNarrowSnapshot(
    provider: UsageProviderKind,
    windowStartMs: number,
    coveredUntilMs: number,
    providedContext: ScanContext
  ): Promise<ReadTarget> {
    let context = providedContext
    let start = 0
    let epoch = 0
    let output: ScanOutput | undefined
    for (let attempt = 0; attempt < 3; attempt++) {
      start = ++scanSequence
      epoch = (providerEpoch.get(provider) ?? 0) + 1
      providerEpoch.set(provider, epoch)
      const task = scan({ onlyProvider: provider, context, windowStartMs })
      providerScans.set(provider, task)
      try {
        output = await task
      } finally {
        if (providerScans.get(provider) === task) providerScans.delete(provider)
      }
      const check = await loadScanContext()
      if (check.signature === output.configSignature) break
      // The account/path config changed during the pass: redo under the current
      // one instead of publishing data measured under the superseded config.
      context = check
      output = undefined
    }
    if (!output) throw new Error('Usage configuration changed during the foreground scan')
    // A newer full scan or newer scan for this provider already supersedes us.
    if (lastFullApplied > start || (providerEpoch.get(provider) ?? 0) !== epoch) {
      const current = snapshot ?? output.result
      return { result: current, inventoryByProvider: current.byProvider, inventoryRevisions: current.revisions }
    }
    if (output.openCodeNarrowKeys.size === 0) {
      // Nothing was read as a window-only slice: this is a complete result and
      // may commit like any other single-provider refresh.
      publishLegacyMigration()
      const staged = output.staged.get(provider)
      if (staged) commitProviderCache(provider, staged)
      const view = output.views.get(provider)
      if (view) acceptProviderView(provider, view)
      const trimDay = output.trimDays.get(provider)
      if (trimDay !== undefined) lastTrimDay.set(provider, trimDay)
      providerApplied.set(provider, epoch)
      if (snapshot) {
        const merged = mergeProviderResult(output.result, provider)
        snapshot = { ...merged, revisions: revisionKey() }
        snapshotSignature = output.configSignature
        providerOnlySnapshots.clear()
        if (foreground && foreground.configSignature === output.configSignature) {
          foreground = syncForegroundProvider(foreground, provider, output.result, snapshot.revisions)
        }
        return { result: snapshot, inventoryByProvider: snapshot.byProvider, inventoryRevisions: snapshot.revisions }
      }
      const result: ScanResult = { ...output.result, revisions: revisionKey() }
      providerOnlySnapshots.set(provider, { result, configSignature: output.configSignature })
      return { result, inventoryByProvider: result.byProvider, inventoryRevisions: result.revisions }
    }
    // A real window-only read: memory only. The disk shard keeps the last
    // complete 92-day read and a crash loses nothing.
    const seq = ++foregroundSequence
    const result: ScanResult = { ...output.result, revisions: `po:${generation}:${seq}` }
    providerOnlySnapshots.set(provider, {
      result,
      configSignature: output.configSignature,
      windowStartMs,
      coveredUntilMs,
    })
    return { result, inventoryByProvider: result.byProvider, inventoryRevisions: result.revisions }
  }

  /** A local refresh never waits for a background full scan. */
  async function refreshProviderSnapshot(provider: UsageProviderKind): Promise<ScanResult> {
    if (!snapshot) return refreshAll()
    const start = ++scanSequence
    const epoch = (providerEpoch.get(provider) ?? 0) + 1
    providerEpoch.set(provider, epoch)
    const task = scan({ onlyProvider: provider })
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
    // Never commit a slice measured under a superseded account/path config: the
    // accepted configuration must win over an older in-flight provider pass.
    const check = await loadScanContext()
    if (check.signature !== output.configSignature) {
      void refreshFullShared({ context: check, verifyConfig: true }).catch(() => undefined)
      return snapshot ?? output.result
    }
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
    snapshotSignature = output.configSignature
    providerOnlySnapshots.clear()
    providerApplied.set(provider, epoch)
    // A valid narrow overlay keeps answering the current window: fold the
    // refreshed provider into it so a model-detail refresh is visible at once.
    if (foreground && foreground.configSignature === output.configSignature) {
      foreground = syncForegroundProvider(foreground, provider, output.result, snapshot?.revisions)
    }
    return snapshot
  }

  interface FullRefreshOptions {
    context?: ScanContext
    baseCaches?: Map<UsageProviderKind, Map<string, ScanCacheEntry>>
    /** Set false only when the caller has already proven the config is current. */
    verifyConfig?: boolean
    /** A pass whose task was superseded must discard its result before commit. */
    isStale?: () => boolean
  }

  /** An accepted full pass plus the providers whose slice this pass committed. */
  interface FullRefreshOutcome {
    result: ScanResult
    accepted: UsageProviderKind[]
  }

  /**
   * One complete retained-window pass. The acceptance point re-checks the
   * account/path signature so a task that started under an older config can
   * never overwrite the cache, snapshot or shards of a newer one.
   * Returns `undefined` only when that guard rejected the result.
   */
  async function runFullRefresh(options: FullRefreshOptions = {}): Promise<FullRefreshOutcome | undefined> {
    const start = ++scanSequence
    const startEpoch = new Map(providerEpoch)
    const output = await scan({
      context: options.context,
      baseCaches: options.baseCaches,
    })
    const result = output.result
    const started = providers.filter(provider =>
      (providerEpoch.get(provider) ?? 0) > (startEpoch.get(provider) ?? 0))
    if (started.length) {
      // Wait for local scans that were already newer than this full pass.
      await Promise.all(started.map(provider => providerScans.get(provider)?.catch(() => undefined)))
    }
    if (options.verifyConfig !== false) {
      const check = await loadScanContext()
      if (check.signature !== output.configSignature) return undefined
    }
    // A pass owned by a task that a newer config superseded discards its result
    // before it can overwrite the shared cache, snapshot or views.
    if (options.isStale?.()) return undefined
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
    const accepted: UsageProviderKind[] = []
    // Newer local providers already committed their own cache and view.
    for (const provider of providers) {
      if (newer.includes(provider)) continue
      const staged = output.staged.get(provider)
      if (staged && commitProviderCache(provider, staged)) accepted.push(provider)
      const view = output.views.get(provider)
      if (view) acceptProviderView(provider, view)
      const trimDay = output.trimDays.get(provider)
      if (trimDay !== undefined) lastTrimDay.set(provider, trimDay)
    }
    // One immutable signature for this accepted snapshot.
    snapshot = { ...merged, revisions: revisionKey() }
    snapshotSignature = output.configSignature
    providerOnlySnapshots.clear()
    // A complete retained-window pass replaces any narrow overlay.
    foreground = undefined
    return { result: snapshot, accepted }
  }

  function refreshFullShared(
    options: FullRefreshOptions = {}
  ): Promise<FullRefreshOutcome | undefined> {
    if (fullScan) return fullScan
    const task = runFullRefresh(options)
    fullScan = task
    // Settle the dedupe slot on failure too, so the next request retries.
    void task.finally(() => {
      if (fullScan === task) fullScan = undefined
    }).catch(() => undefined)
    return task
  }

  async function refreshAll(): Promise<ScanResult> {
    // Any complete pass supersedes the narrow overlay: the accepted snapshot
    // covers the retained window again.
    const outcome = await refreshFullShared()
    if (outcome) return outcome.result
    // The account/path config changed while the pass ran: retry once under the
    // configuration that is current now.
    const retry = await refreshFullShared()
    if (!retry) throw new Error('Usage configuration changed during refresh')
    return retry.result
  }

  // --- SPEC 022 foreground and background phases ---------------------------

  /**
   * Read one OpenCode database through the dedicated reader. This is the only
   * path that touches an OpenCode SQLite file: a full 92-day pass, a narrow
   * foreground pass, a provider refresh and a legacy refresh all route here.
   * A narrow read keeps only records inside the foreground window: old rows
   * must never be unioned back in, or deleted/re-timed/fork-evicted rows would
   * resurrect. A failed read propagates, so the previous cache entry survives
   * as a `partial` source and the next request retries it.
   */
  async function readOpenCodeWindowed(
    file: string,
    cutoff: number,
    windowStartMs: number | undefined
  ): Promise<FreshRead & { complete: boolean }> {
    const reader = await openCodeWindowReader()
    const read = await reader.read(file, cutoff, windowStartMs)
    if (read.complete === false) {
      if (windowStartMs === undefined) {
        throw new Error('OpenCode narrow read returned without a window')
      }
      const inside = read.records.filter(record => record.timestampMs >= windowStartMs)
      return {
        mode: 'replace',
        records: inside,
        cursors: read.cursors,
        readerVersion: read.readerVersion ?? OPENCODE_READER_VERSION,
        complete: false,
      }
    }
    return {
      mode: read.mode === 'delta' ? 'delta' : 'replace',
      records: read.records,
      cursors: read.cursors,
      readerVersion: read.readerVersion ?? OPENCODE_READER_VERSION,
      complete: true,
    }
  }

  function foregroundRead(phase: ForegroundPhase): ReadTarget {
    return {
      result: phase.result,
      inventoryByProvider: phase.inventoryByProvider,
      inventoryRevisions: phase.inventoryRevisions,
    }
  }

  /**
   * The 92-day inventory for OpenCode while only a narrow window was read:
   * the baseline rows outside the window (last complete snapshot, or the disk
   * shard for the current roots) plus every row this round covers from the
   * window start onward. Model pricing suggestions therefore never lose an old
   * model and never miss a new one.
   */
  async function openCodeInventory(
    windowStartMs: number,
    currentRecords: readonly UsageRecord[],
    configSignature: string,
    context: ScanContext
  ): Promise<UsageRecord[]> {
    // Collect the window rows first: their ids decide which baseline rows are
    // superseded, so the (up to ~60k row) baseline never needs a Map.
    const current = new Map<string, UsageRecord>()
    const currentKeys = new Set<string>()
    const currentAnonymous: UsageRecord[] = []
    for (const record of currentRecords) {
      if (record.timestampMs < windowStartMs) continue
      if (record.dedupeKey === null) {
        currentAnonymous.push(record)
        continue
      }
      currentKeys.add(record.dedupeKey)
      current.set(record.dedupeKey, record)
    }

    const baseline: UsageRecord[] = []
    const baselineAnonymous: UsageRecord[] = []
    const baselineDeduped = new Map<string, UsageRecord>()
    let multiEntryBaseline = false
    if (snapshot && snapshotSignature === configSignature) {
      // A complete snapshot is already deduped by `buildProviderView`.
      for (const record of snapshot.byProvider.get('opencode') ?? []) {
        if (record.timestampMs < windowStartMs) baseline.push(record)
      }
    } else {
      const allowed = (await configuredRoots(context.accounts)).get('opencode') ?? new Set<string>()
      const entries: ScanCacheEntry[] = []
      for (const entry of cacheFor('opencode').values()) if (allowed.has(entry.root)) entries.push(entry)
      // A single entry (or none) is already deduped by the reader, so its rows
      // can be filtered linearly; multiple entries still dedupe by key.
      multiEntryBaseline = entries.length > 1
      for (const entry of entries) {
        for (const record of entry.records) {
          if (record.timestampMs >= windowStartMs) continue
          if (multiEntryBaseline && record.dedupeKey !== null) baselineDeduped.set(record.dedupeKey, record)
          else if (record.dedupeKey === null) baselineAnonymous.push(record)
          else baseline.push(record)
        }
      }
    }

    const merged: UsageRecord[] = []
    for (const record of baseline) {
      if (record.dedupeKey !== null && currentKeys.has(record.dedupeKey)) continue
      merged.push(record)
    }
    for (const [key, record] of baselineDeduped) {
      if (!currentKeys.has(key)) merged.push(record)
    }
    for (const record of current.values()) merged.push(record)
    merged.push(...baselineAnonymous, ...currentAnonymous)
    return merged
  }

  /** Fold one provider's freshly committed data into the live narrow overlay. */
  function syncForegroundProvider(
    phase: ForegroundPhase,
    provider: UsageProviderKind,
    result: ScanResult,
    snapshotRevisions: string | undefined
  ): ForegroundPhase {
    const incoming = result.byProvider.get(provider) ?? []
    const sources = [...phase.result.sources]
    const replacement = result.sources.find(source => source.provider === provider)
    if (replacement) {
      const index = sources.findIndex(source => source.provider === provider)
      if (index >= 0) sources[index] = replacement
      else sources.push(replacement)
    }
    // The provider's query view array is reused verbatim: its records did not
    // change, so keeping the revisions keeps `summaryMemo` and the inventory
    // cache warm instead of recomputing identical buckets.
    if (phase.result.byProvider.get(provider) === incoming) {
      return { ...phase, result: { ...phase.result, sources } }
    }
    const seq = ++foregroundSequence
    const byProvider = new Map(phase.result.byProvider)
    byProvider.set(provider, incoming)
    const inventory = new Map(phase.inventoryByProvider)
    inventory.set(provider, incoming)
    const nextResult: ScanResult = {
      ...phase.result,
      byProvider,
      sources,
      revisions: `fg:${generation}:${seq}`,
    }
    return {
      ...phase,
      seq,
      result: nextResult,
      inventoryByProvider: inventory,
      inventoryRevisions: `${nextResult.revisions}|${snapshotRevisions ?? 'none'}`,
    }
  }

  /** Commit every provider of a scan that read the full retained window. */
  function commitWholeOutput(output: ScanOutput): ScanResult {
    publishLegacyMigration()
    for (const provider of providers) {
      const staged = output.staged.get(provider)
      if (staged) commitProviderCache(provider, staged)
      const view = output.views.get(provider)
      if (view) acceptProviderView(provider, view)
      const trimDay = output.trimDays.get(provider)
      if (trimDay !== undefined) lastTrimDay.set(provider, trimDay)
    }
    // One immutable signature for this accepted snapshot.
    snapshot = { ...output.result, revisions: revisionKey() }
    snapshotSignature = output.configSignature
    providerOnlySnapshots.clear()
    foreground = undefined
    return snapshot
  }

  /**
   * Commit the complete providers of a narrow pass. OpenCode is deliberately
   * excluded: its staged slice and its shard stay untouched so the disk keeps
   * the last 92-day cache and a crash loses nothing.
   */
  function commitNarrowProviders(output: ScanOutput): UsageProviderKind[] {
    publishLegacyMigration()
    const committed: UsageProviderKind[] = []
    for (const provider of providers) {
      if (provider === 'opencode') continue
      const staged = output.staged.get(provider)
      if (staged && commitProviderCache(provider, staged)) committed.push(provider)
      const view = output.views.get(provider)
      if (view) acceptProviderView(provider, view)
      const trimDay = output.trimDays.get(provider)
      if (trimDay !== undefined) lastTrimDay.set(provider, trimDay)
    }
    return committed
  }

  /**
   * Turn one narrow scan into either a complete snapshot (when OpenCode fell
   * back to a full read) or a published memory overlay (when OpenCode really
   * read only the window). It never waits for a shard write.
   */
  async function acceptNarrowOutput(
    output: ScanOutput,
    windowStartMs: number,
    coveredUntilMs: number,
    context: ScanContext
  ): Promise<ReadTarget> {
    // No narrow OpenCode key: every provider was read completely, so this pass
    // is the new retained snapshot and the overlay is obsolete.
    if (output.openCodeNarrowKeys.size === 0) {
      const result = commitWholeOutput(output)
      return { result, inventoryByProvider: result.byProvider, inventoryRevisions: result.revisions }
    }

    commitNarrowProviders(output)
    const seq = ++foregroundSequence
    const result: ScanResult = {
      ...output.result,
      // An overlay is a distinct revision from every accepted snapshot.
      revisions: `fg:${generation}:${seq}`,
    }
    const inventory = new Map<UsageProviderKind, readonly UsageRecord[]>()
    for (const provider of providers) {
      inventory.set(provider, output.result.byProvider.get(provider) ?? [])
    }
    inventory.set('opencode', await openCodeInventory(
      windowStartMs, output.result.byProvider.get('opencode') ?? [], output.configSignature, context
    ))
    const phase: ForegroundPhase = {
      seq,
      windowStartMs,
      coveredUntilMs,
      result,
      inventoryByProvider: inventory,
      inventoryRevisions: `${result.revisions}|${snapshot?.revisions ?? 'none'}`,
      configSignature: output.configSignature,
    }
    // A completion from an older request must never replace a newer overlay.
    if (!foreground || seq > foreground.seq) {
      foreground = phase
      // The new overlay supersedes any single-provider narrow cache: a stale
      // one must not shadow the wider window this pass just read.
      providerOnlySnapshots.delete('opencode')
    }
    return foregroundRead(phase)
  }

  /**
   * One on-demand narrow scan: 24h / 7d / 30d OpenCode reads only the window,
   * every other provider reads the retained 92 days. A config change during
   * the pass discards the result and retries under the current config.
   */
  async function runNarrowScan(
    windowStartMs: number,
    coveredUntilMs: number,
    providedContext?: ScanContext
  ): Promise<ReadTarget> {
    let context = providedContext
    let state: NarrowScanState | undefined
    const task = (async (): Promise<ReadTarget> => {
      for (let attempt = 0; attempt < 3; attempt++) {
        context ??= await loadScanContext()
        const current = context
        const output = await scan({ context: current, windowStartMs })
        const check = await loadScanContext()
        if (check.signature !== output.configSignature) {
          context = check
          continue
        }
        if (state && narrowScan === state) state.configSignature = output.configSignature
        return await acceptNarrowOutput(output, windowStartMs, coveredUntilMs, current)
      }
      throw new Error('Usage configuration changed during the foreground scan')
    })()
    state = {
      windowStartMs,
      coveredUntilMs,
      configSignature: providedContext?.signature ?? '',
      promise: task,
    }
    narrowScan = state
    try {
      return await task
    } finally {
      if (narrowScan === state) narrowScan = undefined
    }
  }

  /** A published foreground may only answer requests while its config stands. */
  async function phaseIsCurrent(phase: ForegroundPhase): Promise<boolean> {
    const check = await loadScanContext()
    return check.signature === phase.configSignature
  }

  /**
   * OpenCode-only narrow refresh for the model-detail dialog: it updates the
   * live overlay and its inventory, and never touches the disk shard. The
   * freshly read window is also remembered for the immediately following
   * `getSummary(query, false, 'opencode')` (the local ledger exact-hour read),
   * which may need a range the published overlay does not cover.
   */
  async function refreshOpenCodeForeground(
    phase: ForegroundPhase,
    windowStartMs: number,
    coveredUntilMs: number,
    context: ScanContext
  ): Promise<ForegroundPhase | undefined> {
    if (context.signature !== phase.configSignature) {
      if (foreground === phase) foreground = undefined
      return undefined
    }
    const output = await scan({ onlyProvider: 'opencode', context, windowStartMs })
    const check = await loadScanContext()
    if (check.signature !== output.configSignature) {
      if (foreground === phase) foreground = undefined
      return undefined
    }
    const records = output.result.byProvider.get('opencode') ?? []
    const seq = ++foregroundSequence
    providerOnlySnapshots.set('opencode', {
      result: { ...output.result, revisions: `po:${generation}:${seq}` },
      configSignature: output.configSignature,
      windowStartMs,
      coveredUntilMs,
    })
    const byProvider = new Map(phase.result.byProvider)
    byProvider.set('opencode', records)
    const sources = [...phase.result.sources]
    const replacement = output.result.sources.find(source => source.provider === 'opencode')
    if (replacement) {
      const index = sources.findIndex(source => source.provider === 'opencode')
      if (index >= 0) sources[index] = replacement
      else sources.push(replacement)
    }
    const inventory = new Map(phase.inventoryByProvider)
    inventory.set('opencode', await openCodeInventory(windowStartMs, records, output.configSignature, context))
    const result: ScanResult = { ...phase.result, byProvider, sources, revisions: `fg:${generation}:${seq}` }
    const next: ForegroundPhase = {
      ...phase,
      seq,
      // Only `[windowStartMs, ...)` was re-read, so the overlay may no longer
      // claim the wider past it inherited: a wider query must rescan instead of
      // reading OpenCode's older days from this narrowed overlay.
      windowStartMs: Math.max(phase.windowStartMs, windowStartMs),
      result,
      inventoryByProvider: inventory,
      inventoryRevisions: `${result.revisions}|${snapshot?.revisions ?? 'none'}`,
    }
    if (!foreground || seq > foreground.seq) foreground = next
    return next
  }

  /**
   * Refresh one complete provider into the live overlay when no snapshot exists
   * yet: its shard commits normally and only that provider's records change.
   */
  async function refreshOverlayProvider(
    provider: UsageProviderKind,
    phase: ForegroundPhase,
    context: ScanContext
  ): Promise<ForegroundPhase | undefined> {
    // OpenCode short views use the narrow reader path above; a complete
    // OpenCode read belongs to `refreshProviderSnapshot`.
    if (provider === 'opencode') return undefined
    const output = await scan({ onlyProvider: provider, context })
    const check = await loadScanContext()
    if (check.signature !== output.configSignature) {
      if (foreground === phase) foreground = undefined
      return undefined
    }
    publishLegacyMigration()
    const staged = output.staged.get(provider)
    if (staged) commitProviderCache(provider, staged)
    const view = output.views.get(provider)
    if (view) acceptProviderView(provider, view)
    const trimDay = output.trimDays.get(provider)
    if (trimDay !== undefined) lastTrimDay.set(provider, trimDay)
    const next = syncForegroundProvider(phase, provider, output.result, snapshot?.revisions)
    if (!foreground || next.seq > foreground.seq) foreground = next
    return next
  }

  async function summarize(
    query: UsageSummaryInput,
    window: ReturnType<typeof createUsageAggregation>,
    result: ScanResult,
    inventoryByProvider: ReadonlyMap<UsageProviderKind, readonly UsageRecord[]>,
    inventoryRevisions: string,
    preloaded?: {
      config: Awaited<ReturnType<typeof readConfig>>
      opencodePricing: Awaited<ReturnType<typeof loadOpenCodePricing>>
    }
  ): Promise<UsageSummary> {
    const [config, opencodePricing] = preloaded
      ? [preloaded.config, preloaded.opencodePricing]
      : await Promise.all([readConfig(userData), loadOpenCodePricing({ home, env })])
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
      inventory = inventoryCache.get(
        inventoryByProvider, result.pricing, overrides, opencodePricing, inventoryRevisions
      )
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
  }

  interface ReadTarget {
    result: ScanResult
    inventoryByProvider: ReadonlyMap<UsageProviderKind, readonly UsageRecord[]>
    inventoryRevisions: string
    refreshId?: string
  }

  /** Roots the current account config actually contributes, per provider. */
  async function configuredRoots(accounts: Accounts): Promise<Map<UsageProviderKind, Set<string>>> {
    const byProvider = new Map<UsageProviderKind, Set<string>>()
    for (const provider of providers) byProvider.set(provider, new Set())
    for (const account of accounts) {
      if ((account.origin === 'manual' && !account.enabled) || !account.dataDir) continue
      const roots = byProvider.get(account.provider)
      if (!roots) continue
      let dir = account.dataDir
      try {
        dir = await realpath(account.dataDir)
      } catch {
        /* A missing root contributes no cached file either. */
      }
      roots.add(pathKey(dir))
    }
    return byProvider
  }

  /**
   * A complete, scan-free summary of the accepted disk shards. Cold detail
   * reads only what a previous accepted pass persisted; it never starts an
   * OpenCode SQLite pass. Roots come from the current config, so an invalidated
   * account cannot contribute from disk.
   */
  async function diskCacheResult(): Promise<ScanResult> {
    const nowMs = now()
    const cutoff = nowMs - RETENTION_MS
    const [, context, pricing] = await Promise.all([
      ensureProviderCaches(),
      loadScanContext(),
      loadPricing(userData, bundledSnapshot),
    ])
    const roots = await configuredRoots(context.accounts)
    const byProvider = new Map<UsageProviderKind, UsageRecord[]>()
    const sources: UsageSource[] = []
    for (const provider of providers) {
      const allowed = roots.get(provider) ?? new Set<string>()
      const contributions: { key: string; entry: ScanCacheEntry }[] = []
      for (const [key, entry] of cacheFor(provider)) {
        if (entry.provider !== provider || !allowed.has(entry.root)) continue
        contributions.push({ key, entry })
      }
      const signature = viewSignature(provider, contributions)
      const view = buildProviderView(provider, contributions, cutoff, signature)
      byProvider.set(provider, view.records)
      sources.push({
        provider, scannedFiles: 0, skippedFiles: contributions.length, distinctSessions: 0,
        status: view.records.length ? 'ok' : 'missing',
      })
    }
    return {
      byProvider, sources, pricing, readAt: new Date(nowMs).toISOString(), elapsed: 0,
      revisions: `disk:${cacheEpoch}`,
    }
  }

  /**
   * A covering foreground view that still matches the current account/path
   * config, or `undefined`. Serving an overlay never bypasses this check: a
   * config change after publication must not leak the old account's records.
   */
  async function foregroundTarget(query: UsageSummaryInput): Promise<ReadTarget | undefined> {
    const phase = foreground
    if (!phase || !insideForeground(phase, query)) return undefined
    if (!(await phaseIsCurrent(phase))) return undefined
    return foregroundRead(phase)
  }

  /** Join a one-pass full refresh already reading; `undefined` when it failed. */
  async function fullScanTarget(): Promise<ReadTarget | undefined> {
    const running = fullScan
    if (!running) return undefined
    const outcome = await running.catch(() => undefined)
    if (!outcome) return undefined
    return {
      result: outcome.result,
      inventoryByProvider: outcome.result.byProvider,
      inventoryRevisions: outcome.result.revisions,
    }
  }

  /** The last complete accepted snapshot, when one exists. */
  function snapshotTarget(): ReadTarget | undefined {
    const held = snapshot
    if (!held) return undefined
    return { result: held, inventoryByProvider: held.byProvider, inventoryRevisions: held.revisions }
  }

  /**
   * Legacy detail (`getSummary`) never starts a scan. Priority: a covering,
   * config-current foreground view, then the last complete snapshot, then a
   * running one-pass refresh it can join, then the accepted disk cache (a
   * valid, possibly empty, answer).
   */
  async function readWithoutScan(query: UsageSummaryInput): Promise<ReadTarget> {
    const overlay = await foregroundTarget(query)
    if (overlay) return overlay
    const held = snapshotTarget()
    if (held) return held
    const running = await fullScanTarget()
    if (running) return running
    const disk = await diskCacheResult()
    return { result: disk, inventoryByProvider: disk.byProvider, inventoryRevisions: disk.revisions }
  }

  /**
   * Read the current account/path context, dropping everything accepted under a
   * config it no longer matches: a stale snapshot must not answer and a stale
   * task must not be joined. The detached task keeps settling its own writes.
   */
  async function currentRefreshContext(): Promise<ScanContext> {
    const context = await loadScanContext()
    if (snapshot && snapshotSignature !== undefined && snapshotSignature !== context.signature) {
      snapshot = undefined
    }
    if (foreground && foreground.configSignature !== context.signature) foreground = undefined
    return context
  }

  /**
   * The exact range a panel request serves. A non-refresh read follows the
   * overlay, then the complete snapshot, and only scans when the requested
   * range is outside both. A forced refresh always scans the requested range;
   * only an identical in-flight scan is joined.
   */
  async function panelTarget(
    query: UsageSummaryInput,
    refresh: boolean,
    twoPhaseStart: number | undefined,
    coveredUntilMs: number | undefined
  ): Promise<ReadTarget> {
    const context = await currentRefreshContext()
    const wantNarrow = twoPhaseStart !== undefined && coveredUntilMs !== undefined

    if (!refresh) {
      const phase = foreground
      if (phase && phase.configSignature === context.signature) {
        if (insideForeground(phase, query)) return foregroundRead(phase)
      }
      const running = narrowScan
      if (running && running.configSignature === context.signature && insideForeground(running, query)) {
        return await running.promise
      }
      // No overlay at all: a complete snapshot answers without touching disk.
      if (!foreground) {
        const held = snapshotTarget()
        if (held) return held
      }
    } else if (wantNarrow) {
      const running = narrowScan
      if (running && running.configSignature === context.signature && insideForeground(running, query)) {
        return await running.promise
      }
    } else {
      const running = await fullScanTarget()
      if (running) return running
    }

    if (wantNarrow) return runNarrowScan(twoPhaseStart!, coveredUntilMs!, context)
    const result = await refreshAll()
    return { result, inventoryByProvider: result.byProvider, inventoryRevisions: result.revisions }
  }

  /**
   * Model-detail provider refresh. OpenCode on a short view only re-reads its
   * window into the live overlay; every other provider commits its shard and
   * folds into the overlay when one exists. A short OpenCode refresh without a
   * live overlay runs one provider-only narrow pass (a cold ledger refresh, for
   * example) and never a complete 92-day OpenCode read.
   */
  async function providerPanelTarget(
    provider: UsageProviderKind,
    refresh: boolean,
    twoPhaseStart: number | undefined,
    coveredUntilMs: number | undefined
  ): Promise<ReadTarget> {
    const context = await currentRefreshContext()
    const phase = foreground && foreground.configSignature === context.signature ? foreground : undefined
    const wantNarrow = twoPhaseStart !== undefined && coveredUntilMs !== undefined
    if (refresh && provider === 'opencode' && wantNarrow) {
      if (phase) {
        const updated = await refreshOpenCodeForeground(phase, twoPhaseStart!, coveredUntilMs!, context)
        // A stale overlay was dropped and re-read under the current config above;
        // the narrow single-provider pass is still the right fallback here.
        if (updated) return foregroundRead(updated)
      }
      return singleProviderNarrowSnapshot(provider, twoPhaseStart!, coveredUntilMs!, context)
    }
    if (refresh && phase && wantNarrow) {
      if (provider !== 'opencode' && !snapshot) {
        // A cold narrow view has no complete snapshot to merge into: refresh
        // just this provider and keep the overlay answering the short window
        // instead of starting a 92-day pass.
        const updated = await refreshOverlayProvider(provider, phase, context)
        if (updated) return foregroundRead(updated)
      }
    }
    const result = await refreshProviderSnapshot(provider)
    return { result, inventoryByProvider: result.byProvider, inventoryRevisions: result.revisions }
  }

  return {
    /**
     * Preload the disk cache and the local price tables only. The first
     * scoped panel request decides the scan path; warmup never starts a
     * 92-day scan that would block the first foreground frame.
     */
    warmup(): Promise<void> {
      return track((async () => {
        await Promise.all([
          ensureProviderCaches(),
          loadPricing(userData, bundledSnapshot),
          loadOpenCodePricing({ home, env }),
        ])
      })().catch(() => undefined).finally(() => requestDrain()))
    },
    getSummary(input: UsageSummaryInput, refresh = false, refreshProvider?: UsageProviderKind): Promise<UsageSummary> {
      return track((async (): Promise<UsageSummary> => {
        activeSummaries++
        try {
          const query = usageSummaryInputSchema.parse(input)
          // Build the window first so an invalid hourly query still rejects when
          // its aggregation result would have been memoized.
          const window = createUsageAggregation(query)
          const config = readConfig(userData)
          const opencodePricing = loadOpenCodePricing({ home, env })
          let read: ReadTarget
          try {
            if (refresh) {
              if (refreshProvider && !snapshot) {
                read = await singleProviderSnapshot(refreshProvider)
              } else {
                const result = refreshProvider && snapshot
                  ? await refreshProviderSnapshot(refreshProvider)
                  : await refreshAll()
                read = { result, inventoryByProvider: result.byProvider, inventoryRevisions: result.revisions }
              }
            } else {
              let providerOnly: ReadTarget | undefined
              // A held single-provider result answers whenever its config still
              // stands and the query is inside the window it really read. It is
              // consulted with a complete snapshot present too: a narrow ledger
              // refresh is exactly such a result.
              if (refreshProvider) {
                const held = providerOnlySnapshots.get(refreshProvider)
                if (held) {
                  const context = await loadScanContext()
                  if (context.signature !== held.configSignature) {
                    providerOnlySnapshots.delete(refreshProvider)
                  } else if (held.windowStartMs === undefined ||
                    insideForeground({
                      windowStartMs: held.windowStartMs,
                      coveredUntilMs: held.coveredUntilMs!,
                    }, query)) {
                    providerOnly = {
                      result: held.result,
                      inventoryByProvider: held.result.byProvider,
                      inventoryRevisions: held.result.revisions,
                    }
                  }
                }
              }
              // Detail never starts a scan; it joins a running task or reads the
              // accepted disk cache.
              read = providerOnly ?? await readWithoutScan(query)
            }
          } catch (error) {
            // Settle the detached config/pricing reads before rethrowing.
            await Promise.allSettled([config, opencodePricing])
            throw error
          }
          return await summarize(
            query, window, read.result, read.inventoryByProvider, read.inventoryRevisions,
            { config: await config, opencodePricing: await opencodePricing }
          )
        } finally {
          // The summary promise has resolved to the worker; a macrotask drain
          // lets it post before any cache JSON serialization starts.
          activeSummaries--
          requestDrain()
        }
      })())
    },
    /**
     * Main-panel request. This entry point may start a scan without `refresh`:
     * a cold mount has no complete snapshot, no running task and no covering
     * foreground, so it must establish its exact range instead of freezing on
     * an empty disk cache. Legacy detail (`getSummary`) never scans.
     */
    getSummaryPanel(input: UsageSummaryInput, options: UsagePanelOptions = {}): Promise<UsagePanelResult> {
      return track((async (): Promise<UsagePanelResult> => {
        activeSummaries++
        try {
          const query = usageSummaryInputSchema.parse(input)
          const window = createUsageAggregation(query)
          const refresh = options.refresh === true
          const bounds = queryWindowBounds(query)
          const nowMs = now()
          // A forced refresh only scans the window when the caller opts into
          // `twoPhase`; a range read follows the target range itself, so a
          // grown/shrunk view scans on demand even without that flag.
          const narrowStart = narrowWindowStart(query, nowMs)
          const twoPhaseStart = refresh
            ? (options.twoPhase === true ? narrowStart : undefined)
            : narrowStart
          const coveredUntilMs = bounds?.endMs

          if (refresh && options.refreshProvider) {
            const read = await providerPanelTarget(
              options.refreshProvider, refresh, twoPhaseStart, coveredUntilMs
            )
            return {
              summary: await summarize(
                query, window, read.result, read.inventoryByProvider, read.inventoryRevisions
              ),
            }
          }

          // A forced request scans its exact range. A non-forced one follows a
          // covering overlay or the complete snapshot, and only a cold worker
          // (or a range outside the overlay) starts a new on-demand scan.
          const read = await panelTarget(query, refresh, twoPhaseStart, coveredUntilMs)
          return {
            summary: await summarize(
              query, window, read.result, read.inventoryByProvider, read.inventoryRevisions
            ),
          }
        } finally {
          activeSummaries--
          requestDrain()
        }
      })())
    },
    /**
     * Kept for IPC/worker compatibility with SPEC 022: there is no background
     * 92-day task any more, so every refresh id resolves at once.
     */
    async awaitUsageRefresh(_refreshId: string): Promise<void> {
      return
    },
    getPricePresets() {
      return track(loadPricePresets({ userData, bundledSnapshot }))
    },
    drain
  }
}
