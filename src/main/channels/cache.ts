import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  channelDefinitionIdSchema,
  channelInstanceIdSchema,
  quotaMetricSchema
} from '../../shared/channelTypes'
import type { QuotaMetric } from '../../shared/channelTypes'
import { writeJsonAtomic } from '../jsonFile'

const CACHE_VERSION = 1

export interface CachedChannelReading {
  instanceId: string
  channelId: string
  metric: QuotaMetric
  lastSuccessAt: string
  credentialFingerprint?: string
}

export interface ChannelsCacheStore {
  /** Reads the cache once and immediately drops expired vouchers. */
  load: () => Promise<void>
  readings: () => CachedChannelReading[]
  get: (instanceId: string) => CachedChannelReading | undefined
  set: (reading: CachedChannelReading) => void
  delete: (instanceId: string) => void
  /** Recomputes stored voucher metrics in place; true when anything changed. */
  pruneExpiredVouchers: (nowMs: number) => boolean
  /** Serialized atomic write; rejects on I/O errors. */
  persist: () => Promise<void>
}

export interface ChannelsCacheStoreOptions {
  userData: string
  writeCache?: (file: string, value: unknown) => Promise<void>
  /** Read/expiry clock; the service injects its own testable clock. */
  now?: () => number
  /** When provided, rows naming an uninstalled channel are ignored. */
  knownChannelIds?: readonly string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isIsoish(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function sumCents(values: readonly string[]): string {
  let total = 0n
  for (const value of values) total += BigInt(value)
  return total.toString()
}

/**
 * Drops coupons whose expiry has passed and recomputes the totals. Returns the
 * same object when nothing changed so callers can detect a no-op by identity.
 */
export function pruneExpiredVoucherMetric(metric: QuotaMetric, nowMs: number): QuotaMetric {
  if (metric.kind !== 'expiring_vouchers') return metric
  const kept = metric.items.filter((item) => {
    const expiresAt = Date.parse(item.expiresAt)
    return Number.isFinite(expiresAt) && expiresAt > nowMs
  })
  if (kept.length === metric.items.length) return metric
  return {
    ...metric,
    totalBalanceCents: sumCents(kept.map((item) => item.balanceCents)),
    totalNominalCents: sumCents(kept.map((item) => item.nominalCents)),
    items: kept
  }
}

export function createChannelsCacheStore(options: ChannelsCacheStoreOptions): ChannelsCacheStore {
  const file = join(options.userData, 'channels-cache.json')
  const write = options.writeCache ?? writeJsonAtomic
  const now = options.now ?? (() => Date.now())
  const knownChannelIds = options.knownChannelIds ? new Set(options.knownChannelIds) : null
  const entries = new Map<string, CachedChannelReading>()
  let loading: Promise<void> | null = null
  let queue: Promise<unknown> = Promise.resolve()

  async function readOnce(): Promise<void> {
    let raw: unknown = null
    try {
      raw = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, '')) as unknown
    } catch {
      raw = null
    }
    // A cache from an unknown schema is never projected; it is rebuilt on the
    // next successful request instead of guessing at old field meanings.
    const source = isRecord(raw) && raw.version === CACHE_VERSION ? raw : {}
    const rows = isRecord(source.entries) ? Object.entries(source.entries) : []
    for (const [key, row] of rows) {
      if (!isRecord(row)) continue
      const instance = channelInstanceIdSchema.safeParse(row.instanceId)
      const channel = channelDefinitionIdSchema.safeParse(row.channelId)
      if (!instance.success || !channel.success) continue
      // The map key is the identity used by the service; a mismatch is damage.
      if (key !== instance.data) continue
      if (knownChannelIds && !knownChannelIds.has(channel.data)) continue
      if (!isIsoish(row.lastSuccessAt)) continue
      // The metric goes through the same schema the engine emits, so a cache
      // edited on disk can never smuggle an out-of-range reading into the UI.
      const metric = quotaMetricSchema.safeParse(row.metric)
      if (!metric.success) continue
      const credentialFingerprint =
        typeof row.credentialFingerprint === 'string' && row.credentialFingerprint.length > 0
          ? row.credentialFingerprint
          : undefined
      entries.set(instance.data, {
        instanceId: instance.data,
        channelId: channel.data,
        metric: metric.data,
        lastSuccessAt: row.lastSuccessAt,
        ...(credentialFingerprint ? { credentialFingerprint } : {})
      })
    }
    if (pruneExpiredVouchers(now())) await persist().catch(() => undefined)
  }

  function pruneExpiredVouchers(nowMs: number): boolean {
    let changed = false
    for (const reading of entries.values()) {
      const pruned = pruneExpiredVoucherMetric(reading.metric, nowMs)
      if (pruned === reading.metric) continue
      reading.metric = pruned
      changed = true
    }
    return changed
  }

  function snapshot(): unknown {
    const rows: Record<string, CachedChannelReading> = {}
    for (const [id, reading] of entries) rows[id] = reading
    return { version: CACHE_VERSION, entries: rows }
  }

  function persist(): Promise<void> {
    const task = queue
      .catch(() => undefined)
      .then(() => write(file, snapshot()))
    queue = task
    return task
  }

  function load(): Promise<void> {
    loading ??= readOnce()
    return loading
  }

  return {
    load,
    readings: () => [...entries.values()].map((reading) => ({ ...reading })),
    get: (instanceId) => entries.get(instanceId),
    set: (reading) => { entries.set(reading.instanceId, { ...reading } ) },
    delete: (instanceId) => { entries.delete(instanceId) },
    pruneExpiredVouchers,
    persist
  }
}
