import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { AutomationSnapshot } from '../../shared/automationTypes'
import { accountsStore } from '../accountsCache'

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

/** Enabled accounts used for the per-provider exclusion chips, read from the shared cache. */
export function useAccountsReport() {
  const store = accountsStore()
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)

  useEffect(() => {
    const release = store.connect()
    void store.read()
    return release
  }, [store])

  const retry = useCallback(() => { void store.read() }, [store])
  return { report: snapshot.report, failed: snapshot.report === null && snapshot.error !== '', retry }
}
