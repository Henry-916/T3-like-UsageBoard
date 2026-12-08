import type { AccountsReport, ClaudeStatusLineStatus } from '../shared/limitsTypes'

const readError = '无法读取账号。'

/** The account reads the cache needs; the renderer passes `window.usageApi` through thin wrappers. */
export interface AccountsApi {
  getAccounts(): Promise<AccountsReport>
  onAccountsUpdated?(listener: (report: AccountsReport) => void): () => void
  getClaudeStatusLineStatus(accountId: string): Promise<ClaudeStatusLineStatus>
}

export interface AccountsSnapshot {
  report: AccountsReport | null
  /** A cold read is in flight and there is still nothing cached to show. */
  loading: boolean
  /** A background revalidation is in flight over a cached report. */
  refreshing: boolean
  /** A write is in flight. */
  busy: boolean
  error: string
  /** Last known Claude quota sync state per account, so reopening settings never flickers. */
  claudeSync: Readonly<Record<string, ClaudeStatusLineStatus>>
}

export type AccountsMutationResult =
  | { kind: 'updated'; report: AccountsReport }
  | { kind: 'cancelled' }
  | { kind: 'failed'; error: unknown }
  | { kind: 'ignored' }

export interface AccountsStore {
  getSnapshot(): AccountsSnapshot
  subscribe(listener: () => void): () => void
  /**
   * Reads the account list. Concurrent callers (account panel, automation settings) share one
   * request. The cached report is kept on screen; `silent` only affects queued revalidations.
   */
  read(options?: { silent?: boolean }): Promise<AccountsReport | null>
  /** Runs one write at a time and publishes its report to every consumer immediately. */
  mutate(request: () => Promise<AccountsReport | null>): Promise<AccountsMutationResult>
  /** Applies an authoritative report from a main-process push or a mutation reply. */
  applyReport(report: AccountsReport): void
  readClaudeSync(accountId: string): Promise<ClaudeStatusLineStatus | null>
  applyClaudeSync(accountId: string, status: ClaudeStatusLineStatus): void
  setError(message: string): void
  /**
   * Subscribes to main-process account pushes; every consumer gets its own handle and the IPC
   * listener is attached once, then removed when the last handle is released.
   */
  connect(): () => void
}

const emptySnapshot: AccountsSnapshot = {
  // The first render already shows the cold spinner; it never flashes an empty list.
  report: null, loading: true, refreshing: false, busy: false, error: '', claudeSync: {}
}

