import { useEffect, useRef, useState } from 'react'
import type { UsageSummary, UsageSummaryInput } from '../../shared/types'

function sameQuery(a: UsageSummaryInput, b: UsageSummaryInput): boolean {
  return a.sinceDay === b.sinceDay && a.untilDay === b.untilDay && a.timeZone === b.timeZone &&
    a.sinceTime === b.sinceTime && a.untilTime === b.untilTime
}

/**
 * Loads the in-memory hourly snapshot for one local day. `snapshot` is any value
 * whose identity changes when the parent summary is refreshed or repriced, so
 * the chart follows it; stale responses never overwrite newer ones.
 */
export function useDaySnapshot(query: UsageSummaryInput | null, snapshot: unknown) {
  const [state, setState] = useState<{ summary: UsageSummary; query: UsageSummaryInput } | null>(null)
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const sequence = useRef(0)

  useEffect(() => {
    if (!query) {
      sequence.current++
      setState(null)
      setPending(false)
      setFailed(false)
      return
    }
    const id = ++sequence.current
    let live = true
    setPending(true)
    setFailed(false)
    void window.usageApi.getSummary(query).then((next) => {
      if (!live || id !== sequence.current) return
      setState({ summary: next, query })
      setPending(false)
    }, () => {
      if (!live || id !== sequence.current) return
      setPending(false)
      setFailed(true)
    })
    return () => { live = false }
  }, [query, retry, snapshot])

  return {
    summary: state && query && sameQuery(state.query, query) ? state.summary : null,
    pending,
    failed,
    retry: () => setRetry((value) => value + 1)
  }
}
