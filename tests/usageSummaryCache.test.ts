import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetModelsDevState } from '../src/main/usage/modelsDev'
import { createUsageService } from '../src/main/usage/service'
import { readConfig, writeConfig } from '../src/main/configStore'
import {
  readCachedUiHints, readCachedUsageSummary, writeCachedUiHints, writeCachedUsageSummary
} from '../src/renderer/rendererSnapshotCache'
import { useAppPreferences } from '../src/renderer/hooks/useAppPreferences'
import { useUsageData } from '../src/renderer/hooks/useUsageData'
import { makeUsageQuery, type UsageRange } from '../src/renderer/usagePresentation'
import type {
  AppPreferencesPatch, AppPreferencesSnapshot, UsageSummary, UsageSummaryInput
} from '../src/shared/types'

/** Parks one config read so a provider commit can land mid-assembly. */
const configGate = vi.hoisted(() => ({
  calls: 0,
  at: -1,
  wait: undefined as (() => Promise<void>) | undefined,
}))

vi.mock('../src/main/configStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/configStore')>()
  return {
    ...actual,
    async readConfig(userData: string) {
      const index = configGate.calls++
      if (index === configGate.at && configGate.wait) await configGate.wait()
      return actual.readConfig(userData)
    },
  }
})
const cleanups: (() => Promise<void>)[] = []

beforeEach(() => {
  resetModelsDevState()
  configGate.calls = 0
  configGate.at = -1
  configGate.wait = undefined
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  resetModelsDevState()
  configGate.at = -1
  configGate.wait = undefined
  vi.unstubAllGlobals()
})

const line = (id: string, timestamp: string, input = 100): string => JSON.stringify({
  type: 'assistant', timestamp, requestId: id, sessionId: 'sess',
  message: { id, model: 'claude-sonnet-4-6', usage: { input_tokens: input, output_tokens: 10 } },
}) + '\n'

async function fixture(): Promise<{
  userData: string
  transcript: string
  options: Parameters<typeof createUsageService>[0]
}> {
  const home = await mkdtemp(join(tmpdir(), 'usage-summary-cache-'))
  cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }))
  const userData = join(home, 'app')
  const claudeDir = join(home, 'claude-data')
  const projects = join(claudeDir, 'projects')
  await mkdir(projects, { recursive: true })
  const transcript = join(projects, 'session.jsonl')
  await writeFile(transcript, line('req-1', '2026-11-22T11:00:00Z'))
  const config = await readConfig(userData)
  config.accounts = [{ id: 'claude', provider: 'claude', displayName: 'Claude', dataDir: claudeDir }]
  await writeConfig(userData, config)
  return {
    userData, transcript,
    options: {
      home, env: {}, userData, now: () => Date.parse('2026-11-24T00:00:00Z'),
      bundledSnapshot: resolve('resources/models-dev-snapshot.json'),
    },
  }
}

const query = { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'UTC' } as const

