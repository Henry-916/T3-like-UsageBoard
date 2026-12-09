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

/**
 * @param preserveHourlyAnchor keep an open hourly period's exact bin anchor for
 * external refresh requests (for example the app menu), so its hourStart keys
 * do not move under the open period/model/prices stack.
 */
export function useUsageData(range: UsageRange, preserveHourlyAnchor = false, enabled = true) {
  const [data, setData] = useState(() => pendingRange(range))
  const [settling, setSettling] = useState(false)
  const sequence = useRef(0)
  const latest = useRef<{ range: UsageRange; query: UsageSummaryInput } | null>(null)
  const scanning = useRef<Promise<UsageSummary | UsageSummaryPanelResult> | null>(null)
  const forcing = useRef<Promise<void> | null>(null)
  // The first effective sync is a panel refresh; a remount starts one again.
  const started = useRef(false)
  const boot = useRef<BootRequest | null>(null)
  // Highest refresh order that owned the spinner; monotonic for the whole
  // instance so an older request's late refresh id can never take it back.
  const settleOrder = useRef(0)
  const settleActive = useRef(false)
  const alive = useRef(true)
  const currentRange = useRef(range)
  currentRange.current = range

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  /**
   * Phase two: wait for the background full scan, then align the visible
   * snapshot with the completed 92-day inventory without touching `pending`.
   */
  const settle = useCallback((refreshId: string, order: number) => {
    const api = window.usageApi
    if (!api.awaitUsageRefresh || order < settleOrder.current) return
    settleOrder.current = order
    settleActive.current = true
    setSettling(true)
    void (async () => {
      try {
        await api.awaitUsageRefresh(refreshId)
      } catch {
        // A lost, failed or restarted task must stop the spinner, never hang it.
      }
      if (!alive.current || order !== settleOrder.current) return
      const previous = latest.current?.range === currentRange.current ? latest.current : null
      const target = currentRange.current
      // Keep the exact anchor the panel is showing, even if the hour moved on.
      const query = previous?.query ?? makeUsageQuery(target)
      try {
        const response = await requestPanel(query, { refresh: false })
        if (alive.current && order === sequence.current) {
          const summary = isPanelResult(response) ? response.summary : response
          setData({ range: target, summary, query, pending: false, refreshing: false, failed: false })
          writeCachedUsageSummary(target, query, summary)
        }
      } catch {
        // Keep the phase-one snapshot when the quiet alignment fails.
      }
      if (alive.current && order === settleOrder.current) {
        // The ownership order stays monotonic: a late refresh id from an older
        // request must never take the spinner back after this one settled.
        settleActive.current = false
        setSettling(false)
      }
    })()
  }, [])

  /**
   * The first effective sync: one phase-one refresh for the saved range. A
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
        // A remount or a range change owns the result now; it settles for itself.
        if (id !== sequence.current) return
        const summary = isPanelResult(result) ? result.summary : result
        setData({ range, summary, query, pending: false, refreshing: false, failed: false })
        writeCachedUsageSummary(range, query, summary)
        const refreshId = isPanelResult(result) ? result.refreshId : undefined
        if (refreshId) settle(refreshId, id)
        else if (id >= settleOrder.current) {
          settleOrder.current = id
          settleActive.current = false
          setSettling(false)
        }
      } catch {
        if (id === sequence.current) {
          setData((previous) => ({ ...previous, pending: false, refreshing: false, failed: true }))
        }
      } finally {
        if (boot.current?.request === request) boot.current.settled = true
        if (scanning.current === request) scanning.current = null
      }
    })()
  }, [enabled, range, settle])

  const read = useCallback(async (reason: 'range' | 'refresh' | 'pricing' | 'period') => {
    if (!enabled) return
    const id = ++sequence.current
    const previous = latest.current?.range === range ? latest.current : null
    // A period refresh must keep the exact rolling-hour anchor, otherwise every
    // hourStart key would move and the open period would match no bucket.
    const query = reason === 'pricing' || (reason === 'period' && previous?.query.resolution === 'hour')
      ? previous?.query ?? makeUsageQuery(range)
      : makeUsageQuery(range)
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
      // A range change follows the foreground and the running task; only 90d is one full pass.
      request = requestPanel(query, { refresh: force, twoPhase: range !== '90d' })
      if (force) scanning.current = request
      const result = await request
      const summary = isPanelResult(result) ? result.summary : result
      if (id === sequence.current) {
        setData({ range, summary, query, pending: false, refreshing: false, failed: false })
        writeCachedUsageSummary(range, query, summary)
      }
      const refreshId = isPanelResult(result) ? result.refreshId : undefined
      if (refreshId) {
        // Phase one is on screen: keep the spinner turning until the full scan settles.
        settle(refreshId, id)
      } else if (force && id >= settleOrder.current) {
        // A refresh that finishes in one pass replaces any older background wait.
        settleOrder.current = id
        settleActive.current = false
        setSettling(false)
      }
    } catch {
      if (id === sequence.current) setData((previous) => ({ ...previous, pending: false, refreshing: false, failed: true }))
    } finally {
      if (request && scanning.current === request) scanning.current = null
    }
  }, [enabled, range, settle])

  // Forced scans share one in-flight task so a double click cannot start a second scan.
  const forced = useCallback(async (reason: 'refresh' | 'period') => {
    if (!enabled) return
    if (forcing.current) return forcing.current
    // A running background full scan already covers every provider: join it.
    if (settleActive.current) return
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

  // Reads the freshest flag without resubscribing the external refresh channel.
  const externalRefresh = useEffectEvent(() => {
    void forced(preserveHourlyAnchor ? 'period' : 'refresh')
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
   * One provider answers the dialog immediately; the panel lane keeps the
   * remaining providers in the same background task without a second full scan.
   */
  const refreshProvider = useCallback(async (provider: UsageProviderKind) => {
    if (!enabled) return
    if (settleActive.current) return
    const id = ++sequence.current
    const query = latest.current?.range === range ? latest.current.query : makeUsageQuery(range)
    latest.current = { range, query }
    try {
      const result = await requestPanel(query, { refresh: true, refreshProvider: provider, twoPhase: range !== '90d' })
      const summary = isPanelResult(result) ? result.summary : result
      if (id === sequence.current) {
        setData({ range, summary, query, pending: false, refreshing: false, failed: false })
        writeCachedUsageSummary(range, query, summary)
      }
      const refreshId = isPanelResult(result) ? result.refreshId : undefined
      if (refreshId) {
        settle(refreshId, id)
        return
      }
    } catch {
      if (id === sequence.current) {
        setData((previous) => ({ ...previous, pending: false, refreshing: false, failed: true }))
      }
      return
    }
    // Standalone provider refresh: the other providers catch up quietly.
    void requestPanel(query, { refresh: true, twoPhase: false }).then((next) => {
      if (id !== sequence.current) return
      const summary = isPanelResult(next) ? next.summary : next
      setData({ range, summary, query, pending: false, refreshing: false, failed: false })
      writeCachedUsageSummary(range, query, summary)
    }).catch(() => undefined)
  }, [enabled, range, settle])

  /**
   * An account or data-path change invalidates whatever scan is running: take
   * the spinner, drop older alignments, and dispatch the new refresh at once.
   * It is never swallowed by an in-flight refresh or a background settle.
   */
  const refreshForConfigChange = useCallback(() => {
    if (!enabled) return
    const id = ++sequence.current
    // Ownership: an older background phase can no longer align or stop the spinner.
    settleOrder.current = id
    settleActive.current = false
    forcing.current = null
    boot.current = null
    const query = makeUsageQuery(range)
    latest.current = { range, query }
    setSettling(false)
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
        const refreshId = isPanelResult(result) ? result.refreshId : undefined
        if (refreshId) settle(refreshId, id)
        else if (id >= settleOrder.current) {
          settleOrder.current = id
          settleActive.current = false
          setSettling(false)
        }
      } catch {
        // Only our own spinner stops; a newer refresh owns the panel now.
        if (id !== sequence.current) return
        setData((previous) => ({ ...previous, pending: false, refreshing: false, failed: true }))
        settleOrder.current = id
        settleActive.current = false
        setSettling(false)
      } finally {
        if (scanning.current === request) scanning.current = null
      }
    })()
  }, [enabled, range, settle])

  const visible = data.range !== range ? pendingRange(range)
    : enabled || (data.summary && data.query) ? data
    : { range, summary: null, query: null, pending: true, refreshing: false, failed: false }
  // The spinner also stays on while only the background full scan is unfinished.
  return {
    ...visible,
    refreshing: visible.refreshing || settling,
    refresh, refreshPeriod, reprice, refreshProvider, refreshForConfigChange
  }
}
