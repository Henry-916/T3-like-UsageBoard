import { describe, expect, it, vi } from 'vitest'
import { createAccountsStore, type AccountsApi } from '../src/renderer/accountsCache'
import type { AccountsReport, ClaudeStatusLineStatus } from '../src/shared/limitsTypes'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function report(displayName: string): AccountsReport {
  return {
    hiddenAutoCount: 0,
    accounts: [{ id: 'account-1', provider: 'codex', displayName, origin: 'manual', enabled: true, hasCredential: true }]
  }
}

function syncStatus(state: ClaudeStatusLineStatus['state']): ClaudeStatusLineStatus {
  return { state, configDir: '/fake/claude', hasUpstream: false, hasSnapshot: false }
}

function fixture() {
  let push: (value: AccountsReport) => void = () => undefined
  const unsubscribe = vi.fn()
  const reads: ReturnType<typeof deferred<AccountsReport>>[] = []
  const api: AccountsApi = {
    getAccounts: vi.fn(() => {
      const next = deferred<AccountsReport>()
      reads.push(next)
      return next.promise
    }),
    onAccountsUpdated: vi.fn((listener: (value: AccountsReport) => void) => {
      push = listener
      return unsubscribe
    }),
    getClaudeStatusLineStatus: vi.fn(async () => syncStatus('active'))
  }
  const store = createAccountsStore(api)
  return { store, api, reads, unsubscribe, push: (value: AccountsReport) => push(value) }
}

