import { useCallback, useEffect, useRef, useState } from 'react'
import type { AutomationSnapshot } from '../../shared/automationTypes'
import type { AccountsReport } from '../../shared/limitsTypes'

/**
 * Live automation snapshot shared by the settings dialog and the reminder card.
 * A broadcast that arrives while the initial read is in flight always wins, so
 * a stale reply can never overwrite newer scheduler state.
 */
export function useAutomationSnapshot() {
  const [snapshot, setSnapshot] = useState<AutomationSnapshot | null>(null)
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  // Incremented on every broadcast so mutation replies can be discarded when a
  // newer publish landed while their request was in flight.
  const broadcastRevision = useRef(0)

  useEffect(() => {
    let active = true
    let broadcast = false
    const unsubscribe = window.usageApi.onAutomationUpdated((next) => {
      if (!active) return
      broadcast = true
      broadcastRevision.current++
      setSnapshot(next)
      setFailed(false)
    })
    void window.usageApi.getAutomationState().then((next) => {
      if (active && !broadcast) {
        setSnapshot(next)
        setFailed(false)
      }
    }).catch(() => {
      if (active && !broadcast) setFailed(true)
    })
    return () => {
      active = false
      unsubscribe()
    }
  }, [revision])

  const retry = useCallback(() => setRevision((value) => value + 1), [])
  const getRevision = useCallback(() => broadcastRevision.current, [])
  const applyResponse = useCallback((next: AutomationSnapshot, seenRevision: number) => {
    if (seenRevision === broadcastRevision.current) setSnapshot(next)
  }, [])

  return { snapshot, failed, retry, getRevision, applyResponse }
}

/** Enabled accounts used for the per-provider exclusion chips. */
export function useAccountsReport() {
  const [report, setReport] = useState<AccountsReport | null>(null)
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    let active = true
    void window.usageApi.getAccounts().then((next) => {
      if (!active) return
      setReport(next)
      setFailed(false)
    }).catch(() => {
      if (active) setFailed(true)
    })
    return () => { active = false }
  }, [revision])

  const retry = useCallback(() => setRevision((value) => value + 1), [])
  return { report, failed, retry }
}
