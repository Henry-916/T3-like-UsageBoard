import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readConfig, writeConfig } from '../src/main/configStore'
import { OPENCODE_READER_VERSION } from '../src/main/usage/readerContract'
import { resetModelsDevState } from '../src/main/usage/modelsDev'
import { createUsageService, type OpenCodeWindowReader } from '../src/main/usage/service'
import { readCachedUsageSummary } from '../src/renderer/rendererSnapshotCache'
import { useUsageData } from '../src/renderer/hooks/useUsageData'
import { makeUsageQuery, type UsageRange } from '../src/renderer/usagePresentation'
import {
  EMPTY_TOTALS, type UsageProviderKind, type UsageRecord, type UsageSummary, type UsageSummaryInput,
  type UsageSummaryPanelOptions, type UsageSummaryPanelResult
} from '../src/shared/types'

// SPEC 022 §4.2: the main-panel two-phase state machine. These tests drive the
// hook without a DOM, committing hook slots between renders like the renderer.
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

class MemoryStorage {
  readonly values = new Map<string, string>()
  readonly getItem = (key: string) => this.values.get(key) ?? null
  readonly setItem = (key: string, value: string) => { this.values.set(key, value) }
  readonly removeItem = (key: string) => { this.values.delete(key) }
}

let storage: MemoryStorage
const cleanups: Array<() => Promise<void> | void> = []

beforeEach(() => {
  storage = new MemoryStorage()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, writable: true, value: storage
  })
  reactHooks.slots.length = 0
  reactHooks.cursor = 0
  reactHooks.effects.length = 0
  resetModelsDevState()
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  reactHooks.slots.length = 0
  reactHooks.cursor = 0
  reactHooks.effects.length = 0
  Reflect.deleteProperty(globalThis, 'localStorage')
  vi.unstubAllGlobals()
  resetModelsDevState()
})

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (reason?: unknown) => void }

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

/** Let the phase-one/settle promise chains finish (each step costs a few ticks). */
async function flush() {
  for (let index = 0; index < 24; index++) await Promise.resolve()
}