describe('shared accounts cache', () => {
  it('starts on the cold spinner and keeps it out of a cached reopen', async () => {
    const { store, reads } = fixture()
    expect(store.getSnapshot()).toMatchObject({ report: null, loading: true })

    const first = store.read()
    expect(store.getSnapshot()).toMatchObject({ report: null, loading: true })
    reads[0].resolve(report('a@example.com'))
    await first

    const reopen = store.read()
    expect(store.getSnapshot()).toMatchObject({ report: report('a@example.com'), loading: false, refreshing: true })
    reads[1].resolve(report('a@example.com'))
    await reopen
  })

  it('runs one account read for the panel and the automation page together', async () => {
    const { store, api, reads } = fixture()

    const panel = store.read()
    const automation = store.read()

    expect(api.getAccounts).toHaveBeenCalledTimes(1)
    expect(automation).toBe(panel)
    expect(store.getSnapshot()).toMatchObject({ report: null, loading: true })

    reads[0].resolve(report('a@example.com'))
    await Promise.all([panel, automation])

    expect(store.getSnapshot()).toMatchObject({ report: report('a@example.com'), loading: false, error: '' })
  })

  it('shows the cached list on the next mount and revalidates without a spinner', async () => {
    const { store, reads } = fixture()
    const first = store.read()
    reads[0].resolve(report('a@example.com'))
    await first

    const second = store.read()

    expect(store.getSnapshot()).toMatchObject({ report: report('a@example.com'), loading: false, refreshing: true })

    reads[1].resolve(report('b@example.com'))
    await second
    expect(store.getSnapshot()).toMatchObject({ report: report('b@example.com'), loading: false, refreshing: false })
  })

  it('keeps the stale read out of the cache once a main-process push lands', async () => {
    const { store, reads, push } = fixture()
    const reading = store.read()
    const release = store.connect()

    push(report('pushed@example.com'))
    expect(store.getSnapshot()).toMatchObject({ report: report('pushed@example.com'), loading: false })

    reads[0].resolve(report('stale@example.com'))
    await reading

    expect(store.getSnapshot().report).toEqual(report('pushed@example.com'))
    release()
  })

  it('surfaces a cold read failure and recovers on retry while a failed revalidation keeps the cache', async () => {
    const { store, reads } = fixture()
    const cold = store.read()
    reads[0].reject(new Error('ipc closed'))
    await cold
    expect(store.getSnapshot()).toMatchObject({ report: null, loading: false, error: '无法读取账号。' })

    const retry = store.read()
    reads[1].resolve(report('a@example.com'))
    await retry
    expect(store.getSnapshot()).toMatchObject({ report: report('a@example.com'), error: '' })

    const revalidate = store.read({ silent: true })
    expect(store.getSnapshot()).toMatchObject({ report: report('a@example.com'), loading: false })
    reads[2].reject(new Error('offline'))
    await revalidate
    expect(store.getSnapshot()).toMatchObject({ report: report('a@example.com'), loading: false, error: '' })
  })

  it('publishes a write result to every consumer and runs one write at a time', async () => {
    const { store } = fixture()
    const gate = deferred<AccountsReport>()

    const first = store.mutate(() => gate.promise)
    expect(store.getSnapshot().busy).toBe(true)
    await expect(store.mutate(async () => report('second@example.com'))).resolves.toEqual({ kind: 'ignored' })

    gate.resolve(report('first@example.com'))
    await expect(first).resolves.toEqual({ kind: 'updated', report: report('first@example.com') })
    expect(store.getSnapshot()).toMatchObject({ report: report('first@example.com'), busy: false, error: '' })
  })

  it('reports a cancelled native picker without touching the cache', async () => {
    const { store } = fixture()
    await expect(store.mutate(async () => null)).resolves.toEqual({ kind: 'cancelled' })
    expect(store.getSnapshot()).toMatchObject({ report: null, busy: false })
  })

  it('revalidates once after a write that raced a silent read request', async () => {
    const { store, api, reads } = fixture()
    const gate = deferred<AccountsReport>()

    const write = store.mutate(() => gate.promise)
    await expect(store.read({ silent: true })).resolves.toBeNull()
    expect(api.getAccounts).not.toHaveBeenCalled()

    gate.resolve(report('written@example.com'))
    await write
    expect(api.getAccounts).toHaveBeenCalledTimes(1)

    reads[0].resolve(report('written@example.com'))
    await reads[0].promise
    expect(store.getSnapshot()).toMatchObject({ report: report('written@example.com'), refreshing: false })
  })

  it('settles the spinner flags when a write supersedes a cold read that lands mid-write', async () => {
    const { store, reads } = fixture()
    const cold = store.read()
    expect(store.getSnapshot().loading).toBe(true)

    const gate = deferred<AccountsReport>()
    const write = store.mutate(() => gate.promise)
    expect(store.getSnapshot()).toMatchObject({ busy: true, loading: false })

    // The superseded read answers while the write is still running: it may not apply or spin.
    reads[0].resolve(report('stale@example.com'))
    await cold
    expect(store.getSnapshot()).toMatchObject({ report: null, busy: true, loading: false, refreshing: false })

    gate.reject(new Error('write failed'))
    await expect(write).resolves.toMatchObject({ kind: 'failed' })
    expect(store.getSnapshot()).toMatchObject({ report: null, busy: false, loading: false, refreshing: false })
  })

  it('caches the Claude sync status per account and shares concurrent status reads', async () => {
    const { store, api } = fixture()
    const gate = deferred<ClaudeStatusLineStatus>()
    vi.mocked(api.getClaudeStatusLineStatus).mockReturnValueOnce(gate.promise)

    const first = store.readClaudeSync('account-1')
    const second = store.readClaudeSync('account-1')
    expect(api.getClaudeStatusLineStatus).toHaveBeenCalledExactlyOnceWith('account-1')
    expect(second).toBe(first)

    gate.resolve(syncStatus('active'))
    await expect(first).resolves.toEqual(syncStatus('active'))
    expect(store.getSnapshot().claudeSync['account-1']).toEqual(syncStatus('active'))

    store.applyClaudeSync('account-1', syncStatus('not_configured'))
    expect(store.getSnapshot().claudeSync['account-1']).toEqual(syncStatus('not_configured'))

    vi.mocked(api.getClaudeStatusLineStatus).mockRejectedValueOnce(new Error('unavailable'))
    await expect(store.readClaudeSync('account-1')).resolves.toEqual(syncStatus('not_configured'))
    expect(store.getSnapshot().claudeSync['account-1']).toEqual(syncStatus('not_configured'))
  })

  it('keeps a newer sync toggle when an older status read lands later', async () => {
    const { store, api } = fixture()
    const gate = deferred<ClaudeStatusLineStatus>()
    vi.mocked(api.getClaudeStatusLineStatus).mockReturnValueOnce(gate.promise)

    const stale = store.readClaudeSync('account-1')
    store.applyClaudeSync('account-1', syncStatus('active'))
    gate.resolve(syncStatus('not_configured'))

    await expect(stale).resolves.toEqual(syncStatus('active'))
    expect(store.getSnapshot().claudeSync['account-1']).toEqual(syncStatus('active'))
  })

  it('attaches one push subscription and detaches it when the last consumer leaves', () => {
    const { store, api, unsubscribe, push } = fixture()

    const release = store.connect()
    const second = store.connect()
    expect(api.onAccountsUpdated).toHaveBeenCalledTimes(1)

    push(report('pushed@example.com'))
    expect(store.getSnapshot().report).toEqual(report('pushed@example.com'))

    release()
    expect(unsubscribe).not.toHaveBeenCalled()
    second()
    expect(unsubscribe).toHaveBeenCalledTimes(1)

    store.connect()
    expect(api.onAccountsUpdated).toHaveBeenCalledTimes(2)
  })
})