describe('getSummary memo', () => {
  it('reuses aggregation and inventory for the same inputs and refreshes readAt only', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    const { options } = await fixture()
    let clock = Date.parse('2026-11-24T00:00:00Z')
    const service = createUsageService({ ...options, now: () => clock })

    const first = await service.getSummary(query, true)
    expect(first.buckets).toHaveLength(1)
    clock += 1_000
    const refreshed = await service.getSummary(query, true)
    expect(refreshed.buckets).toBe(first.buckets)
    expect(refreshed.modelPrices).toBe(first.modelPrices)
    expect(refreshed.seenModels).toBe(first.seenModels)
    expect(refreshed.readAt).not.toBe(first.readAt)
    // A refresh still verifies the sources.
    expect(refreshed.sources.find(source => source.provider === 'claude')).toMatchObject({
      scannedFiles: 0, skippedFiles: 1,
    })

    // A different query window never reuses the buckets, but the inventory is shared.
    const narrow = await service.getSummary({ sinceDay: '2026-11-23', untilDay: '2026-11-24', timeZone: 'UTC' })
    expect(narrow.buckets).toEqual([])
    expect(narrow.buckets).not.toBe(first.buckets)
    expect(narrow.seenModels).toBe(first.seenModels)
  })

  it('keeps exact hour anchors distinct instead of rounding them together', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    const { options } = await fixture()
    const service = createUsageService(options)
    const exact = (start: string, end: string) => ({
      sinceDay: '2026-11-22', untilDay: '2026-11-22', timeZone: 'UTC',
      resolution: 'hour' as const, sinceTime: start, untilTime: end,
    })

    const before = await service.getSummary(exact('2026-11-22T10:00:00Z', '2026-11-22T11:00:00Z'), true)
    const inside = await service.getSummary(exact('2026-11-22T11:00:00Z', '2026-11-22T11:30:00Z'))
    expect(before.buckets).toEqual([])
    expect(inside.buckets).toHaveLength(1)
    expect(inside.buckets[0]).toMatchObject({ hourStart: '2026-11-22T11:00:00.000Z' })
    // The adjacent window has a different key even though both sit in hour 11.
    const laterInSameHour = await service.getSummary(exact('2026-11-22T11:30:00Z', '2026-11-22T12:00:00Z'))
    expect(laterInSameHour.buckets).toEqual([])
    expect(laterInSameHour.buckets).not.toBe(inside.buckets)
  })

  it('invalidates on override, rate and provider data changes', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    const { transcript, options } = await fixture()
    const service = createUsageService(options)

    const first = await service.getSummary(query, true)
    expect(first.buckets[0].costSource).toBe('modelPriced')

    // A user override reprices through a new overrides object identity.
    const config = await readConfig(options.userData)
    config.priceOverrides = {
      'claude-sonnet-4-6': { inputCostPerMillionTokens: 1000, outputCostPerMillionTokens: 1000 },
    }
    await writeConfig(options.userData, config)
    const repriced = await service.getSummary(query)
    expect(repriced.buckets).not.toBe(first.buckets)
    expect(repriced.buckets[0].costUsd).toBeCloseTo(0.11, 10)
    expect(repriced.seenModels).not.toBe(first.seenModels)
    expect(repriced.seenModels).toEqual(first.seenModels)

    // Restoring the config returns to the original aggregation inputs.
    config.priceOverrides = {}
    await writeConfig(options.userData, config)
    const restored = await service.getSummary(query)
    expect(restored.buckets).toEqual(first.buckets)

    // New provider data is a new revision, so the aggregation and inventory move.
    await writeFile(transcript, line('req-1', '2026-11-22T11:00:00Z') + line('req-2', '2026-11-22T11:05:00Z'))
    const grown = await service.getSummary(query, true)
    expect(grown.buckets[0].records).toBe(2)
    expect(grown.buckets).not.toBe(restored.buckets)
    expect(grown.seenModels).not.toBe(restored.seenModels)
    expect(grown.seenModelTokens).toEqual({ 'claude-sonnet-4-6': 220 })
  })

  it('never lends a newer data revision to an older accepted scan result', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    const { transcript, options } = await fixture()
    const service = createUsageService(options)

    // Park the first summary after its scan is accepted but before its config
    // read resolves, then let a provider commit land in that window.
    configGate.calls = 0
    configGate.at = 0
    let release!: () => void
    configGate.wait = () => new Promise<void>((done) => { release = done })

    const full = service.getSummary(query, true)
    // Sharing the in-flight scan tells us when it has been accepted.
    await service.getSummary(query)

    await writeFile(transcript, line('req-1', '2026-11-22T11:00:00Z') + line('req-2', '2026-11-22T11:05:00Z'))
    const local = await service.getSummary(
      { sinceDay: '2026-11-23', untilDay: '2026-11-24', timeZone: 'UTC' }, true, 'claude'
    )
    expect(local.buckets).toEqual([])

    release()
    const stale = await full
    // The parked summary keeps the data it accepted (one record).
    expect(stale.buckets.find(bucket => bucket.provider === 'claude')?.records).toBe(1)

    // The newer snapshot must not hit a memo stored with its revision for the
    // older records: it recomputes and sees both lines.
    const settled = await service.getSummary(query)
    expect(settled.buckets.find(bucket => bucket.provider === 'claude')?.records).toBe(2)
  }, 20_000)
})

