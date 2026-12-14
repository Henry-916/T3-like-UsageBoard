import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react'
import type {
  UsageProviderKind, UsageSummary, UsageSummaryInput, UsageSummaryPanelOptions, UsageSummaryPanelResult
} from '../../shared/types'
import { readCachedUsageSummary, writeCachedUsageSummary } from '../rendererSnapshotCache'
import { makeUsageQuery, type UsageRange } from '../usagePresentation'

interface UsageData {
  range: UsageRange
  summary: UsageSummary | null
  query: UsageSummaryInput | null
  pending: boolean
  refreshing: boolean
  failed: boolean
}

interface BootRequest {
  range: UsageRange
  query: UsageSummaryInput
  request: Promise<UsageSummary | UsageSummaryPanelResult>
  settled: boolean
}

/**
 * Phase one of the panel lane. A bridge without `getSummaryPanel` (an older
 * build or a partial test stub) answers like the plain summary call.
 */
function requestPanel(
  query: UsageSummaryInput, options: UsageSummaryPanelOptions
): Promise<UsageSummary | UsageSummaryPanelResult> {
  const api = window.usageApi
  if (api.getSummaryPanel) return api.getSummaryPanel(query, options)
  const provider = options.refreshProvider
  return provider
    ? api.getSummary(query, options.refresh ? true : undefined, provider)
    : api.getSummary(query, options.refresh ? true : undefined)
}

function isPanelResult(value: UsageSummary | UsageSummaryPanelResult): value is UsageSummaryPanelResult {
  return typeof (value as UsageSummaryPanelResult).summary === 'object' &&
    (value as UsageSummaryPanelResult).summary !== null
}

function pendingRange(range: UsageRange, current?: UsageData): UsageData {
  const cached = current?.range === range && current.summary && current.query
    ? current : readCachedUsageSummary(range)
  return {
    range, summary: cached?.summary ?? null, query: cached?.query ?? null,
    pending: true, refreshing: cached !== null, failed: false
  }
}

function shouldPreserveHourlyAnchor(
  previous: UsageSummaryInput | undefined,
  fresh: UsageSummaryInput,
  openHourStart: string | boolean
): boolean {
  if (!openHourStart || previous?.resolution !== 'hour' || fresh.resolution !== 'hour') return false
  if (typeof openHourStart === 'string') {
    const openMs = Date.parse(openHourStart)
    const freshStartMs = fresh.sinceTime ? Date.parse(fresh.sinceTime) : NaN
    return Number.isFinite(openMs) && Number.isFinite(freshStartMs) && openMs < freshStartMs
  }
  return true
}

/**
 * @param openHourStart when an hourly period (or a model/prices modal opened
 * from one) is open, pass its `hourStart` (or `true` for legacy callers) so
 * refreshes advance with clock hours while only keeping the prior anchor if
 * that opened hour has already rolled out of the newest 24-hour window.
 */
