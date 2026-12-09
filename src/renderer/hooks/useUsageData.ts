import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react'
import type { UsageProviderKind, UsageSummary, UsageSummaryInput } from '../../shared/types'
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
  const sequence = useRef(0)
  const latest = useRef<{ range: UsageRange; query: UsageSummaryInput } | null>(null)
  const scanning = useRef<Promise<UsageSummary> | null>(null)
  const forcing = useRef<Promise<void> | null>(null)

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
    let request: Promise<UsageSummary> | undefined
    try {
      if (!force && scanning.current) {
        // Use the completed scan snapshot, not the older snapshot returned by an overlapping cached query.
        await scanning.current.catch(() => undefined)
        if (id !== sequence.current) return
      }
      request = window.usageApi.getSummary(query, force ? true : undefined)
      if (force) scanning.current = request
      const summary = await request
      if (id === sequence.current) {
        setData({ range, summary, query, pending: false, refreshing: false, failed: false })
        writeCachedUsageSummary(range, query, summary)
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

  // Reads the freshest flag without resubscribing the external refresh channel.
  const externalRefresh = useEffectEvent(() => {
    void forced(preserveHourlyAnchor ? 'period' : 'refresh')
  })

  useEffect(() => {
    if (!enabled) return
    void read('range')
    const unsubscribe = window.usageApi.onRefreshRequested(externalRefresh)
    return () => { sequence.current++; unsubscribe() }
  }, [enabled, read])

  /**
   * Two-stage model refresh: one provider answers the dialog immediately, then
   * the remaining providers sync the panel quietly without re-locking it.
   */
  const refreshProvider = useCallback(async (provider: UsageProviderKind) => {
    if (!enabled) return
    const id = ++sequence.current
    const query = latest.current?.range === range ? latest.current.query : makeUsageQuery(range)
    latest.current = { range, query }
    try {
      const summary = await window.usageApi.getSummary(query, true, provider)
      if (id !== sequence.current) return
      setData({ range, summary, query, pending: false, refreshing: false, failed: false })
      writeCachedUsageSummary(range, query, summary)
    } catch {
      if (id === sequence.current) {
        setData((previous) => ({ ...previous, pending: false, refreshing: false, failed: true }))
      }
      return
    }
    void window.usageApi.getSummary(query, true).then((next) => {
      if (id !== sequence.current) return
      setData({ range, summary: next, query, pending: false, refreshing: false, failed: false })
      writeCachedUsageSummary(range, query, next)
    }).catch(() => undefined)
  }, [enabled, range])

  const visible = data.range !== range ? pendingRange(range)
    : enabled || (data.summary && data.query) ? data
    : { range, summary: null, query: null, pending: true, refreshing: false, failed: false }
  return { ...visible, refresh, refreshPeriod, reprice, refreshProvider }
}