// --- SPEC 021: renderer first-frame snapshot cache (SWR) -------------------

const reactHooks = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as Array<() => void | (() => void)>
}))

vi.mock('react', () => ({
  useCallback: (callback: unknown) => callback,
  useRef(initial: unknown) {
    const index = reactHooks.cursor++
    return reactHooks.slots[index] ??= { current: initial }
  },
  useState<T>(initial?: T | (() => T)) {
    const index = reactHooks.cursor++
    if (!(index in reactHooks.slots)) {
      reactHooks.slots[index] = typeof initial === 'function' ? (initial as () => T)() : initial
    }
    const setState = (value: T | ((previous: T) => T)) => {
      reactHooks.slots[index] = typeof value === 'function'
        ? (value as (previous: T) => T)(reactHooks.slots[index] as T)
        : value
    }
    return [reactHooks.slots[index] as T, setState] as const
  },
  useEffect(effect: () => void | (() => void)) { reactHooks.effects.push(effect) },
  useEffectEvent<T>(callback: T) { return callback }
}))

const cacheKey = 'usageBoard:summaryCache:v1'
const hintsKey = 'usageBoard:uiHints:v1'

class MemoryStorage {
  readonly values = new Map<string, string>()
  readonly getItem = vi.fn((key: string) => this.values.get(key) ?? null)
  readonly setItem = vi.fn((key: string, value: string) => { this.values.set(key, value) })
  readonly removeItem = vi.fn((key: string) => { this.values.delete(key) })
}

function installStorage(value: MemoryStorage | undefined) {
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value })
}

type HookDeferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function hookDeferred<T>(): HookDeferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

async function settle() {
  for (let index = 0; index < 6; index++) await Promise.resolve()
}

function cacheRangeQuery(range: UsageRange): UsageSummaryInput {
  if (range === '24h') {
    return {
      sinceDay: '2026-12-01', untilDay: '2026-12-02', timeZone: 'UTC', resolution: 'hour',
      sinceTime: '2026-12-01T00:00:00.000Z', untilTime: '2026-12-02T00:00:00.000Z'
    }
  }
  return { sinceDay: '2026-11-01', untilDay: '2026-12-02', timeZone: 'UTC', resolution: 'day' }
}

function cachedSummary(range: UsageRange, readAt = '2026-12-02T00:00:00.000Z'): UsageSummary {
  return {
    readAt, timeZone: 'UTC', sinceDay: '2026-11-01', untilDay: '2026-12-02',
    buckets: [], sources: [],
    pricing: { status: 'cached', source: 'models.dev', fetchedAt: null, knownModels: 0 },
    scanDurationMs: 1, modelPrices: {}
  }
}

const mainPreferences: AppPreferencesSnapshot = {
  launchAtLogin: false, startToTray: true, showCurrencySwitch: true, currency: 'USD',
  customUsdToCnyRate: null,
  exchangeRate: { usdToCny: 6.9, source: 'live', fetchedAt: '2026-12-09T00:00:00.000Z' }
}

