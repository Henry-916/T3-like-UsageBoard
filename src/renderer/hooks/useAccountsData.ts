import { useCallback, useEffect, useSyncExternalStore } from 'react'
import type { AccountsReport } from '../../shared/limitsTypes'
import { accountsStore } from '../accountsCache'

/**
 * Account data for the settings panel. The store outlives this component, so reopening settings
 * shows the cached list at once and revalidates silently instead of spinning again.
 */
export function useAccountsData(onChanged: () => void) {
  const store = accountsStore()
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)

  useEffect(() => {
    const release = store.connect()
    void store.read()
    return release
  }, [store])

  useEffect(() => {
    // Identity labels may become available only after the online probe.
    return window.usageApi.onLimitsUpdated((limits) => {
      if (!limits.refreshing) void store.read({ silent: true })
    })
  }, [store])

  const read = useCallback((silent = false) => store.read({ silent }), [store])

  const setError = useCallback((message: string) => store.setError(message), [store])

  const mutate = useCallback(async (
    request: () => Promise<AccountsReport | null>,
    errorMessage: string | ((error: unknown) => string),
    onError: (message: string) => void = setError
  ) => {
    const result = await store.mutate(request)
    if (result.kind === 'updated') {
      onChanged()
      return true
    }
    // Do not display raw IPC errors, which may include local paths or sensitive input.
    if (result.kind === 'failed') {
      onError(typeof errorMessage === 'string' ? errorMessage : errorMessage(result.error))
    }
    return false
  }, [onChanged, setError, store])

  return { report: snapshot.report, loading: snapshot.loading, busy: snapshot.busy, error: snapshot.error, read, mutate }
}

/**
 * Cached Claude quota-sync state for one account. The cached value renders immediately; a fresh
 * local status is read in the background so an external settings edit is reflected without flicker.
 */
export function useClaudeSyncStatus(accountId: string) {
  const store = accountsStore()
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)

  useEffect(() => {
    void store.readClaudeSync(accountId)
  }, [accountId, store])

  return snapshot.claudeSync[accountId] ?? null
}
