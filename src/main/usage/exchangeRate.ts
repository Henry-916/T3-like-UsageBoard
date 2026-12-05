import { join } from 'node:path'
import { DEFAULT_USD_TO_CNY_RATE } from '../../shared/types'
import type { ExchangeRateSnapshot } from '../../shared/types'
import { readJson, writeJsonAtomic } from '../jsonFile'

export { DEFAULT_USD_TO_CNY_RATE }

export const EXCHANGE_RATE_TTL_MS = 24 * 60 * 60 * 1000
const REQUEST_TIMEOUT_MS = 8_000
const RETRY_AFTER_FAILURE_MS = 5 * 60 * 1000

const RATE_SOURCES = [
  'https://open.er-api.com/v6/latest/USD',
  'https://api.frankfurter.dev/v1/latest?from=USD&to=CNY'
] as const

type FetchLike = (url: string, init: { signal: AbortSignal }) => Promise<{
  ok: boolean
  json(): Promise<unknown>
}>

export interface ExchangeRateService {
  /** Memory or disk cache immediately; a stale cache refreshes quietly in the background. */
  getSnapshot(): Promise<ExchangeRateSnapshot>
  /** Forces one network refresh, keeping the current value on failure. Never rejects. */
  refresh(): Promise<ExchangeRateSnapshot>
}

interface Options {
  userData: string
  fetch?: FetchLike
  now?: () => number
  onUpdated?: (snapshot: ExchangeRateSnapshot) => void
}

function isValidRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 1 && value < 20
}

const roundAutomaticRate = (rate: number) => Math.round(rate * 100) / 100

function snapshotFromCache(raw: unknown): ExchangeRateSnapshot | null {
  if (typeof raw !== 'object' || raw === null) return null
  const row = raw as Record<string, unknown>
  if (!isValidRate(row.usdToCny) || typeof row.fetchedAt !== 'string') return null
  if (!Number.isFinite(Date.parse(row.fetchedAt))) return null
  return { usdToCny: roundAutomaticRate(row.usdToCny), source: 'cached', fetchedAt: row.fetchedAt }
}

export function createExchangeRateService(options: Options): ExchangeRateService {
  const { userData, now = Date.now, onUpdated } = options
  const fetchImpl: FetchLike = options.fetch ?? ((url, init) => fetch(url, init))
  const cacheFile = join(userData, 'exchange-rate.json')

  let snapshot: ExchangeRateSnapshot = {
    usdToCny: DEFAULT_USD_TO_CNY_RATE,
    source: 'fallback',
    fetchedAt: null
  }
  let loaded: Promise<void> | undefined
  let nextAttemptAt = 0
  let inflight: Promise<ExchangeRateSnapshot> | undefined

  async function readCache(): Promise<void> {
    try {
      const cached = snapshotFromCache(await readJson(cacheFile))
      if (cached) snapshot = cached
    } catch { /* No usable cache: the fallback rate stays in place. */ }
  }

  function ensureLoaded(): Promise<void> {
    loaded ??= readCache()
    return loaded
  }

  /** Age is derived on every read, so a process open for days still revalidates. */
  function isStale(): boolean {
    if (snapshot.source === 'fallback' || snapshot.fetchedAt === null) return true
    const fetchedAt = Date.parse(snapshot.fetchedAt)
    if (!Number.isFinite(fetchedAt)) return true
    const age = now() - fetchedAt
    // A clock moved backwards also counts as stale.
    return !(age >= 0 && age <= EXCHANGE_RATE_TTL_MS)
  }

  async function fetchRate(url: string): Promise<number | null> {
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
      if (!response.ok) return null
      const body = await response.json()
      if (typeof body !== 'object' || body === null) return null
      const rates = (body as Record<string, unknown>).rates
      if (typeof rates !== 'object' || rates === null) return null
      const rate = (rates as Record<string, unknown>).CNY
      return isValidRate(rate) ? roundAutomaticRate(rate) : null
    } catch {
      return null
    }
  }

  async function runRefresh(): Promise<ExchangeRateSnapshot> {
    for (const url of RATE_SOURCES) {
      const rate = await fetchRate(url)
      if (rate === null) continue
      const fetchedAt = new Date(now()).toISOString()
      const next: ExchangeRateSnapshot = { usdToCny: rate, source: 'live', fetchedAt }
      snapshot = next
      nextAttemptAt = 0
      await writeJsonAtomic(cacheFile, { usdToCny: rate, fetchedAt }).catch(() => undefined)
      try { onUpdated?.(next) } catch { /* A listener failure must not lose the rate. */ }
      return next
    }
    // Every source failed: keep the cached or fallback value and avoid hammering the network.
    nextAttemptAt = now() + RETRY_AFTER_FAILURE_MS
    return snapshot
  }

  function startRefresh(): Promise<ExchangeRateSnapshot> {
    inflight ??= runRefresh().finally(() => { inflight = undefined })
    return inflight
  }

  async function getSnapshot(): Promise<ExchangeRateSnapshot> {
    await ensureLoaded()
    if (isStale() && !inflight && now() >= nextAttemptAt) {
      void startRefresh().catch(() => undefined)
    }
    return snapshot
  }

  async function refresh(): Promise<ExchangeRateSnapshot> {
    await ensureLoaded()
    return startRefresh()
  }

  return { getSnapshot, refresh }
}