describe('renderer snapshot cache', () => {
  let originalLocalStorage: PropertyDescriptor | undefined
  let storage: MemoryStorage
  const hookCleanups: Array<() => void> = []

  beforeEach(() => {
    originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    storage = new MemoryStorage()
    installStorage(storage)
    reactHooks.slots.length = 0
    reactHooks.cursor = 0
    reactHooks.effects.length = 0
  })

  afterEach(() => {
    for (const cleanup of hookCleanups.splice(0)) cleanup()
    if (originalLocalStorage) Object.defineProperty(globalThis, 'localStorage', originalLocalStorage)
    else Reflect.deleteProperty(globalThis, 'localStorage')
    reactHooks.slots.length = 0
    reactHooks.cursor = 0
    reactHooks.effects.length = 0
    vi.unstubAllGlobals()
  })

  function seedSummary(range: UsageRange, summary = cachedSummary(range), query = cacheRangeQuery(range)) {
    writeCachedUsageSummary(range, query, summary)
    return { summary, query }
  }

  it('stores multiple ranges side by side with paired query and summary', () => {
    const ranges: UsageRange[] = ['24h', '7d', '30d', '90d']
    const seeded = ranges.map((range, index) => {
      const summary = cachedSummary(range, `2026-12-0${index + 1}T00:00:00.000Z`)
      const query = cacheRangeQuery(range)
      writeCachedUsageSummary(range, query, summary)
      return { range, summary, query }
    })

    const raw = JSON.parse(storage.values.get(cacheKey)!) as Record<string, { savedAt: number }>
    for (const { range, summary, query } of seeded) {
      expect(readCachedUsageSummary(range)).toEqual({ query, summary })
      expect(Number.isFinite(raw[range].savedAt)).toBe(true)
    }

    // Rewriting one range keeps every other entry intact.
    const replacement = cachedSummary('7d', '2026-12-09T00:00:00.000Z')
    writeCachedUsageSummary('7d', cacheRangeQuery('7d'), replacement)
    expect(readCachedUsageSummary('7d')).toEqual({ query: cacheRangeQuery('7d'), summary: replacement })
    expect(readCachedUsageSummary('24h')!.summary).toEqual(seeded[0].summary)
    expect(readCachedUsageSummary('30d')!.summary).toEqual(seeded[2].summary)
    expect(readCachedUsageSummary('90d')!.summary).toEqual(seeded[3].summary)
  })

  it('removes corrupt store JSON and degrades to no cache', () => {
    storage.values.set(cacheKey, '{"30d":')
    expect(readCachedUsageSummary('30d')).toBeNull()
    expect(storage.removeItem).toHaveBeenCalledWith(cacheKey)
    expect(storage.values.has(cacheKey)).toBe(false)

    // A non-object top level is rejected without throwing.
    storage.values.set(cacheKey, 'null')
    expect(readCachedUsageSummary('30d')).toBeNull()
  })

  it('rejects entries with missing or invalid fields', () => {
    const baseEntry = () => ({
      query: cacheRangeQuery('30d') as Record<string, unknown>,
      summary: cachedSummary('30d') as unknown as Record<string, unknown>,
      savedAt: 1_766_000_000_000 as unknown
    })
    const cases: Array<[string, (entry: Record<string, any>) => void]> = [
      ['missing query', entry => { delete entry.query }],
      ['numeric sinceDay', entry => { entry.query.sinceDay = 20_261_201 }],
      ['missing untilDay', entry => { delete entry.query.untilDay }],
      ['missing query time zone', entry => { delete entry.query.timeZone }],
      ['missing readAt', entry => { delete entry.summary.readAt }],
      ['numeric summary sinceDay', entry => { entry.summary.sinceDay = 1 }],
      ['missing summary untilDay', entry => { delete entry.summary.untilDay }],
      ['missing summary time zone', entry => { delete entry.summary.timeZone }],
      ['non-array buckets', entry => { entry.summary.buckets = {} }],
      ['non-array sources', entry => { entry.summary.sources = {} }],
      ['null pricing', entry => { entry.summary.pricing = null }],
      ['array pricing', entry => { entry.summary.pricing = [] }],
      ['null modelPrices', entry => { entry.summary.modelPrices = null }],
      ['array modelPrices', entry => { entry.summary.modelPrices = [] }],
      ['string savedAt', entry => { entry.savedAt = 'now' }],
      ['missing savedAt', entry => { delete entry.savedAt }]
    ]

    for (const [label, mutate] of cases) {
      const entry = baseEntry()
      mutate(entry)
      storage.values.set(cacheKey, JSON.stringify({ '30d': entry }))
      expect(readCachedUsageSummary('30d'), label).toBeNull()
    }
  })

  it('keeps valid ranges readable when a sibling entry is corrupt', () => {
    const valid = { query: cacheRangeQuery('24h'), summary: cachedSummary('24h'), savedAt: 1 }
    const invalid = { query: cacheRangeQuery('30d'), summary: cachedSummary('30d'), savedAt: 1 }
    ;(invalid.summary as unknown as Record<string, unknown>).buckets = 'not-an-array'
    storage.values.set(cacheKey, JSON.stringify({ '24h': valid, '30d': invalid }))

    expect(readCachedUsageSummary('24h')).toEqual({ query: valid.query, summary: valid.summary })
    expect(readCachedUsageSummary('30d')).toBeNull()
  })

  it('degrades silently when localStorage is missing or blocked', () => {
    installStorage(undefined)
    expect(readCachedUsageSummary('30d')).toBeNull()
    expect(readCachedUiHints()).toEqual({})
    expect(() => writeCachedUsageSummary('30d', cacheRangeQuery('30d'), cachedSummary('30d'))).not.toThrow()
    expect(() => writeCachedUiHints({ currency: 'CNY' })).not.toThrow()

    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() { throw new Error('storage blocked') }
    })
    expect(readCachedUsageSummary('30d')).toBeNull()
    expect(readCachedUiHints()).toEqual({})
    expect(() => writeCachedUsageSummary('30d', cacheRangeQuery('30d'), cachedSummary('30d'))).not.toThrow()
    expect(() => writeCachedUiHints({ currency: 'CNY' })).not.toThrow()
  })

  it('retries with just the current range when the full store exceeds the quota', () => {
    writeCachedUsageSummary('24h', cacheRangeQuery('24h'), cachedSummary('24h'))
    const quota = Object.assign(new Error('quota exceeded'), { name: 'QuotaExceededError' })
    storage.setItem.mockImplementationOnce(() => { throw quota })

    const summary = cachedSummary('7d')
    writeCachedUsageSummary('7d', cacheRangeQuery('7d'), summary)

    const stored = JSON.parse(storage.values.get(cacheKey)!) as Record<string, { summary: UsageSummary }>
    expect(Object.keys(stored)).toEqual(['7d'])
    expect(stored['7d'].summary).toEqual(summary)
  })

  it('stays silent when even the single-entry write fails', () => {
    writeCachedUsageSummary('24h', cacheRangeQuery('24h'), cachedSummary('24h'))
    const before = storage.values.get(cacheKey)
    storage.setItem.mockImplementation(() => { throw new Error('quota exceeded') })

    expect(() => writeCachedUsageSummary('7d', cacheRangeQuery('7d'), cachedSummary('7d'))).not.toThrow()
    expect(storage.values.get(cacheKey)).toBe(before)
  })

  it('round-trips a full uiHints whitelist and merges patches', () => {
    writeCachedUiHints({
      window: '7d', tab: 'tokens', hiddenProviders: ['claude', 'codex'], currency: 'CNY',
      showCurrencySwitch: false, customUsdToCnyRate: 7.25, exchangeRateUsdToCny: 7.1
    })
    expect(readCachedUiHints()).toEqual({
      window: '7d', tab: 'tokens', hiddenProviders: ['claude', 'codex'], currency: 'CNY',
      showCurrencySwitch: false, customUsdToCnyRate: 7.25, exchangeRateUsdToCny: 7.1
    })

    writeCachedUiHints({ currency: 'USD' })
    expect(readCachedUiHints()).toMatchObject({
      window: '7d', tab: 'tokens', hiddenProviders: ['claude', 'codex'], currency: 'USD',
      showCurrencySwitch: false, customUsdToCnyRate: 7.25, exchangeRateUsdToCny: 7.1
    })
  })

  it('drops invalid uiHint fields instead of persisting them', () => {
    writeCachedUiHints({
      window: '1y' as never,
      tab: 'reports' as never,
      hiddenProviders: ['claude', 'gemini'] as never,
      currency: 'EUR' as never,
      showCurrencySwitch: 'no' as never,
      customUsdToCnyRate: 0,
      exchangeRateUsdToCny: Number.POSITIVE_INFINITY
    })
    expect(readCachedUiHints()).toEqual({})
  })

  it.each<[number, boolean]>([[0, false], [-1, false], [1000.1, false], [0.5, true], [1000, true]])(
    'validates the manual rate %s', (rate, valid) => {
      writeCachedUiHints({ customUsdToCnyRate: rate })
      expect(readCachedUiHints()).toEqual(valid ? { customUsdToCnyRate: rate } : {})
    }
  )

  it('ignores non-whitelisted hint fields and clears corrupt hint JSON', () => {
    storage.values.set(hintsKey, JSON.stringify({ window: '7d', launchAtLogin: true, startToTray: false }))
    expect(readCachedUiHints()).toEqual({ window: '7d' })

    storage.values.set(hintsKey, '{')
    expect(readCachedUiHints()).toEqual({})
    expect(storage.values.has(hintsKey)).toBe(false)
  })

  function usageApiFixture() {
    const getSummary = vi.fn<(query: UsageSummaryInput, force?: boolean) => Promise<UsageSummary>>()
    const onRefreshRequested = vi.fn((_listener: () => void) => vi.fn())
    vi.stubGlobal('window', { usageApi: { getSummary, onRefreshRequested } })
    return { getSummary, onRefreshRequested }
  }

  function mountHook<T>(hook: () => T) {
    reactHooks.cursor = 0
    reactHooks.effects.length = 0
    const first = hook()
    const effects = reactHooks.effects.splice(0)
    const cleanups: Array<() => void> = []
    const run = () => {
      for (const effect of effects) {
        const cleanup = effect()
        if (cleanup) cleanups.push(cleanup)
      }
    }
    const rerender = (next: () => T) => {
      reactHooks.cursor = 0
      reactHooks.effects.length = 0
      return next()
    }
    hookCleanups.push(() => { for (const cleanup of cleanups) cleanup() })
    return { first, run, rerender }
  }

  it('renders cached usage on the first frame, then refreshes that range once', async () => {
    const { summary: cached, query: cachedQuery } = seedSummary('30d')
    const { getSummary } = usageApiFixture()
    const response = hookDeferred<UsageSummary>()
    getSummary.mockReturnValue(response.promise)

    const mounted = mountHook(() => useUsageData('30d'))
    expect(mounted.first).toMatchObject({
      range: '30d', summary: cached, query: cachedQuery,
      pending: true, refreshing: true, failed: false
    })
    expect(getSummary).not.toHaveBeenCalled()

    mounted.run()
    const freshQuery = makeUsageQuery('30d')
    expect(getSummary).toHaveBeenCalledTimes(1)
    expect(getSummary.mock.calls[0][0]).toEqual(freshQuery)
    // SPEC 022 §4.2: the first effective sync is a panel refresh.
    expect(getSummary.mock.calls[0][1]).toBe(true)
    // While the request is in flight the cached query stays paired with its summary.
    expect(mounted.rerender(() => useUsageData('30d'))).toMatchObject({
      summary: cached, query: cachedQuery, pending: true, refreshing: true
    })

    const next = cachedSummary('30d', '2026-12-09T12:00:00.000Z')
    response.resolve(next)
    await settle()

    expect(mounted.rerender(() => useUsageData('30d'))).toMatchObject({
      summary: next, query: freshQuery, pending: false, refreshing: false, failed: false
    })
    expect(readCachedUsageSummary('30d')).toEqual({ query: freshQuery, summary: next })
  })

  it('renders the skeleton without cache, then writes the first result back', async () => {
    const { getSummary } = usageApiFixture()
    const response = hookDeferred<UsageSummary>()
    getSummary.mockReturnValue(response.promise)

    const mounted = mountHook(() => useUsageData('7d'))
    expect(mounted.first).toMatchObject({
      summary: null, query: null, pending: true, refreshing: false, failed: false
    })

    mounted.run()
    const freshQuery = makeUsageQuery('7d')
    // SPEC 022 §4.2: the mount sync refreshes the shown range.
    expect(getSummary).toHaveBeenCalledExactlyOnceWith(freshQuery, true)
    expect(readCachedUsageSummary('7d')).toBeNull()

    const next = cachedSummary('7d', '2026-12-09T12:00:00.000Z')
    response.resolve(next)
    await settle()

    expect(mounted.rerender(() => useUsageData('7d'))).toMatchObject({
      summary: next, query: freshQuery, pending: false, refreshing: false, failed: false
    })
    expect(readCachedUsageSummary('7d')).toEqual({ query: freshQuery, summary: next })
  })

  it('keeps the cached snapshot and sends no IPC while UI preferences are pending', () => {
    const { summary, query } = seedSummary('90d')
    const { getSummary, onRefreshRequested } = usageApiFixture()

    const mounted = mountHook(() => useUsageData('90d', false, false))
    expect(mounted.first).toMatchObject({
      range: '90d', summary, query, pending: true, refreshing: true, failed: false
    })

    mounted.run()
    expect(getSummary).not.toHaveBeenCalled()
    expect(onRefreshRequested).not.toHaveBeenCalled()
  })

  it('switches range to a cached target immediately and to the skeleton without one', () => {
    const first = seedSummary('24h')
    const target = seedSummary('30d')
    const { getSummary } = usageApiFixture()

    const mounted = mountHook(() => useUsageData('24h'))
    expect(mounted.first).toMatchObject({ range: '24h', summary: first.summary })

    expect(mounted.rerender(() => useUsageData('30d'))).toMatchObject({
      range: '30d', summary: target.summary, query: target.query,
      pending: true, refreshing: true, failed: false
    })

    expect(mounted.rerender(() => useUsageData('7d'))).toMatchObject({
      range: '7d', summary: null, query: null, pending: true, refreshing: false, failed: false
    })
    expect(getSummary).not.toHaveBeenCalled()
  })

  it('keeps the stale snapshot and flags failure when revalidation rejects', async () => {
    const { summary, query } = seedSummary('30d')
    const { getSummary } = usageApiFixture()
    const response = hookDeferred<UsageSummary>()
    getSummary.mockReturnValue(response.promise)

    const mounted = mountHook(() => useUsageData('30d'))
    mounted.run()
    response.reject(new Error('offline'))
    await settle()

    expect(mounted.rerender(() => useUsageData('30d'))).toMatchObject({
      summary, query, pending: false, refreshing: false, failed: true
    })
  })

  function preferencesApiFixture() {
    const read = hookDeferred<AppPreferencesSnapshot>()
    const listener: { push?: (snapshot: AppPreferencesSnapshot) => void } = {}
    const api = {
      getAppPreferences: vi.fn(() => read.promise),
      onAppPreferencesUpdated: vi.fn((next: (snapshot: AppPreferencesSnapshot) => void) => {
        listener.push = next
        return vi.fn()
      }),
      saveAppPreferences: vi.fn(async (patch: AppPreferencesPatch) => ({
        ...mainPreferences, ...patch, exchangeRate: mainPreferences.exchangeRate
      }))
    }
    vi.stubGlobal('window', { usageApi: api })
    return { api, read, listener }
  }

  it('shows cached display preferences before the main process replies, then trusts it', async () => {
    writeCachedUiHints({
      currency: 'CNY', showCurrencySwitch: false, customUsdToCnyRate: 8, exchangeRateUsdToCny: 7.2
    })
    const { read } = preferencesApiFixture()

    const mounted = mountHook(() => useAppPreferences())
    expect(mounted.first).toMatchObject({
      currency: 'CNY', showCurrencySwitch: false, usdToCny: 8, manualExchangeRate: true
    })
    expect(mounted.first.preferences).toBeUndefined()

    mounted.run()
    await settle()
    const waiting = mounted.rerender(() => useAppPreferences())
    expect(waiting).toMatchObject({ currency: 'CNY', usdToCny: 8 })
    expect(waiting.preferences).toBeUndefined()

    read.resolve(mainPreferences)
    await settle()

    expect(mounted.rerender(() => useAppPreferences())).toMatchObject({
      currency: 'USD', showCurrencySwitch: true, usdToCny: 6.9,
      manualExchangeRate: false, preferences: mainPreferences
    })
    expect(readCachedUiHints()).toMatchObject({
      currency: 'USD', showCurrencySwitch: true, customUsdToCnyRate: null, exchangeRateUsdToCny: 6.9
    })
  })

  it('writes an optimistic currency hint when the user switches currency', async () => {
    const { api } = preferencesApiFixture()
    const mounted = mountHook(() => useAppPreferences())
    mounted.run()

    const saving = mounted.rerender(() => useAppPreferences()).save({ currency: 'CNY' })
    expect(readCachedUiHints()).toMatchObject({ currency: 'CNY' })
    expect(mounted.rerender(() => useAppPreferences()).currency).toBe('CNY')

    await saving
    expect(api.saveAppPreferences).toHaveBeenCalledWith({ currency: 'CNY' })
  })
})