export function createAccountsStore(api: AccountsApi): AccountsStore {
  let snapshot = emptySnapshot
  const listeners = new Set<() => void>()
  // Bumped by writes and pushes so a reply that started earlier cannot overwrite newer state.
  let generation = 0
  let writing = false
  let readForeground = false
  let revalidateQueued = false
  let connections = 0
  let disconnect: (() => void) | null = null
  let currentRead: { seen: number; promise: Promise<AccountsReport | null> } | null = null
  const syncReads = new Map<string, Promise<ClaudeStatusLineStatus | null>>()
  // Bumped by explicit sync toggles so a status read that started earlier cannot overwrite them.
  const syncVersions = new Map<string, number>()

  function update(patch: Partial<AccountsSnapshot>) {
    snapshot = { ...snapshot, ...patch }
    for (const listener of [...listeners]) listener()
  }

  /** Detaches a read that newer authoritative state has made stale; its reply is ignored. */
  function supersedeRead() {
    currentRead = null
    readForeground = false
  }

  function applyReport(report: AccountsReport) {
    generation++
    supersedeRead()
    update({ report, loading: false, refreshing: false, error: '' })
  }

  function flushQueued() {
    if (!revalidateQueued || writing) return
    revalidateQueued = false
    void read({ silent: true })
  }

  function startRead(silent: boolean): Promise<AccountsReport | null> {
    const record = { seen: ++generation } as { seen: number; promise: Promise<AccountsReport | null> }
    currentRead = record
    readForeground = !silent
    // Only a cold read shows the spinner; a cached report revalidates invisibly.
    update(snapshot.report === null
      ? (silent ? {} : { loading: true, error: '' })
      : { refreshing: true, ...(silent ? {} : { error: '' }) })

    const settle = () => {
      if (currentRead !== record) return
      currentRead = null
      readForeground = false
    }
    record.promise = api.getAccounts().then((report) => {
      settle()
      if (record.seen === generation) update({ report, loading: false, refreshing: false, error: '' })
      flushQueued()
      return report
    }, () => {
      settle()
      if (record.seen === generation) {
        // A cached report outlives a failed revalidation; only a cold read surfaces the error.
        update({
          loading: false,
          refreshing: false,
          error: snapshot.report === null ? readError : snapshot.error
        })
      }
      flushQueued()
      return null
    })
    return record.promise
  }

  function read(options: { silent?: boolean } = {}): Promise<AccountsReport | null> {
    const silent = Boolean(options.silent)
    if (writing) {
      // The write publishes its own report; one silent revalidation follows it.
      revalidateQueued = true
      return Promise.resolve(null)
    }
    if (currentRead) {
      if (silent) {
        if (readForeground) revalidateQueued = true
      } else {
        readForeground = true
        if (snapshot.report === null && !snapshot.loading) update({ loading: true })
      }
      return currentRead.promise
    }
    return startRead(silent)
  }

  async function mutate(request: () => Promise<AccountsReport | null>): Promise<AccountsMutationResult> {
    if (writing) return { kind: 'ignored' }
    writing = true
    generation++
    // The write is authoritative from here: a read still in flight must not settle anything.
    supersedeRead()
    update({ busy: true, error: '', loading: false, refreshing: false })
    let result: AccountsMutationResult
    try {
      const report = await request()
      if (report) {
        applyReport(report)
        result = { kind: 'updated', report }
      } else {
        result = { kind: 'cancelled' }
      }
    } catch (error) {
      result = { kind: 'failed', error }
    } finally {
      writing = false
      // Clear the flags a superseded read left behind, whether the write succeeded or not.
      update({ busy: false, loading: false, refreshing: false })
      flushQueued()
    }
    return result
  }

  function applyClaudeSync(accountId: string, status: ClaudeStatusLineStatus) {
    syncVersions.set(accountId, (syncVersions.get(accountId) ?? 0) + 1)
    // A status read that is already travelling is now older than this explicit result.
    syncReads.delete(accountId)
    if (snapshot.claudeSync[accountId] === status) return
    update({ claudeSync: { ...snapshot.claudeSync, [accountId]: status } })
  }

  function readClaudeSync(accountId: string): Promise<ClaudeStatusLineStatus | null> {
    const pending = syncReads.get(accountId)
    if (pending) return pending
    const seen = syncVersions.get(accountId) ?? 0
    const task = api.getClaudeStatusLineStatus(accountId).then((status) => {
      if ((syncVersions.get(accountId) ?? 0) === seen) applyClaudeSync(accountId, status)
      return snapshot.claudeSync[accountId] ?? status
    }, () => snapshot.claudeSync[accountId] ?? null)
    syncReads.set(accountId, task)
    void task.finally(() => {
      if (syncReads.get(accountId) === task) syncReads.delete(accountId)
    })
    return task
  }

  function connect(): () => void {
    connections++
    if (connections === 1) {
      disconnect = api.onAccountsUpdated?.((report) => applyReport(report)) ?? null
    }
    let released = false
    return () => {
      if (released) return
      released = true
      connections--
      if (connections > 0) return
      disconnect?.()
      disconnect = null
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    read,
    mutate,
    applyReport,
    readClaudeSync,
    applyClaudeSync,
    setError: (message) => update({ error: message }),
    connect
  }
}

let singleton: AccountsStore | null = null

/**
 * One account cache per main renderer. The settings panel and the automation pages share it, so
 * account data survives closing settings and never spins again once it has been read.
 */
export function accountsStore(): AccountsStore {
  singleton ??= createAccountsStore({
    getAccounts: () => window.usageApi.getAccounts(),
    // Optional call: older unit-test mocks predate the push channel.
    onAccountsUpdated: (listener) => window.usageApi.onAccountsUpdated?.(listener) ?? (() => undefined),
    getClaudeStatusLineStatus: (accountId) => window.usageApi.getClaudeStatusLineStatus(accountId)
  })
  return singleton
}