/** Real I/O needs real time: poll a predicate between macrotasks. */
async function waitFor(check: () => boolean, label: string, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise(done => setTimeout(done, 10))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function summaryOf(readAt: string, extra: Partial<UsageSummary> = {}): UsageSummary {
  return {
    readAt, timeZone: 'UTC', sinceDay: '2026-11-01', untilDay: '2026-12-02',
    buckets: [], sources: [],
    pricing: { status: 'cached', source: 'models.dev', fetchedAt: null, knownModels: 0 },
    scanDurationMs: 1, modelPrices: {},
    ...extra
  }
}

function panelFixture() {
  // `respond` yields the panel's phase-one/alignment results; the recorded
  // wrapper refuses a fabricated background id on a non-forced read, because a
  // real non-forced panel read never starts a two-phase task.
  const respond = vi.fn<
    (query: UsageSummaryInput, options?: UsageSummaryPanelOptions) => Promise<UsageSummaryPanelResult>
  >()
  const getSummaryPanel = vi.fn(async (query: UsageSummaryInput, options?: UsageSummaryPanelOptions) => {
    const result = await respond(query, options)
    if (options?.refresh !== true && result.refreshId !== undefined) {
      throw new Error('a non-forced panel read must not report a background refresh id')
    }
    return result
  })
  const awaitUsageRefresh = vi.fn<(refreshId: string) => Promise<void>>()
  const getSummary = vi.fn<
    (query: UsageSummaryInput, refresh?: boolean, provider?: UsageProviderKind) => Promise<UsageSummary>
  >()
  const onRefreshRequested = vi.fn((_listener: () => void) => vi.fn())
  vi.stubGlobal('window', { usageApi: { getSummary, getSummaryPanel, awaitUsageRefresh, onRefreshRequested } })
  return { getSummary, getSummaryPanel, respond, awaitUsageRefresh, onRefreshRequested }
}

function mountHook<T>(hook: () => T) {
  reactHooks.cursor = 0
  reactHooks.effects.length = 0
  const first = hook()
  const cleanups: Array<() => void> = []
  const run = () => {
    for (const effect of reactHooks.effects.splice(0)) {
      const cleanup = effect()
      if (cleanup) cleanups.push(cleanup)
    }
  }
  const rerender = (next: () => T) => {
    reactHooks.cursor = 0
    reactHooks.effects.length = 0
    return next()
  }
  /** React StrictMode: clean the effects up, then render and run them again. */
  const remount = (next: () => T) => {
    for (const cleanup of cleanups.splice(0)) cleanup()
    return rerender(next)
  }
  const unmount = () => {
    for (const cleanup of cleanups.splice(0)) cleanup()
  }
  return { first, run, rerender, remount, unmount }
}

describe('useUsageData two-phase refresh', () => {
  it('refreshes on the first effective mount, then aligns the 92-day inventory', async () => {
    const { getSummaryPanel, respond, awaitUsageRefresh, getSummary } = panelFixture()
    const phase = deferred<UsageSummaryPanelResult>()
    const quiet = deferred<UsageSummaryPanelResult>()
    respond.mockReturnValueOnce(phase.promise).mockReturnValueOnce(quiet.promise)

    const mounted = mountHook(() => useUsageData('7d', false, false))
    mounted.run()
    expect(getSummaryPanel).not.toHaveBeenCalled()

    // The first effective sync is a phase-one refresh for the saved range.
    mounted.rerender(() => useUsageData('7d', false, true))
    mounted.run()
    const query = makeUsageQuery('7d')
    expect(getSummaryPanel).toHaveBeenCalledExactlyOnceWith(query, { refresh: true, twoPhase: true })

    const fast = summaryOf('2026-12-09T12:00:00.000Z', { seenModels: ['a'] })
    phase.resolve({ summary: fast, refreshId: '3:1' })
    await flush()

    expect(mounted.rerender(() => useUsageData('7d'))).toMatchObject({
      range: '7d', summary: fast, query, pending: false, refreshing: true, failed: false
    })
    expect(awaitUsageRefresh).toHaveBeenCalledExactlyOnceWith('3:1')
    // Only the pure summary reaches the snapshot cache.
    expect(readCachedUsageSummary('7d')).toEqual({ query, summary: fast })
    expect(storage.values.get(cacheKey)).not.toContain('refreshId')
    expect(storage.values.get(cacheKey)).not.toContain('3:1')
    expect(getSummary).not.toHaveBeenCalled()

    const aligned = summaryOf('2026-12-09T12:00:05.000Z', {
      seenModels: ['a', 'b'], unpricedModels: ['b'], seenModelTokens: { b: 42 }
    })
    quiet.resolve({ summary: aligned })
    await flush()

    expect(mounted.rerender(() => useUsageData('7d'))).toMatchObject({
      summary: aligned, query, pending: false, refreshing: false, failed: false
    })
    // The quiet alignment is a plain read of the same anchor, never a new refresh.
    expect(getSummaryPanel).toHaveBeenNthCalledWith(2, query, { refresh: false })
    expect(readCachedUsageSummary('7d')).toEqual({ query, summary: aligned })
  })

  it('follows a later range change without forcing a refresh', async () => {
    const { getSummaryPanel, respond } = panelFixture()
    const boot = deferred<UsageSummaryPanelResult>()
    const switched = deferred<UsageSummaryPanelResult>()
    respond.mockReturnValueOnce(boot.promise).mockReturnValueOnce(switched.promise)

    const mounted = mountHook(() => useUsageData('7d'))
    mounted.run()
    expect(getSummaryPanel).toHaveBeenNthCalledWith(1, makeUsageQuery('7d'), { refresh: true, twoPhase: true })
    boot.resolve({ summary: summaryOf('2026-12-09T12:00:00.000Z') })
    await flush()

    mounted.rerender(() => useUsageData('30d'))
    mounted.run()
    expect(getSummaryPanel).toHaveBeenNthCalledWith(2, makeUsageQuery('30d'), { refresh: false, twoPhase: true })

    switched.resolve({ summary: summaryOf('2026-12-09T12:02:00.000Z') })
    await flush()
    expect(mounted.rerender(() => useUsageData('30d'))).toMatchObject({
      range: '30d', summary: summaryOf('2026-12-09T12:02:00.000Z'), pending: false, refreshing: false
    })
  })

  it('joins the in-flight mount request instead of duplicating it on a StrictMode remount', async () => {
    const { getSummaryPanel, respond, awaitUsageRefresh } = panelFixture()
    const phase = deferred<UsageSummaryPanelResult>()
    const quiet = deferred<UsageSummaryPanelResult>()
    respond.mockReturnValueOnce(phase.promise).mockReturnValueOnce(quiet.promise)
    const settleWait = deferred<void>()
    awaitUsageRefresh.mockReturnValueOnce(settleWait.promise)

    const mounted = mountHook(() => useUsageData('7d'))
    mounted.run()
    expect(getSummaryPanel).toHaveBeenCalledTimes(1)

    // StrictMode runs the mount effect, its cleanup, then the effect again.
    mounted.remount(() => useUsageData('7d'))
    mounted.run()
    expect(getSummaryPanel).toHaveBeenCalledTimes(1)

    const fast = summaryOf('2026-12-09T12:00:00.000Z')
    phase.resolve({ summary: fast, refreshId: '3:1' })
    await flush()
    expect(mounted.rerender(() => useUsageData('7d'))).toMatchObject({
      summary: fast, pending: false, refreshing: true
    })
    expect(awaitUsageRefresh).toHaveBeenCalledExactlyOnceWith('3:1')

    quiet.resolve({ summary: fast })
    settleWait.resolve()
    await flush()
    expect(mounted.rerender(() => useUsageData('7d'))).toMatchObject({ refreshing: false })
  })

  it('starts a fresh mount refresh after a cold remount', async () => {
    const { getSummaryPanel, respond } = panelFixture()
    respond.mockResolvedValueOnce({ summary: summaryOf('2026-12-09T12:00:00.000Z') })

    const first = mountHook(() => useUsageData('7d'))
    first.run()
    expect(getSummaryPanel).toHaveBeenCalledTimes(1)
    await flush()
    first.unmount()

    respond.mockResolvedValueOnce({ summary: summaryOf('2026-12-09T12:05:00.000Z') })
    // A cold reopen is a brand-new component instance: fresh hook state, same disk cache.
    reactHooks.slots.length = 0
    reactHooks.cursor = 0
    reactHooks.effects.length = 0
    const reopened = mountHook(() => useUsageData('7d'))
    reopened.run()
    expect(getSummaryPanel).toHaveBeenCalledTimes(2)
    expect(getSummaryPanel).toHaveBeenNthCalledWith(2, makeUsageQuery('7d'), { refresh: true, twoPhase: true })
  })

  it('never lets a superseded mount response land under a different range', async () => {
    const { getSummaryPanel, respond } = panelFixture()
    const boot = deferred<UsageSummaryPanelResult>()
    const range = deferred<UsageSummaryPanelResult>()
    respond.mockReturnValueOnce(boot.promise).mockReturnValueOnce(range.promise)

    const mounted = mountHook(() => useUsageData('7d'))
    mounted.run()
    mounted.rerender(() => useUsageData('30d'))
    mounted.run()

    boot.resolve({ summary: summaryOf('2026-12-09T12:00:00.000Z'), refreshId: '3:1' })
    await flush()

    expect(mounted.rerender(() => useUsageData('30d'))).toMatchObject({
      range: '30d', summary: null, query: null, pending: true
    })
    expect(readCachedUsageSummary('7d')).toBeNull()
    expect(getSummaryPanel).toHaveBeenNthCalledWith(2, makeUsageQuery('30d'), { refresh: false, twoPhase: true })

    range.resolve({ summary: summaryOf('2026-12-09T12:03:00.000Z') })
    await flush()
    expect(mounted.rerender(() => useUsageData('30d'))).toMatchObject({
      summary: summaryOf('2026-12-09T12:03:00.000Z'), pending: false
    })
  })

  it('keeps the exact hour anchor through a forced period refresh and refuses a second one while settling', async () => {
    const { getSummaryPanel, respond, awaitUsageRefresh } = panelFixture()
    const boot = deferred<UsageSummaryPanelResult>()
    const phase = deferred<UsageSummaryPanelResult>()
    const quiet = deferred<UsageSummaryPanelResult>()
    respond.mockReturnValueOnce(boot.promise).mockReturnValueOnce(phase.promise).mockReturnValueOnce(quiet.promise)
    const settleWait = deferred<void>()
    awaitUsageRefresh.mockReturnValueOnce(settleWait.promise)

    const mounted = mountHook(() => useUsageData('24h'))
    mounted.run()
    boot.resolve({ summary: summaryOf('2026-12-09T11:00:00.000Z') })
    await flush()
    const anchor = getSummaryPanel.mock.calls[0][0] as UsageSummaryInput
    expect(anchor.resolution).toBe('hour')

    const shown = mounted.rerender(() => useUsageData('24h'))
    const task = shown.refreshPeriod()
    // A period refresh reuses the open hour's exact bin anchor.
    expect(getSummaryPanel).toHaveBeenNthCalledWith(2, anchor, { refresh: true, twoPhase: true })

    const refreshId = '3:2'
    phase.resolve({ summary: summaryOf('2026-12-09T11:30:00.000Z'), refreshId })
    await task
    await flush()

    expect(mounted.rerender(() => useUsageData('24h'))).toMatchObject({ pending: false, refreshing: true })
    expect(awaitUsageRefresh).toHaveBeenCalledExactlyOnceWith(refreshId)

    // The top bar is disabled meanwhile; a menu refresh joins the same task.
    void shown.refresh()
    await flush()
    expect(getSummaryPanel).toHaveBeenCalledTimes(2)

    quiet.resolve({ summary: summaryOf('2026-12-09T11:31:00.000Z') })
    settleWait.resolve()
    await flush()
    expect(mounted.rerender(() => useUsageData('24h'))).toMatchObject({ refreshing: false })
    // The settle aligns on the same anchor the panel was showing.
    expect(getSummaryPanel).toHaveBeenNthCalledWith(3, anchor, { refresh: false })
  })

  it('asks for one full pass on 90d and stops without a background wait', async () => {
    const { getSummaryPanel, respond, awaitUsageRefresh } = panelFixture()
    const boot = deferred<UsageSummaryPanelResult>()
    const scan = deferred<UsageSummaryPanelResult>()
    respond.mockReturnValueOnce(boot.promise).mockReturnValueOnce(scan.promise)

    const mounted = mountHook(() => useUsageData('90d'))
    mounted.run()
    expect(getSummaryPanel).toHaveBeenNthCalledWith(1, makeUsageQuery('90d'), { refresh: true, twoPhase: false })
    boot.resolve({ summary: summaryOf('2026-12-09T10:00:00.000Z') })
    await flush()

    const shown = mounted.rerender(() => useUsageData('90d'))
    const task = shown.refresh()
    expect(getSummaryPanel).toHaveBeenNthCalledWith(2, expect.anything(), { refresh: true, twoPhase: false })

    scan.resolve({ summary: summaryOf('2026-12-09T10:05:00.000Z') })
    await task
    await flush()

    expect(mounted.rerender(() => useUsageData('90d'))).toMatchObject({ pending: false, refreshing: false })
    expect(awaitUsageRefresh).not.toHaveBeenCalled()
  })

  it('never shows a narrow range under a wider one and settles against the range in view', async () => {
    const { getSummaryPanel, respond, awaitUsageRefresh } = panelFixture()
    const phase = deferred<UsageSummaryPanelResult>()
    const quiet = deferred<UsageSummaryPanelResult>()
    respond.mockReturnValueOnce(phase.promise).mockReturnValueOnce(quiet.promise)
    const settleWait = deferred<void>()
    awaitUsageRefresh.mockReturnValueOnce(settleWait.promise)

    const mounted = mountHook(() => useUsageData('7d'))
    mounted.run()
    phase.resolve({ summary: summaryOf('2026-12-09T12:00:00.000Z'), refreshId: '3:3' })
    await flush()

    // Switching wider keeps the skeleton: 7d data never sits under a wider range.
    const switched = mounted.rerender(() => useUsageData('30d'))
    expect(switched).toMatchObject({ range: '30d', summary: null, query: null, pending: true, refreshing: true })

    quiet.resolve({ summary: summaryOf('2026-12-09T12:06:00.000Z', { seenModels: ['b'] }) })
    settleWait.resolve()
    await flush()

    expect(mounted.rerender(() => useUsageData('30d'))).toMatchObject({
      range: '30d', summary: summaryOf('2026-12-09T12:06:00.000Z', { seenModels: ['b'] }),
      pending: false, refreshing: false
    })
    // The settle followed the range still on screen, not the 7d query.
    expect(getSummaryPanel).toHaveBeenNthCalledWith(2, makeUsageQuery('30d'), { refresh: false })
    expect(readCachedUsageSummary('7d')?.summary).toEqual(summaryOf('2026-12-09T12:00:00.000Z'))
    expect(readCachedUsageSummary('30d')?.summary.seenModels).toEqual(['b'])
  })

  it('keeps the phase-one snapshot and stops the spinner when the settle fails', async () => {
    const { getSummaryPanel, respond, awaitUsageRefresh } = panelFixture()
    const phase = deferred<UsageSummaryPanelResult>()
    const quiet = deferred<UsageSummaryPanelResult>()
    respond.mockReturnValueOnce(phase.promise).mockReturnValueOnce(quiet.promise)
    const settleWait = deferred<void>()
    awaitUsageRefresh.mockReturnValueOnce(settleWait.promise)

    const mounted = mountHook(() => useUsageData('7d'))
    mounted.run()
    const fast = summaryOf('2026-12-09T12:00:00.000Z')
    phase.resolve({ summary: fast, refreshId: '3:4' })
    await flush()

    settleWait.reject(new Error('worker restarted'))
    quiet.reject(new Error('offline'))
    await flush()

    expect(mounted.rerender(() => useUsageData('7d'))).toMatchObject({
      summary: fast, pending: false, refreshing: false, failed: false
    })
    expect(getSummaryPanel).toHaveBeenCalledTimes(2)
  })

  it('ignores a settle that arrives after the panel unmounted', async () => {
    const { getSummaryPanel, respond, awaitUsageRefresh } = panelFixture()
    const phase = deferred<UsageSummaryPanelResult>()
    const quiet = deferred<UsageSummaryPanelResult>()
    respond.mockReturnValueOnce(phase.promise).mockReturnValueOnce(quiet.promise)
    const settleWait = deferred<void>()
    awaitUsageRefresh.mockReturnValueOnce(settleWait.promise)

    const mounted = mountHook(() => useUsageData('7d'))
    mounted.run()
    phase.resolve({ summary: summaryOf('2026-12-09T12:00:00.000Z'), refreshId: '3:5' })
    await flush()
    mounted.unmount()

    quiet.resolve({ summary: summaryOf('2026-12-09T12:09:00.000Z') })
    settleWait.resolve()
    await flush()
    expect(getSummaryPanel).toHaveBeenCalledTimes(1)
    expect(readCachedUsageSummary('7d')?.summary).toEqual(summaryOf('2026-12-09T12:00:00.000Z'))
  })

  it('reuses the settle lane for a provider refresh instead of a second full scan', async () => {
    const { getSummaryPanel, respond, awaitUsageRefresh, getSummary } = panelFixture()
    const boot = deferred<UsageSummaryPanelResult>()
    const phase = deferred<UsageSummaryPanelResult>()
    const quiet = deferred<UsageSummaryPanelResult>()
    respond.mockReturnValueOnce(boot.promise).mockReturnValueOnce(phase.promise).mockReturnValueOnce(quiet.promise)
    const settleWait = deferred<void>()
    awaitUsageRefresh.mockReturnValueOnce(settleWait.promise)

    const mounted = mountHook(() => useUsageData('7d'))
    mounted.run()
    boot.resolve({ summary: summaryOf('2026-12-09T12:00:00.000Z') })
    await flush()

    const shown = mounted.rerender(() => useUsageData('7d'))
    const task = shown.refreshProvider('claude')
    expect(getSummaryPanel).toHaveBeenNthCalledWith(2, makeUsageQuery('7d'),
      { refresh: true, refreshProvider: 'claude', twoPhase: true })

    phase.resolve({ summary: summaryOf('2026-12-09T12:01:00.000Z'), refreshId: '3:6' })
    await task
    await flush()
    expect(mounted.rerender(() => useUsageData('7d'))).toMatchObject({ refreshing: true })
    expect(getSummary).not.toHaveBeenCalled()

    quiet.resolve({ summary: summaryOf('2026-12-09T12:02:00.000Z') })
    settleWait.resolve()
    await flush()
    expect(getSummaryPanel).toHaveBeenCalledTimes(3)
    expect(mounted.rerender(() => useUsageData('7d'))).toMatchObject({ refreshing: false })
  })

  it('keeps the provider catch-up read when the panel answers without a refresh id', async () => {
    const { getSummaryPanel, respond } = panelFixture()
    const boot = deferred<UsageSummaryPanelResult>()
    const phase = deferred<UsageSummaryPanelResult>()
    const rest = deferred<UsageSummaryPanelResult>()
    respond.mockReturnValueOnce(boot.promise).mockReturnValueOnce(phase.promise).mockReturnValueOnce(rest.promise)

    const mounted = mountHook(() => useUsageData('90d'))
    mounted.run()
    boot.resolve({ summary: summaryOf('2026-12-09T12:00:00.000Z') })
    await flush()

    const shown = mounted.rerender(() => useUsageData('90d'))
    const task = shown.refreshProvider('codex')
    phase.resolve({ summary: summaryOf('2026-12-09T12:03:00.000Z') })
    await task
    await flush()
    expect(getSummaryPanel).toHaveBeenNthCalledWith(3, makeUsageQuery('90d'), { refresh: true, twoPhase: false })

    rest.resolve({ summary: summaryOf('2026-12-09T12:04:00.000Z') })
    await flush()
    expect(mounted.rerender(() => useUsageData('90d'))).toMatchObject({
      summary: summaryOf('2026-12-09T12:04:00.000Z'), refreshing: false
    })
  })

  it('falls back to the plain summary lane when the bridge has no panel channel', async () => {
    const getSummary = vi.fn<(query: UsageSummaryInput, refresh?: boolean) => Promise<UsageSummary>>()
    const onRefreshRequested = vi.fn((_listener: () => void) => vi.fn())
    vi.stubGlobal('window', { usageApi: { getSummary, onRefreshRequested } })
    const boot = deferred<UsageSummary>()
    getSummary.mockReturnValueOnce(boot.promise)

    const mounted = mountHook(() => useUsageData('30d'))
    mounted.run()
    expect(getSummary).toHaveBeenCalledExactlyOnceWith(makeUsageQuery('30d'), true)

    const rest = deferred<UsageSummary>()
    getSummary.mockReturnValueOnce(rest.promise)
    boot.resolve(summaryOf('2026-12-09T12:00:00.000Z'))
    await flush()
    expect(mounted.rerender(() => useUsageData('30d'))).toMatchObject({ pending: false, refreshing: false })

    const shown = mounted.rerender(() => useUsageData('30d'))
    const task = shown.refresh()
    expect(getSummary).toHaveBeenNthCalledWith(2, makeUsageQuery('30d'), true)
    rest.resolve(summaryOf('2026-12-09T12:07:00.000Z'))
    await task
    await flush()
    expect(mounted.rerender(() => useUsageData('30d'))).toMatchObject({
      summary: summaryOf('2026-12-09T12:07:00.000Z'), pending: false, refreshing: false
    })
  })

  it('takes the spinner and the data from a config-change refresh over a running background phase', async () => {
    const { getSummaryPanel, respond, awaitUsageRefresh } = panelFixture()
    const boot = deferred<UsageSummaryPanelResult>()
    const next = deferred<UsageSummaryPanelResult>()
    const quietNew = deferred<UsageSummaryPanelResult>()
    respond.mockReturnValueOnce(boot.promise).mockReturnValueOnce(next.promise).mockReturnValueOnce(quietNew.promise)
    const oldWait = deferred<void>()
    const newWait = deferred<void>()
    awaitUsageRefresh.mockReturnValueOnce(oldWait.promise).mockReturnValueOnce(newWait.promise)

    const mounted = mountHook(() => useUsageData('7d'))
    mounted.run()
    const fast = summaryOf('2026-12-09T12:00:00.000Z', { seenModels: ['a'] })
    boot.resolve({ summary: fast, refreshId: '3:1' })
    await flush()
    let shown = mounted.rerender(() => useUsageData('7d'))
    expect(shown).toMatchObject({ summary: fast, refreshing: true })

    shown.refreshForConfigChange()
    expect(getSummaryPanel).toHaveBeenNthCalledWith(2, expect.anything(), { refresh: true, twoPhase: true })
    shown = mounted.rerender(() => useUsageData('7d'))
    expect(shown.refreshing).toBe(true)

    // The obsolete background phase must neither align nor stop the new spinner.
    oldWait.resolve()
    await flush()
    expect(mounted.rerender(() => useUsageData('7d')).refreshing).toBe(true)
    expect(getSummaryPanel).toHaveBeenCalledTimes(2)

    const fresh = summaryOf('2026-12-09T12:08:00.000Z', { seenModels: ['claude-new'] })
    next.resolve({ summary: fresh, refreshId: '3:9' })
    await flush()
    expect(mounted.rerender(() => useUsageData('7d'))).toMatchObject({ summary: fresh, refreshing: true })
    expect(awaitUsageRefresh).toHaveBeenLastCalledWith('3:9')

    quietNew.resolve({ summary: summaryOf('2026-12-09T12:09:00.000Z', { seenModels: ['claude-new'] }) })
    newWait.resolve()
    await flush()
    expect(mounted.rerender(() => useUsageData('7d'))).toMatchObject({
      summary: summaryOf('2026-12-09T12:09:00.000Z', { seenModels: ['claude-new'] }), refreshing: false
    })
  })

  it('never swallows a config-change refresh behind an in-flight one and stops only its own spinner', async () => {
    const { getSummaryPanel, respond } = panelFixture()
    const boot = deferred<UsageSummaryPanelResult>()
    const forced = deferred<UsageSummaryPanelResult>()
    const config = deferred<UsageSummaryPanelResult>()
    respond.mockReturnValueOnce(boot.promise).mockReturnValueOnce(forced.promise).mockReturnValueOnce(config.promise)

    const mounted = mountHook(() => useUsageData('7d'))
    mounted.run()
    const bootSummary = summaryOf('2026-12-09T12:00:00.000Z')
    boot.resolve({ summary: bootSummary })
    await flush()

    const shown = mounted.rerender(() => useUsageData('7d'))
    const forcedTask = shown.refresh()
    expect(getSummaryPanel).toHaveBeenNthCalledWith(2, expect.anything(), { refresh: true, twoPhase: true })

    // The dedupe slot and the settle lane must not swallow the config change.
    shown.refreshForConfigChange()
    expect(getSummaryPanel).toHaveBeenCalledTimes(3)

    config.reject(new Error('account read failed'))
    await flush()
    expect(mounted.rerender(() => useUsageData('7d'))).toMatchObject({
      summary: bootSummary, pending: false, refreshing: false, failed: true
    })

    // An obsolete refresh response can no longer overwrite the newer state.
    forced.resolve({ summary: summaryOf('2026-12-09T12:20:00.000Z'), refreshId: '3:7' })
    await forcedTask
    await flush()
    expect(mounted.rerender(() => useUsageData('7d'))).toMatchObject({
      summary: bootSummary, refreshing: false, failed: true
    })
  })

  it('ignores an older refresh id that arrives after a newer config refresh settled', async () => {
    const { getSummaryPanel, respond, awaitUsageRefresh } = panelFixture()
    const boot = deferred<UsageSummaryPanelResult>()
    const forced = deferred<UsageSummaryPanelResult>()
    const config = deferred<UsageSummaryPanelResult>()
    const quiet = deferred<UsageSummaryPanelResult>()
    respond.mockReturnValueOnce(boot.promise).mockReturnValueOnce(forced.promise)
      .mockReturnValueOnce(config.promise).mockReturnValueOnce(quiet.promise)
    const configWait = deferred<void>()
    awaitUsageRefresh.mockReturnValueOnce(configWait.promise)

    const mounted = mountHook(() => useUsageData('7d'))
    mounted.run()
    boot.resolve({ summary: summaryOf('2026-12-09T12:00:00.000Z') })
    await flush()

    // A manual refresh is still in flight when the account config changes.
    const shown = mounted.rerender(() => useUsageData('7d'))
    const forcedTask = shown.refresh()
    shown.refreshForConfigChange()
    expect(getSummaryPanel).toHaveBeenCalledTimes(3)

    config.resolve({ summary: summaryOf('2026-12-09T12:10:00.000Z'), refreshId: '3:9' })
    await flush()
    const aligned = summaryOf('2026-12-09T12:11:00.000Z', { seenModels: ['claude-new'] })
    quiet.resolve({ summary: aligned })
    configWait.resolve()
    await flush()

    expect(mounted.rerender(() => useUsageData('7d'))).toMatchObject({
      summary: aligned, pending: false, refreshing: false, failed: false
    })
    expect(awaitUsageRefresh).toHaveBeenCalledExactlyOnceWith('3:9')
    const panelsBefore = getSummaryPanel.mock.calls.length

    // The superseded refresh finally answers with its own background id, after
    // the newer task settled and the spinner already stopped.
    forced.resolve({ summary: summaryOf('2026-12-09T12:30:00.000Z'), refreshId: '3:7' })
    await forcedTask
    await flush()

    expect(mounted.rerender(() => useUsageData('7d'))).toMatchObject({
      summary: aligned, pending: false, refreshing: false, failed: false
    })
    // No stale await, no stale alignment read, no restarted spinner.
    expect(awaitUsageRefresh).toHaveBeenCalledExactlyOnceWith('3:9')
    expect(getSummaryPanel).toHaveBeenCalledTimes(panelsBefore)
    expect(readCachedUsageSummary('7d')?.summary).toEqual(aligned)
  })
})

// ---------------------------------------------------------------------------
// The same state machine against the real worker service: no fabricated
// response, the panel lane and the settle lane both come from
// `createUsageService`, and the phase-two OpenCode read is held open so the
// spinner can be observed while the 92-day pass is unfinished.
// ---------------------------------------------------------------------------

describe('useUsageData against the real usage service', () => {
  it('routes phase one and the settle through the service while the full OpenCode pass is held', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    const root = await mkdtemp(join(tmpdir(), 'usage-two-phase-'))
    cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }))
    const userData = join(root, 'app')
    const claudeDir = join(root, 'claude')
    await mkdir(join(claudeDir, 'projects'), { recursive: true })
    await writeFile(join(claudeDir, 'projects', 'session.jsonl'), JSON.stringify({
      type: 'assistant', timestamp: new Date(Date.now() - 3_600_000).toISOString(),
      requestId: 'req-1', sessionId: 'sess',
      message: { id: 'req-1', model: 'claude-sonnet-4-6', usage: { input_tokens: 1234, output_tokens: 56 } }
    }) + '\n')
    const opencodeDir = join(root, 'opencode')
    await mkdir(opencodeDir, { recursive: true })
    // The injected reader stands in for the SQLite file; only its stat matters.
    await writeFile(join(opencodeDir, 'opencode.db'), '')
    const config = await readConfig(userData)
    config.accounts = [
      { id: 'claude', provider: 'claude', displayName: 'Claude', dataDir: claudeDir },
      { id: 'opencode', provider: 'opencode', displayName: 'OpenCode', dataDir: opencodeDir }
    ]
    await writeConfig(userData, config)

    const windowStarts: Array<number | undefined> = []
    const fullPassStarted = deferred<void>()
    const releaseFullPass = deferred<void>()
    const openCodeRecord: UsageRecord = {
      provider: 'opencode', model: 'opencode-test', timestampMs: Date.now() - 1_800_000, sessionId: 'oc',
      speed: 'standard', dedupeKey: 'oc:1', reportedCostUsd: 0,
      totals: { ...EMPTY_TOTALS, uncachedInputTokens: 10 }
    }
    const reader: OpenCodeWindowReader = {
      async read(_filePath, _cutoffMs, windowStartMs) {
        windowStarts.push(windowStartMs)
        if (windowStartMs === undefined) {
          fullPassStarted.resolve()
          await releaseFullPass.promise
        }
        return {
          mode: 'replace', records: windowStartMs === undefined ? [] : [openCodeRecord],
          cursors: {}, readerVersion: OPENCODE_READER_VERSION, complete: windowStartMs === undefined
        }
      },
      async terminate() {}
    }
    const service = createUsageService({
      userData, home: root, env: {}, now: () => Date.now(),
      bundledSnapshot: resolve('resources/models-dev-snapshot.json'),
      writeDebounceMs: 0, openCodeReader: reader
    })
    cleanups.push(() => service.drain())

    const getSummaryPanel = vi.fn((query: UsageSummaryInput, options?: UsageSummaryPanelOptions) =>
      service.getSummaryPanel(query, options))
    const awaitUsageRefresh = vi.fn((refreshId: string) => service.awaitUsageRefresh(refreshId))
    vi.stubGlobal('window', {
      usageApi: {
        getSummary: (query: UsageSummaryInput, refresh?: boolean, provider?: UsageProviderKind) =>
          service.getSummary(query, refresh, provider),
        getSummaryPanel,
        awaitUsageRefresh,
        onRefreshRequested: () => () => undefined
      }
    })

    const mounted = mountHook(() => useUsageData('7d'))
    mounted.run()
    const view = () => mounted.rerender(() => useUsageData('7d'))
    try {
      await waitFor(() => view().refreshing && !view().pending, 'phase one')

      const phaseOne = view()
      expect(getSummaryPanel).toHaveBeenCalledTimes(1)
      expect(getSummaryPanel.mock.calls[0][1]).toEqual({ refresh: true, twoPhase: true })
      // Real phase-one data: both providers came from the temporary fixture.
      expect(phaseOne.summary?.buckets.map(bucket => bucket.provider)).toEqual(
        expect.arrayContaining(['claude', 'opencode']))
      expect(awaitUsageRefresh).toHaveBeenCalledTimes(1)
      expect(awaitUsageRefresh.mock.calls[0][0]).toMatch(/^0:\d+$/)
      expect(windowStarts.some(windowStartMs => windowStartMs !== undefined)).toBe(true)

      // The 92-day OpenCode pass is held open; the panel keeps its phase-one
      // data and the spinner because the background task is unfinished.
      await fullPassStarted.promise
      await new Promise(done => setTimeout(done, 40))
      const held = view()
      expect(held.summary?.buckets).toEqual(phaseOne.summary?.buckets)
      expect(held.refreshing).toBe(true)
      expect(getSummaryPanel).toHaveBeenCalledTimes(1)
    } finally {
      releaseFullPass.resolve()
    }

    await waitFor(() => !view().refreshing, 'background settle')
    const settled = view()
    expect(settled.pending).toBe(false)
    expect(settled.failed).toBe(false)
    // The settle aligned quietly with a non-forced read of the same range.
    expect(getSummaryPanel).toHaveBeenCalledTimes(2)
    expect(getSummaryPanel.mock.calls[1][1]).toEqual({ refresh: false })
    expect(windowStarts.filter(windowStartMs => windowStartMs === undefined)).toHaveLength(1)
    expect(readCachedUsageSummary('7d')?.summary.readAt).toBe(settled.summary?.readAt)
  })
})
