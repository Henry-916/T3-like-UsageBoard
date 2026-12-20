import { rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { UsageProviderKind, UsageRecord } from '../../shared/types'
import { readJson, writeJsonAtomic } from '../jsonFile'
import type { JsonlCheckpoint } from './readerContract'

export interface ScanCacheEntry {
  provider: UsageProviderKind
  root: string
  fingerprint: string
  models?: [number, string | null][]
  // Last scanned rowid per SQLite message table, for opencode.db only.
  cursors?: Record<string, number>
  // Contract version of the reader that produced this entry, for opencode.db only.
  readerVersion?: number
  // Claude continuation point; records before it are committed, the rest is `provisional`.
  checkpoint?: JsonlCheckpoint
  // Claude records from the unterminated last line. Never treated as committed.
  provisional?: UsageRecord[]
  records: UsageRecord[]
}

const providers: readonly UsageProviderKind[] = ['antigravity', 'opencode', 'codex', 'claude']
const cacheVersion = 4
const legacyFile = 'scan-cache.json'
const legacyRatesFile = 'litellm-rates-cache.json'

function shardFile(provider: UsageProviderKind): string {
  return `scan-cache-${provider}.json`
}

/**
 * Compact hand-written guards replace per-entry Zod parsing: startup used to
 * spend ~105ms validating 119k records. Anything that does not match the exact
 * retained shape is dropped instead of failing the whole shard.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isProvider(value: unknown): value is UsageProviderKind {
  return typeof value === 'string' && (providers as readonly string[]).includes(value)
}

function isCount(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isText(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

function isTotals(value: unknown): boolean {
  return isPlainObject(value) &&
    isCount(value.uncachedInputTokens) && isCount(value.cachedInputTokens) &&
    isCount(value.cacheCreationTokens) && isCount(value.outputTokens) && isCount(value.reasoningTokens)
}

function isUsageRecord(value: unknown): value is UsageRecord {
  if (!isPlainObject(value)) return false
  if (!isProvider(value.provider) || !isText(value.model)) return false
  if (typeof value.timestampMs !== 'number' || !Number.isFinite(value.timestampMs)) return false
  if (typeof value.sessionId !== 'string' || !isTotals(value.totals)) return false
  if (value.cacheCreation1hTokens !== undefined && !isCount(value.cacheCreation1hTokens)) return false
  if (value.reportedCostUsd !== null &&
    (typeof value.reportedCostUsd !== 'number' || !Number.isFinite(value.reportedCostUsd))) return false
  if (value.speed !== 'standard' && value.speed !== 'fast' && value.speed !== 'ultrafast') return false
  if (value.rateModel !== undefined && !isText(value.rateModel)) return false
  if (value.unresolvedServiceTierTurnId !== undefined && !isText(value.unresolvedServiceTierTurnId)) return false
  if (value.dedupeKey !== null && !isText(value.dedupeKey)) return false
  if (value.antigravity !== undefined) {
    if (!isPlainObject(value.antigravity)) return false
    const extra = value.antigravity
    if (!isCount(extra.modelId) || !isCount(extra.modelQuality) || !isCount(extra.timestampQuality)) return false
    if (!Array.isArray(extra.keys) || !extra.keys.every(isText)) return false
  }
  return true
}

function isCheckpoint(value: unknown): value is JsonlCheckpoint {
  return isPlainObject(value) &&
    isCount(value.version) && isCount(value.byteOffset) && isCount(value.size) &&
    // An empty identity is a valid "unreliable identity" checkpoint: the reader
    // then rereads whole instead of trusting the offset.
    typeof value.identity === 'string' && typeof value.tailHash === 'string'
}

function isCacheEntry(value: unknown): value is ScanCacheEntry {
  if (!isPlainObject(value)) return false
  if (!isProvider(value.provider) || typeof value.root !== 'string' || typeof value.fingerprint !== 'string') return false
  if (value.models !== undefined) {
    if (!Array.isArray(value.models)) return false
    const models: unknown[] = value.models
    if (!models.every((pair) =>
      Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'number' && Number.isFinite(pair[0]) &&
      (pair[1] === null || typeof pair[1] === 'string'))) return false
  }
  if (value.cursors !== undefined) {
    if (!isPlainObject(value.cursors)) return false
    if (!Object.values(value.cursors).every(isCount)) return false
  }
  if (value.readerVersion !== undefined && !isCount(value.readerVersion)) return false
  if (value.checkpoint !== undefined && !isCheckpoint(value.checkpoint)) return false
  if (!Array.isArray(value.records)) return false
  const records: unknown[] = value.records
  if (!records.every(isUsageRecord)) return false
  if (value.provisional !== undefined) {
    if (!Array.isArray(value.provisional) || !value.provisional.every(isUsageRecord)) return false
    // A checkpoint must exist for a provisional tail to be continuable.
    if (value.checkpoint === undefined) return false
  }
  return true
}

function isHeader(value: unknown): value is { version: number; files: Record<string, unknown> } {
  return isPlainObject(value) && value.version === cacheVersion && isPlainObject(value.files)
}

async function readShard(userData: string, provider: UsageProviderKind): Promise<{
  found: boolean
  valid: boolean
  entries: [string, ScanCacheEntry][]
}> {
  let raw: unknown
  try {
    raw = await readJson(join(userData, shardFile(provider)))
  } catch {
    return { found: false, valid: false, entries: [] }
  }
  if (!isHeader(raw)) return { found: true, valid: false, entries: [] }
  const entries: [string, ScanCacheEntry][] = []
  for (const [key, entry] of Object.entries(raw.files)) {
    if (isCacheEntry(entry) && entry.provider === provider) entries.push([key, entry])
  }
  return { found: true, valid: true, entries }
}

/**
 * Read one provider shard only. Another provider's shard (especially a huge
 * Antigravity shard) is never opened by this path.
 */
export async function readProviderScanCache(
  userData: string,
  provider: UsageProviderKind
): Promise<{ entries: Map<string, ScanCacheEntry>; valid: boolean }> {
  const shard = await readShard(userData, provider)
  const entries = new Map<string, ScanCacheEntry>()
  for (const [key, entry] of shard.entries) entries.set(key, entry)
  return { entries, valid: shard.found && shard.valid }
}

/** Import a v4 monolith only for providers that have no shard yet. */
async function readLegacy(userData: string): Promise<[string, ScanCacheEntry][] | undefined> {
  let raw: unknown
  try {
    raw = await readJson(join(userData, legacyFile))
  } catch {
    return undefined
  }
  if (!isHeader(raw)) return undefined
  const entries: [string, ScanCacheEntry][] = []
  for (const [key, entry] of Object.entries(raw.files)) {
    if (isCacheEntry(entry)) entries.push([key, entry])
  }
  return entries
}

function entriesFor(cache: Map<string, ScanCacheEntry>, provider: UsageProviderKind): [string, ScanCacheEntry][] {
  const entries: [string, ScanCacheEntry][] = []
  for (const [key, entry] of cache) {
    if (entry.provider === provider) entries.push([key, entry])
  }
  return entries
}

function shardPayload(cache: Map<string, ScanCacheEntry>, provider: UsageProviderKind) {
  return { version: cacheVersion, files: Object.fromEntries(entriesFor(cache, provider)) }
}

export interface ScanCacheReadOptions {
  /**
   * Defer the one-time legacy split. The callback receives a function that
   * writes still-missing provider shards from the newest cache state and
   * removes the monolith only after every write succeeds. Without it the split
   * runs inline (direct readers and tests keep the eager behavior).
   */
  deferMigration?: (migrate: (latest: Map<string, ScanCacheEntry>) => Promise<void>) => void
}

/** Write only shards no other writer has produced, then retire the monolith. */
async function migrateLegacyShards(
  userData: string,
  latest: Map<string, ScanCacheEntry>,
  missing: ReadonlySet<UsageProviderKind>
): Promise<void> {
  const targets: UsageProviderKind[] = []
  for (const provider of missing) {
    // An invalid shard must be overwritten; a valid one means a newer writer
    // beat this migration and its data wins.
    const current = await readShard(userData, provider)
    if (!(current.found && current.valid)) targets.push(provider)
  }
  if (targets.length) {
    await Promise.all(targets.map((provider) => writeProviderScanCache(userData, latest, provider)))
  }
  await rm(join(userData, legacyFile), { force: true })
}

/**
 * Read every provider shard once, in parallel, then fold canonical order. The
 * first start after an upgrade also imports the old monolith; the caller may
 * defer the split so a cold summary never waits on its serialization.
 */
export async function readScanCache(
  userData: string,
  options: ScanCacheReadOptions = {}
): Promise<Map<string, ScanCacheEntry>> {
  const cache = new Map<string, ScanCacheEntry>()
  const shards = await Promise.all(providers.map((provider) => readShard(userData, provider)))
  const missing = new Set<UsageProviderKind>()
  for (let index = 0; index < providers.length; index++) {
    const provider = providers[index]
    if (!(shards[index].found && shards[index].valid)) missing.add(provider)
    for (const [key, entry] of shards[index].entries) cache.set(key, entry)
  }
  if (missing.size) {
    const legacy = await readLegacy(userData)
    if (legacy) {
      for (const [key, entry] of legacy) {
        if (missing.has(entry.provider)) cache.set(key, entry)
      }
      const migrate = (latest: Map<string, ScanCacheEntry> = cache) => migrateLegacyShards(userData, latest, missing)
      if (options.deferMigration) options.deferMigration(migrate)
      else await migrate(cache).catch(() => { /* Keep the monolith; the next cold start retries. */ })
    }
  } else {
    // Every shard is valid, so a leftover monolith (crash before unlink, or a
    // failed unlink) can be retired without parsing it again.
    await rm(join(userData, legacyFile), { force: true }).catch(() => undefined)
  }
  void rm(join(userData, legacyRatesFile), { force: true }).catch(() => undefined)
  return cache
}

/** Rewrite one provider shard from the authoritative in-memory slice. */
export function writeProviderScanCache(
  userData: string,
  cache: Map<string, ScanCacheEntry>,
  provider: UsageProviderKind
): Promise<void> {
  return writeJsonAtomic(join(userData, shardFile(provider)), shardPayload(cache, provider))
}

/** Full write kept for compatibility; the service only writes dirty shards. */
export async function writeScanCache(userData: string, cache: Map<string, ScanCacheEntry>): Promise<void> {
  await Promise.all(providers.map((provider) => writeProviderScanCache(userData, cache, provider)))
  await rm(join(userData, legacyFile), { force: true }).catch(() => undefined)
}

function statKey(info: Awaited<ReturnType<typeof stat>>): string {
  return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':')
}

export async function fileFingerprint(path: string, sqlite: boolean): Promise<string> {
  const main = statKey(await stat(path))
  if (!sqlite) return main
  const wal = await stat(`${path}-wal`).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  })
  // Opening a SQLite database read-only may create a 0-byte `-wal`. Both "no
  // WAL" and "empty WAL" must produce the same fingerprint, or every unchanged
  // database would be rescanned once its checkpointed WAL is recreated. A
  // non-empty WAL (and a truncation back to 0) still changes the fingerprint.
  return `${main}|${wal && wal.size > 0 ? statKey(wal) : ''}`
}