export function useUsageData(range: UsageRange, openHourStart: string | boolean = false, enabled = true) {
  const [data, setData] = useState(() => pendingRange(range))
  const sequence = useRef(0)
  const latest = useRef<{ range: UsageRange; query: UsageSummaryInput } | null>(null)
  const scanning = useRef<Promise<UsageSummary | UsageSummaryPanelResult> | null>(null)
  const forcing = useRef<Promise<void> | null>(null)
  // The first effective sync is a panel refresh; a remount starts one again.
  const started = useRef(false)
  const boot = useRef<BootRequest | null>(null)
  // Only a successful scan/sync moves this; a failure must not cool the timer.
  const lastSyncedAt = useRef(0)
  // Read via ref so opening/closing an hourly modal never retriggers the range effect.
  const openHourStartRef = useRef(openHourStart)
  openHourStartRef.current = openHourStart

  /**
   * The first effective sync: one on-demand refresh for the saved range. A
   * StrictMode remount re-attaches to the request still in flight instead of
   * dispatching a second one, and never applies a superseded response.
   */
  const initial = useCallback(() => {
    if (!enabled) return
    const joined = boot.current?.range === range && !boot.current.settled ? boot.current : null
    const query = joined?.query ?? makeUsageQuery(range)
    const id = ++sequence.current
    latest.current = { range, query }
    setData((current) => pendingRange(range, current))
    const request = joined?.request ?? requestPanel(query, { refresh: true, twoPhase: range !== '90d' })
    if (!joined) boot.current = { range, query, request, settled: false }
    scanning.current = request
    void (async () => {
      try {
        const result = await request
        // A remount or a range change owns the result now.
        if (id !== sequence.current) return
        const summary = isPanelResult(result) ? result.summary : result
        setData({ range, summary, query, pending: false, refreshing: false, failed: false })
        writeCachedUsageSummary(range, query, summary)
        lastSyncedAt.current = Date.now()
      } catch {
        if (id === sequence.current) {
          setData((previous) => ({ ...previous, pending: false, refreshing: false, failed: true }))
        }
      } finally {
        if (boot.current?.request === request) boot.current.settled = true
        if (scanning.current === request) scanning.current = null
      }
    })()
  }, [enabled, range])

  const read = useCallback(async (reason: 'range' | 'refresh' | 'pricing' | 'period') => {
    if (!enabled) return
    const id = ++sequence.current
    const previous = latest.current?.range === range ? latest.current : null
    const fresh = makeUsageQuery(range)
    const query = reason === 'pricing'
      ? previous?.query ?? fresh
      : reason === 'period' && shouldPreserveHourlyAnchor(previous?.query, fresh, openHourStartRef.current)
        ? previous!.query
        : fresh
    const force = reason === 'refresh' || reason === 'period'
    latest.current = { range, query }
    // Keep the displayed snapshot on its original timeline until the fresh query resolves.
    setData((current) => reason === 'range' ? pendingRange(range, current) : ({
      range, query: current.range === range ? current.query : null,
      summary: current.range === range ? current.summary : null,
      pending: true, refreshing: force, failed: false
    }))
    let request: Promise<UsageSummary | UsageSummaryPanelResult> | undefined
    try {
      if (!force && scanning.current) {
        // Use the completed scan snapshot, not the older snapshot returned by an overlapping cached query.
        await scanning.current.catch(() => undefined)
        if (id !== sequence.current) return
      }
      // A range change follows the foreground and the running scan; only 90d is a full 92-day pass.
      request = requestPanel(query, { refresh: force, twoPhase: range !== '90d' })
      if (force) scanning.current = request
      const result = await request
      const summary = isPanelResult(result) ? result.summary : result
      if (id === sequence.current) {
        setData({ range, summary, query, pending: false, refreshing: false, failed: false })
        writeCachedUsageSummary(range, query, summary)
        lastSyncedAt.current = Date.now()
      }
    } catch {
      if (id === sequence.current) setData((previous) => ({ ...previous, pending: false, refreshing: false, failed: true }))
    } finally {
      if (request && scanning.current === request) scanning.current = null
    }
  }, [enabled, range])

  // Forced scans share one in-flight task so a double click cannot start a second scan.
  const forced = useCallback(async (reason: 'refresh' | 'period') => {
    if (!enabled) return
    if (forcing.current) return forcing.current
    const task = read(reason)
    forcing.current = task
    try {
      await task
    } finally {
      if (forcing.current === task) forcing.current = null
    }
  }, [enabled, read])

  const refresh = useCallback(() => forced('refresh'), [forced])
  const refreshPeriod = useCallback(() => forced('period'), [forced])
  const reprice = useCallback(() => read('pricing'), [read])

  /**
   * Tray/minimize reopen sync: only a successful sync in the last `minAgeMs`
   * (default 30 s) suppresses it; an in-flight scan always wins.
   */
  const refreshIfStale = useCallback((minAgeMs = 30_000, preserveAnchor = false) => {
    if (!enabled || scanning.current || forcing.current) return
    if (Date.now() - lastSyncedAt.current < minAgeMs) return
    void forced(preserveAnchor ? 'period' : 'refresh')
  }, [enabled, forced])

  // Reads the freshest flag without resubscribing the external refresh channel.
  const externalRefresh = useEffectEvent(() => {
    void forced(openHourStart ? 'period' : 'refresh')
  })

  useEffect(() => {
    if (!enabled) return
    if (!started.current) {
      started.current = true
      initial()
    } else if (boot.current?.range === range && !boot.current.settled) {
      // StrictMode remount: join the phase-one request instead of duplicating it.
      initial()
    } else {
      void read('range')
    }
    const unsubscribe = window.usageApi.onRefreshRequested(externalRefresh)
    return () => { sequence.current++; unsubscribe() }
  }, [enabled, initial, range, read])

  /**
   * One provider answers the dialog immediately; the remaining providers catch
   * up in the same on-demand window shape, never with a 92-day scan on a short
   * view.
   */
  const refreshProvider = useCallback(async (provider: UsageProviderKind) => {
    if (!enabled) return
    const id = ++sequence.current
    const previous = latest.current?.range === range ? latest.current : null
    const fresh = makeUsageQuery(range)
    const query = shouldPreserveHourlyAnchor(previous?.query, fresh, openHourStartRef.current)
      ? previous!.query
      : fresh
    latest.current = { range, query }
    try {
      const result = await requestPanel(query, { refresh: true, refreshProvider: provider, twoPhase: range !== '90d' })
      const summary = isPanelResult(result) ? result.summary : result
      if (id === sequence.current) {
        setData({ range, summary, query, pending: false, refreshing: false, failed: false })
        writeCachedUsageSummary(range, query, summary)
        lastSyncedAt.current = Date.now()
      }
    } catch {
      if (id === sequence.current) {
        setData((previous) => ({ ...previous, pending: false, refreshing: false, failed: true }))
      }
      return
    }
    // Standalone provider refresh: the other providers catch up quietly.
    void requestPanel(query, { refresh: true, twoPhase: range !== '90d' }).then((next) => {
      if (id !== sequence.current) return
      const summary = isPanelResult(next) ? next.summary : next
      setData({ range, summary, query, pending: false, refreshing: false, failed: false })
      writeCachedUsageSummary(range, query, summary)
      lastSyncedAt.current = Date.now()
    }).catch(() => undefined)
  }, [enabled, range])

  /**
   * An account or data-path change invalidates whatever scan is running: take
   * the spinner, drop older alignments, and dispatch the new refresh at once.
   * It is never swallowed by an in-flight refresh.
   */
  const refreshForConfigChange = useCallback(() => {
    if (!enabled) return
    const id = ++sequence.current
    forcing.current = null
    boot.current = null
    const query = makeUsageQuery(range)
    latest.current = { range, query }
    setData((current) => ({
      range, query: current.range === range ? current.query : null,
      summary: current.range === range ? current.summary : null,
      pending: true, refreshing: true, failed: false
    }))
    const request = requestPanel(query, { refresh: true, twoPhase: range !== '90d' })
    scanning.current = request
    void (async () => {
      try {
        const result = await request
        // A newer request owns the panel now; leave its spinner and data alone.
        if (id !== sequence.current) return
        const summary = isPanelResult(result) ? result.summary : result
        setData({ range, summary, query, pending: false, refreshing: false, failed: false })
        writeCachedUsageSummary(range, query, summary)
        lastSyncedAt.current = Date.now()
      } catch {
        // Only our own spinner stops; a newer refresh owns the panel now.
        if (id !== sequence.current) return
        setData((previous) => ({ ...previous, pending: false, refreshing: false, failed: true }))
      } finally {
        if (scanning.current === request) scanning.current = null
      }
    })()
  }, [enabled, range])

  const visible = data.range !== range ? pendingRange(range)
    : enabled || (data.summary && data.query) ? data
    : { range, summary: null, query: null, pending: true, refreshing: false, failed: false }
  return {
    ...visible,
    refresh, refreshPeriod, reprice, refreshProvider, refreshForConfigChange, refreshIfStale
  }
}
