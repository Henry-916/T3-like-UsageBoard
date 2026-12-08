import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AutomationSettings } from '../src/shared/automationTypes'
import type { ConsumeResetCreditOutcome, LimitAccountReading, LimitsReport } from '../src/shared/limitsTypes'
import { identityKey } from '../src/main/accounts/identities'
import { createAutomationStateStore } from '../src/main/automation/stateStore'
import { createAutomationService, type AutomationCreditResult, type AutomationService } from '../src/main/automation/service'

const T0 = Date.parse('2026-12-01T00:00:00.000Z')
const MINUTE = 60_000

const flush = () => new Promise<void>(resolve => setImmediate(resolve))

function createHarness(start = T0) {
  let nowMs = start
  let sequence = 0
  const tasks = new Map<number, { id: number; at: number; run: () => void }>()
  return {
    now: () => nowMs,
    timers: {
      setTimeout(run: () => void, ms: number) {
        const id = ++sequence
        tasks.set(id, { id, at: nowMs + Math.max(0, ms), run })
        return id
      },
      clearTimeout(handle: unknown) { tasks.delete(handle as number) }
    },
    pending: () => tasks.size,
    setNow(value: number) { nowMs = value },
    async advance(ms: number) {
      const target = nowMs + ms
      for (;;) {
        const due = [...tasks.values()]
          .filter(task => task.at <= target)
          .sort((a, b) => a.at - b.at)[0]
        if (!due) break
        tasks.delete(due.id)
        nowMs = Math.max(nowMs, due.at)
        due.run()
        await flush()
      }
      nowMs = target
    }
  }
}

const creditSettings = (overrides: Partial<AutomationSettings['codexAutoRedeem']> = {}): AutomationSettings => ({
  resetWakeup: {
    providers: { antigravity: false, codex: false },
    excludedAccountIds: []
  },
  codexAutoRedeem: { enabled: true, leadMinutes: 30, excludedAccountIds: [], ...overrides }
})

function codexAccount(options: {
  usedPercent?: number
  creditId?: string
  expiresAt?: number
  resetCredits?: number
  checkedAt?: number
  windows?: LimitAccountReading['windows']
} = {}): LimitAccountReading {
  const expires = options.expiresAt ?? T0 + 40 * MINUTE
  return {
    id: 'codex-slot-1',
    provider: 'codex',
    displayName: 'user@example.com',
    origin: 'native',
    checkedAt: new Date(options.checkedAt ?? T0).toISOString(),
    stale: false,
    resetCredits: options.resetCredits ?? 2,
    nextResetCreditId: options.creditId ?? 'credit-1',
    resetCreditsExpiresAt: new Date(expires).toISOString(),
    windows: options.windows ?? [{ id: 'primary', kind: 'session', label: '5-Hour', usedPercent: options.usedPercent ?? 40 }]
  }
}

const report = (account: LimitAccountReading, checkedAt = T0): LimitsReport => ({
  accounts: [account],
  checkedAt: new Date(checkedAt).toISOString(),
  refreshing: false
})

const directories: string[] = []
const services: AutomationService[] = []

async function stateDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'usage-automation-credit-'))
  directories.push(dir)
  return dir
}

interface SetupOptions {
  account: LimitAccountReading
  settings?: AutomationSettings
  stateFile?: string
  consume?: (accountId: string, creditId: string) => Promise<ConsumeResetCreditOutcome | AutomationCreditResult>
  refresh?: () => Promise<LimitsReport>
}

async function setup(options: SetupOptions) {
  const clock = createHarness()
  const dir = await stateDir()
  let latest = report(options.account)
  let currentSettings = options.settings ?? creditSettings()
  const consume = vi.fn(options.consume ?? (async () => 'reset' as const))
  const showReminder = vi.fn()
  const dismissReminder = vi.fn()
  const notify = vi.fn()
  const refresh = vi.fn(options.refresh ?? (async () => latest))
  const service = createAutomationService({
    stateFile: options.stateFile ?? join(dir, 'automation-state.json'),
    getSettings: async () => currentSettings,
    getReport: () => latest,
    refresh,
    exclusive: async operation => operation(),
    wakeup: async () => undefined,
    consumeCredit: consume,
    now: clock.now,
    timers: clock.timers,
    delay: async () => undefined,
    publish: () => undefined,
    showReminder,
    dismissReminder,
    notify
  })
  services.push(service)
  await service.ready
  return {
    clock,
    dir,
    stateFile: options.stateFile ?? join(dir, 'automation-state.json'),
    service,
    consume,
    refresh,
    showReminder,
    dismissReminder,
    notify,
    setReport(value: LimitsReport) { latest = value },
    setRefresh(value: () => Promise<LimitsReport>) { refresh.mockImplementation(value) },
    setSettings(value: AutomationSettings) { currentSettings = value },
    setNow(value: number) { clock.setNow(value) }
  }
}

afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.stop()))
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function remind(harness: Awaited<ReturnType<typeof setup>>, remindAt = T0 + 10 * MINUTE) {
  harness.service.observe(report(codexAccount()))
  await harness.service.idle()
  await harness.clock.advance(remindAt - harness.clock.now())
  await harness.service.idle()
}

describe('Codex reset-credit reminder and auto-redeem', () => {
  it('rechecks live usage before reminding and skips when every window is empty', async () => {
    const empty = codexAccount({ usedPercent: 0 })
    const harness = await setup({ account: empty })
    harness.service.observe(report(empty))
    await harness.service.idle()
    await harness.clock.advance(10 * MINUTE)
    await harness.service.idle()
    expect(harness.showReminder).not.toHaveBeenCalled()
    expect(harness.service.getSnapshot().pendingCredits).toEqual([])

    const used = codexAccount({ usedPercent: 40 })
    harness.setReport(report(used))
    harness.service.observe(report(used, harness.clock.now()))
    await harness.service.idle()
    expect(harness.showReminder).toHaveBeenCalledTimes(1)
    const [pending] = harness.service.getSnapshot().pendingCredits
    expect(pending).toMatchObject({
      accountId: 'codex-slot-1',
      creditId: 'credit-1',
      displayName: 'user@example.com',
      expiresAt: new Date(T0 + 40 * MINUTE).toISOString(),
      autoRedeemAt: new Date(T0 + 35 * MINUTE).toISOString()
    })
    expect(pending.accountKey).toMatch(/^[a-f0-9]{64}$/)
  })

  it('persists cancellation, hides the reminder and never consumes, even after restart', async () => {
    const dir = await stateDir()
    const stateFile = join(dir, 'automation-state.json')
    const harness = await setup({ account: codexAccount(), stateFile })
    await remind(harness)
    const [pending] = harness.service.getSnapshot().pendingCredits
    expect(pending).toBeDefined()

    await harness.service.cancelAutoRedeem(pending.accountKey, pending.creditId)
    expect(harness.service.getSnapshot().pendingCredits).toEqual([])
    expect(harness.dismissReminder).toHaveBeenCalled()
    const state = JSON.parse(await readFile(stateFile, 'utf8')) as {
      creditStates: Record<string, { status: string }>
      history: { kind: string; outcome: string }[]
    }
    expect(Object.values(state.creditStates)[0].status).toBe('cancelled')
    expect(state.history[0]).toMatchObject({ kind: 'codex_credit_cancel', outcome: 'cancelled' })

    await harness.clock.advance(25 * MINUTE)
    await harness.service.idle()
    expect(harness.consume).not.toHaveBeenCalled()

    const restartedConsume = vi.fn(async () => 'reset' as const)
    const restarted = await setup({ account: codexAccount({ checkedAt: harness.clock.now() }), stateFile, consume: restartedConsume })
    restarted.service.observe(report(codexAccount({ checkedAt: harness.clock.now() }), harness.clock.now()))
    await restarted.service.idle()
    await restarted.clock.advance(25 * MINUTE)
    await restarted.service.idle()
    expect(restartedConsume).not.toHaveBeenCalled()
  })

  it('treats dismiss as hide-only and consumes the exact credit exactly once', async () => {
    const harness = await setup({ account: codexAccount() })
    await remind(harness)
    expect(harness.service.getSnapshot().pendingCredits).toHaveLength(1)

    harness.service.dismissCreditReminder()
    expect(harness.dismissReminder).toHaveBeenCalledTimes(1)
    expect(harness.service.getSnapshot().pendingCredits).toHaveLength(1)

    await harness.clock.advance(25 * MINUTE)
    await harness.service.idle()

    expect(harness.consume).toHaveBeenCalledTimes(1)
    expect(harness.consume).toHaveBeenCalledWith('codex-slot-1', 'credit-1')
    const snapshot = harness.service.getSnapshot()
    expect(snapshot.pendingCredits).toEqual([])
    expect(snapshot.history[0]).toMatchObject({ kind: 'codex_credit_redeem', outcome: 'ok' })
    expect(harness.notify).toHaveBeenCalledWith(expect.objectContaining({ tone: 'success' }))
  })

  it('skips without consuming when the user already used the quota or the credit changed', async () => {
    const harness = await setup({ account: codexAccount() })
    await remind(harness)

    harness.setReport(report(codexAccount({ usedPercent: 0, checkedAt: harness.clock.now() }), harness.clock.now()))
    await harness.clock.advance(25 * MINUTE)
    await harness.service.idle()

    expect(harness.consume).not.toHaveBeenCalled()
    const snapshot = harness.service.getSnapshot()
    expect(snapshot.pendingCredits).toEqual([])
    expect(snapshot.history[0]).toMatchObject({ kind: 'codex_credit_redeem', outcome: 'skipped' })
  })

  it('gives a 60-second cancellation buffer for a late reminder', async () => {
    const account = codexAccount({ expiresAt: T0 + 2 * MINUTE })
    const harness = await setup({ account })
    harness.service.observe(report(account))
    await harness.service.idle()

    const [pending] = harness.service.getSnapshot().pendingCredits
    expect(pending.autoRedeemAt).toBe(new Date(T0 + MINUTE).toISOString())

    await harness.clock.advance(MINUTE)
    await harness.service.idle()
    expect(harness.consume).toHaveBeenCalledTimes(1)
  })

  it('safely skips a reminder with less than 20 seconds left', async () => {
    const account = codexAccount({ expiresAt: T0 + 10_000 })
    const harness = await setup({ account })
    harness.service.observe(report(account))
    await harness.service.idle()

    expect(harness.showReminder).not.toHaveBeenCalled()
    expect(harness.consume).not.toHaveBeenCalled()
    expect(harness.service.getSnapshot().pendingCredits).toEqual([])
    expect(harness.service.getSnapshot().history[0]).toMatchObject({ kind: 'codex_credit_remind', outcome: 'skipped' })
  })

  it('honours cancellation that lands while the final live recheck is still awaited', async () => {
    const harness = await setup({ account: codexAccount() })
    await remind(harness)
    const [pending] = harness.service.getSnapshot().pendingCredits

    let release: ((value: LimitsReport) => void) | undefined
    let hold = true
    harness.setRefresh(() => hold
      ? new Promise<LimitsReport>(resolve => { release = resolve })
      : Promise.resolve(report(codexAccount())))

    await harness.clock.advance(25 * MINUTE)
    await flush()
    expect(release).toBeDefined()
    await harness.service.cancelAutoRedeem(pending.accountKey, pending.creditId)
    hold = false
    release!(report(codexAccount({ checkedAt: harness.clock.now() }), harness.clock.now()))
    await harness.service.idle()

    expect(harness.consume).not.toHaveBeenCalled()
    const persistedState = JSON.parse(await readFile(harness.stateFile, 'utf8')) as {
      creditStates: Record<string, { status: string }>
    }
    expect(Object.values(persistedState.creditStates)[0].status).toBe('cancelled')
  })

  it('writes the irreversible submission marker before calling the consumer', async () => {
    let persisted: { status?: string; detail?: string } | undefined
    const stateFile = join(await stateDir(), 'automation-state.json')
    const harness = await setup({
      account: codexAccount(),
      stateFile,
      consume: async () => {
        const state = JSON.parse(await readFile(stateFile, 'utf8')) as {
          creditStates: Record<string, { status: string; detail?: string }>
        }
        persisted = Object.values(state.creditStates)[0]
        return 'reset'
      }
    })
    await remind(harness)
    await harness.clock.advance(25 * MINUTE)
    await harness.service.idle()

    expect(persisted).toMatchObject({ status: 'redeemed', detail: 'auto-redeem:submitted' })
    expect(harness.consume).toHaveBeenCalledTimes(1)
  })

  it('maps nothingToReset to skipped without a success notification', async () => {
    const harness = await setup({ account: codexAccount(), consume: async () => 'nothingToReset' })
    await remind(harness)
    await harness.clock.advance(25 * MINUTE)
    await harness.service.idle()

    expect(harness.consume).toHaveBeenCalledTimes(1)
    expect(harness.service.getSnapshot().history[0]).toMatchObject({ kind: 'codex_credit_redeem', outcome: 'skipped' })
    expect(harness.notify).not.toHaveBeenCalled()
  })

  it('requires a positive live credit count before reminding or snapshotting', async () => {
    const zero = codexAccount({ resetCredits: 0 })
    const zeroHarness = await setup({ account: zero })
    zeroHarness.service.observe(report(zero))
    await zeroHarness.service.idle()
    await zeroHarness.clock.advance(10 * MINUTE)
    await zeroHarness.service.idle()
    expect(zeroHarness.showReminder).not.toHaveBeenCalled()
    expect(zeroHarness.service.getSnapshot().pendingCredits).toEqual([])
    expect(zeroHarness.consume).not.toHaveBeenCalled()

    const unknown = { ...codexAccount(), resetCredits: undefined }
    const unknownHarness = await setup({ account: unknown })
    unknownHarness.service.observe(report(unknown))
    await unknownHarness.service.idle()
    await unknownHarness.clock.advance(10 * MINUTE)
    await unknownHarness.service.idle()
    expect(unknownHarness.showReminder).not.toHaveBeenCalled()
    expect(unknownHarness.service.getSnapshot().pendingCredits).toEqual([])
    expect(unknownHarness.consume).not.toHaveBeenCalled()
  })

  it('keeps a persisted reminder hidden through stale hydration and restores it on a fresh matching report', async () => {
    const dir = await stateDir()
    const stateFile = join(dir, 'automation-state.json')
    const first = await setup({ account: codexAccount(), stateFile })
    await remind(first)
    expect(first.service.getSnapshot().pendingCredits).toHaveLength(1)
    await first.service.stop()

    const consume = vi.fn(async () => 'reset' as const)
    const stale = { ...codexAccount({ checkedAt: T0 + 10 * MINUTE }), stale: true }
    const second = await setup({ account: stale, stateFile, consume })
    second.setNow(T0 + 10 * MINUTE)
    second.service.observe(report(stale, T0 + 10 * MINUTE))
    await second.service.idle()
    expect(second.service.getSnapshot().pendingCredits).toEqual([])
    expect(second.showReminder).not.toHaveBeenCalled()
    await second.clock.advance(10 * MINUTE)
    await second.service.idle()
    expect(consume).not.toHaveBeenCalled()

    const fresh = codexAccount({ checkedAt: second.clock.now() })
    second.setReport(report(fresh, second.clock.now()))
    second.service.observe(report(fresh, second.clock.now()))
    await second.service.idle()
    expect(second.service.getSnapshot().pendingCredits).toHaveLength(1)
    expect(second.showReminder).toHaveBeenCalledWith([
      expect.objectContaining({ creditId: 'credit-1', displayName: 'user@example.com' })
    ])

    await second.clock.advance(15 * MINUTE)
    await second.service.idle()
    expect(consume).toHaveBeenCalledTimes(1)
  })

  it('keeps a manual dismissal through a transient stale report', async () => {
    const harness = await setup({ account: codexAccount() })
    await remind(harness)
    expect(harness.showReminder).toHaveBeenCalledTimes(1)
    harness.service.dismissCreditReminder()

    const stale = { ...codexAccount({ checkedAt: T0 + 10 * MINUTE }), stale: true }
    harness.setReport(report(stale, T0 + 10 * MINUTE))
    harness.service.observe(report(stale, T0 + 10 * MINUTE))
    await harness.service.idle()
    expect(harness.service.getSnapshot().pendingCredits).toEqual([])

    const fresh = codexAccount({ checkedAt: T0 + 10 * MINUTE })
    harness.setReport(report(fresh, T0 + 10 * MINUTE))
    harness.service.observe(report(fresh, T0 + 10 * MINUTE))
    await harness.service.idle()
    expect(harness.service.getSnapshot().pendingCredits).toHaveLength(1)
    expect(harness.showReminder).toHaveBeenCalledTimes(1)
  })

  it('immediately hides and clears a reminder when auto-redeem is disabled, then restores it', async () => {
    const harness = await setup({ account: codexAccount() })
    await remind(harness)
    expect(harness.service.getSnapshot().pendingCredits).toHaveLength(1)

    harness.setSettings(creditSettings({ enabled: false }))
    await harness.service.settingsChanged()
    expect(harness.service.getSnapshot().pendingCredits).toEqual([])
    await harness.clock.advance(25 * MINUTE)
    await harness.service.idle()
    expect(harness.consume).not.toHaveBeenCalled()
    const disabledState = JSON.parse(await readFile(harness.stateFile, 'utf8')) as {
      creditStates: Record<string, { status: string }>
    }
    expect(Object.values(disabledState.creditStates)[0].status).toBe('reminded')

    harness.setSettings(creditSettings())
    await harness.service.settingsChanged()
    await harness.service.idle()
    expect(harness.consume).toHaveBeenCalledTimes(1)
    expect(harness.service.getSnapshot().pendingCredits).toEqual([])
  })

  it('hides and clears an excluded account reminder without consuming', async () => {
    const harness = await setup({ account: codexAccount() })
    await remind(harness)
    harness.setSettings(creditSettings({ excludedAccountIds: ['codex-slot-1'] }))
    await harness.service.settingsChanged()
    expect(harness.service.getSnapshot().pendingCredits).toEqual([])
    await harness.clock.advance(25 * MINUTE)
    await harness.service.idle()
    expect(harness.consume).not.toHaveBeenCalled()
  })

  it('hydrates history display names from the live account while the state file stays masked', async () => {
    const harness = await setup({ account: codexAccount() })
    await remind(harness)
    await harness.clock.advance(25 * MINUTE)
    await harness.service.idle()
    expect(harness.consume).toHaveBeenCalledTimes(1)
    const snapshot = harness.service.getSnapshot()
    expect(snapshot.history[0].displayName).toBe('user@example.com')
    const persisted = JSON.parse(await readFile(harness.stateFile, 'utf8')) as {
      history: { id: string; displayName: string }[]
    }
    expect(persisted.history[0].displayName).toBe('u***@example.com')
    expect(persisted.history[0].id).toMatch(/^[a-f0-9]{64}:/)
  })

  it('keeps a cancelled still-valid ticket beyond the normal 30-day history TTL', async () => {
    const { createAutomationStateStore } = await import('../src/main/automation/stateStore')
    const dir = await stateDir()
    const nowMs = T0 + 40 * 24 * 3_600_000
    const store = createAutomationStateStore({ file: join(dir, 'automation-state.json'), now: () => nowMs })
    await store.commit({
      wakeupCooldowns: {},
      history: [],
      creditStates: {
        live: {
          status: 'cancelled', accountId: 'a'.repeat(64), displayName: 'u***@example.com',
          creditId: 'credit-live', expiresAt: new Date(nowMs + 3_600_000).toISOString(),
          autoRedeemAt: new Date(nowMs + 3_000_000).toISOString(), updatedAt: nowMs - 40 * 24 * 3_600_000
        },
        stale: {
          status: 'cancelled', accountId: 'b'.repeat(64), displayName: 'u***@example.com',
          creditId: 'credit-stale', expiresAt: new Date(nowMs - 1_000).toISOString(),
          autoRedeemAt: new Date(nowMs - 2_000).toISOString(), updatedAt: nowMs - 40 * 24 * 3_600_000
        }
      }
    })
    expect(Object.keys(store.get().creditStates)).toEqual(['live'])
  })

  it('records readable reminder context and the confirmed remaining credit count', async () => {
    const harness = await setup({
      account: codexAccount(),
      consume: async () => ({ outcome: 'reset', remainingCredits: 3 })
    })
    await remind(harness)
    expect(harness.service.getSnapshot().history[0]).toMatchObject({
      kind: 'codex_credit_remind', outcome: 'ok', detail: '已发送到期提醒',
      windowLabel: '自动重置', trigger: 'scheduled'
    })

    await harness.clock.advance(25 * MINUTE)
    await harness.service.idle()
    expect(harness.service.getSnapshot().history[0]).toMatchObject({
      kind: 'codex_credit_redeem', outcome: 'ok', detail: '已重置额度，剩余 3 张',
      windowLabel: '自动重置', trigger: 'scheduled'
    })
  })

  it('falls back to the plain reset message when no remaining count is confirmed', async () => {
    const harness = await setup({ account: codexAccount() })
    await remind(harness)
    await harness.clock.advance(25 * MINUTE)
    await harness.service.idle()
    expect(harness.service.getSnapshot().history[0]).toMatchObject({
      kind: 'codex_credit_redeem', outcome: 'ok', detail: '已重置额度'
    })
  })

  it.each([
    ['timeout', '发送请求超时'],
    ['auth_expired', '登录已失效']
  ] as const)('writes the short failure reason for a typed %s cause', async (cause, detail) => {
    const error = Object.assign(new Error('manual reset failed'), { cause })
    const harness = await setup({
      account: codexAccount(),
      consume: async () => { throw error }
    })
    await remind(harness)
    await harness.clock.advance(25 * MINUTE)
    await harness.service.idle()
    expect(harness.service.getSnapshot().history[0]).toMatchObject({
      kind: 'codex_credit_redeem', outcome: 'failed', detail, windowLabel: '自动重置'
    })
  })

  it('clears history without cancelling a pending credit', async () => {
    const harness = await setup({ account: codexAccount() })
    await remind(harness)
    expect(harness.service.getSnapshot().pendingCredits).toHaveLength(1)

    const snapshot = await harness.service.clearHistory()
    expect(snapshot.history).toEqual([])
    expect(snapshot.pendingCredits).toHaveLength(1)
    const persisted = JSON.parse(await readFile(harness.stateFile, 'utf8')) as {
      creditStates: Record<string, { status: string }>
    }
    expect(Object.values(persisted.creditStates)).toEqual([expect.objectContaining({ status: 'reminded' })])
  })
})

// SPEC-015 §4.4: `leadMinutes: 0` never reminds, yet still redeems silently five minutes before
// expiry. Every case below uses `@example.com` identities and a temporary state directory.
describe('Codex reset-credit silent auto-redeem (leadMinutes: 0)', () => {
  const silent = () => creditSettings({ leadMinutes: 0 })
  const accountKey = identityKey('codex', 'email:user@example.com')

  it('never reminds or writes a reminder record, and redeems five minutes before expiry', async () => {
    const harness = await setup({ account: codexAccount(), settings: silent() })
    harness.service.observe(report(codexAccount()))
    await harness.service.idle()
    expect(harness.showReminder).not.toHaveBeenCalled()
    expect(harness.service.getSnapshot().pendingCredits).toEqual([])
    expect(harness.service.getSnapshot().history).toEqual([])

    await harness.clock.advance(34 * MINUTE)
    await harness.service.idle()
    expect(harness.consume).not.toHaveBeenCalled()

    await harness.clock.advance(MINUTE)
    await harness.service.idle()
    expect(harness.consume).toHaveBeenCalledTimes(1)
    expect(harness.consume).toHaveBeenCalledWith('codex-slot-1', 'credit-1')

    const snapshot = harness.service.getSnapshot()
    expect(snapshot.pendingCredits).toEqual([])
    expect(snapshot.history.map(row => row.kind)).toEqual(['codex_credit_redeem'])
    expect(snapshot.history[0]).toMatchObject({ outcome: 'ok' })
    expect(harness.notify).toHaveBeenCalledWith(expect.objectContaining({ tone: 'success' }))
    expect(harness.showReminder).not.toHaveBeenCalled()
    const persisted = JSON.parse(await readFile(harness.stateFile, 'utf8')) as {
      creditStates: Record<string, { status: string }>
    }
    expect(Object.values(persisted.creditStates)).toEqual([expect.objectContaining({ status: 'redeemed' })])
  })

  it('skips safely without a live refresh once the known ticket is already inside the margin', async () => {
    const account = codexAccount({ expiresAt: T0 + 8_000 })
    const harness = await setup({ account, settings: silent() })
    harness.service.observe(report(account))
    await harness.service.idle()
    await harness.service.idle()

    expect(harness.consume).not.toHaveBeenCalled()
    expect(harness.refresh).not.toHaveBeenCalled()
    expect(harness.showReminder).not.toHaveBeenCalled()
    expect(harness.service.getSnapshot().pendingCredits).toEqual([])
    expect(harness.service.getSnapshot().history[0]).toMatchObject({
      kind: 'codex_credit_redeem', outcome: 'skipped', detail: '剩余时间不足，已跳过'
    })
  })

  it('skips when the live recheck itself eats the remaining margin', async () => {
    const harness = await setup({ account: codexAccount(), settings: silent() })
    harness.service.observe(report(codexAccount()))
    await harness.service.idle()
    harness.setRefresh(async () => report(
      codexAccount({ expiresAt: harness.clock.now() + 4_000 }), harness.clock.now()))

    await harness.clock.advance(35 * MINUTE)
    await harness.service.idle()

    expect(harness.refresh).toHaveBeenCalledTimes(1)
    expect(harness.consume).not.toHaveBeenCalled()
    expect(harness.service.getSnapshot().history[0]).toMatchObject({
      kind: 'codex_credit_redeem', outcome: 'skipped', detail: '剩余时间不足，已跳过'
    })
  })

  it('skips when the refreshed ticket is already expired, and stays silent when it went stale', async () => {
    const expired = await setup({ account: codexAccount(), settings: silent() })
    expired.service.observe(report(codexAccount()))
    await expired.service.idle()
    expired.setRefresh(async () => report(
      codexAccount({ expiresAt: T0 - 1_000 }), expired.clock.now()))
    await expired.clock.advance(35 * MINUTE)
    await expired.service.idle()
    expect(expired.consume).not.toHaveBeenCalled()
    expect(expired.service.getSnapshot().history[0]).toMatchObject({
      kind: 'codex_credit_redeem', outcome: 'skipped', detail: '重置券已不可用'
    })

    const stale = await setup({ account: codexAccount(), settings: silent() })
    stale.service.observe(report(codexAccount()))
    await stale.service.idle()
    stale.setRefresh(async () => report(
      { ...codexAccount(), stale: true }, stale.clock.now()))
    await stale.clock.advance(35 * MINUTE)
    await stale.service.idle()
    expect(stale.consume).not.toHaveBeenCalled()
    expect(stale.service.getSnapshot().history).toEqual([])
    expect(stale.service.getSnapshot().pendingCredits).toEqual([])
  })

  it('skips with a redeem record but no reminder when every window is still empty', async () => {
    const account = codexAccount({ usedPercent: 0 })
    const harness = await setup({ account, settings: silent() })
    harness.service.observe(report(account))
    await harness.service.idle()
    await harness.clock.advance(35 * MINUTE)
    await harness.service.idle()

    expect(harness.consume).not.toHaveBeenCalled()
    expect(harness.showReminder).not.toHaveBeenCalled()
    expect(harness.service.getSnapshot().history[0]).toMatchObject({
      kind: 'codex_credit_redeem', outcome: 'skipped'
    })
  })

  it('does not redeem before the revised expiry enters its five-minute window', async () => {
    const account = codexAccount({ expiresAt: T0 + 3 * MINUTE })
    const harness = await setup({
      account,
      settings: silent(),
      // Every live recheck reports a renewed ticket: the silent window must move with it.
      refresh: async () => report(codexAccount({ expiresAt: T0 + 30 * MINUTE }))
    })
    harness.service.observe(report(account))
    await harness.service.idle()
    expect(harness.consume).not.toHaveBeenCalled()

    await harness.clock.advance(22 * MINUTE)
    await harness.service.idle()
    expect(harness.consume).not.toHaveBeenCalled()

    await harness.clock.advance(3 * MINUTE)
    await harness.service.idle()
    expect(harness.consume).toHaveBeenCalledTimes(1)
  })

  it('keeps a persisted reminder cancellable after switching to 无 and never consumes', async () => {
    const harness = await setup({ account: codexAccount() })
    await remind(harness)
    const [pending] = harness.service.getSnapshot().pendingCredits

    harness.setSettings(silent())
    await harness.service.settingsChanged()
    await harness.service.idle()
    // SPEC-015 §4.4 allows the existing reminder to keep its original cancellable autoRedeemAt.
    expect(harness.service.getSnapshot().pendingCredits).toHaveLength(1)

    await harness.service.cancelAutoRedeem(pending.accountKey, pending.creditId)
    await harness.clock.advance(25 * MINUTE)
    await harness.service.idle()
    expect(harness.consume).not.toHaveBeenCalled()
  })

  it('re-plans an unreminded ticket onto a reminder when the lead is restored', async () => {
    const harness = await setup({ account: codexAccount(), settings: silent() })
    harness.service.observe(report(codexAccount()))
    await harness.service.idle()
    expect(harness.showReminder).not.toHaveBeenCalled()

    harness.setSettings(creditSettings({ leadMinutes: 180 }))
    await harness.service.settingsChanged()
    await harness.service.idle()

    expect(harness.showReminder).toHaveBeenCalledTimes(1)
    expect(harness.consume).not.toHaveBeenCalled()
    const [pending] = harness.service.getSnapshot().pendingCredits
    expect(pending).toMatchObject({
      creditId: 'credit-1',
      expiresAt: new Date(T0 + 40 * MINUTE).toISOString(),
      autoRedeemAt: new Date(T0 + 35 * MINUTE).toISOString()
    })
  })

  it('never dispatches when the user leaves 无 while the silent recheck is awaited', async () => {
    const account = codexAccount({ expiresAt: T0 + 10 * MINUTE })
    const harness = await setup({ account, settings: silent() })
    harness.service.observe(report(account))
    await harness.service.idle()

    let release: ((value: LimitsReport) => void) | undefined
    let hold = true
    harness.setRefresh(() => hold
      ? new Promise<LimitsReport>(resolve => { release = resolve })
      : Promise.resolve(report(account, harness.clock.now())))

    await harness.clock.advance(5 * MINUTE)
    await flush()
    expect(release).toBeDefined()

    harness.setSettings(creditSettings())
    await harness.service.settingsChanged()
    expect(harness.consume).not.toHaveBeenCalled()

    hold = false
    release!(report(account, harness.clock.now()))
    await harness.service.idle()

    expect(harness.consume).not.toHaveBeenCalled()
    expect(harness.showReminder).toHaveBeenCalled()
    expect(harness.service.getSnapshot().pendingCredits).toHaveLength(1)
    const persisted = JSON.parse(await readFile(harness.stateFile, 'utf8')) as {
      creditStates: Record<string, { status: string }>
    }
    expect(Object.values(persisted.creditStates)).toEqual([expect.objectContaining({ status: 'reminded' })])
  })

  it('treats a rejection after a mode change as no decision, so the new plan still runs', async () => {
    const account = codexAccount({ expiresAt: T0 + 10 * MINUTE })
    const harness = await setup({ account, settings: silent() })
    harness.service.observe(report(account))
    await harness.service.idle()

    let reject: ((error: Error) => void) | undefined
    harness.setRefresh(() => new Promise<LimitsReport>((_resolve, fail) => { reject = fail }))
    await harness.clock.advance(5 * MINUTE)
    await flush()
    expect(reject).toBeDefined()

    harness.setSettings(creditSettings())
    await harness.service.settingsChanged()
    harness.setRefresh(async () => report(account, harness.clock.now()))
    reject!(new Error('refresh failed'))
    await harness.service.idle()

    expect(harness.service.getSnapshot().history.every(row => row.outcome !== 'failed')).toBe(true)
    expect(harness.showReminder).toHaveBeenCalled()
    expect(harness.consume).not.toHaveBeenCalled()
  })

  it('ignores a guessed cancellation that was never shown and still redeems silently', async () => {
    const harness = await setup({ account: codexAccount(), settings: silent() })
    harness.service.observe(report(codexAccount()))
    await harness.service.idle()

    const snapshot = await harness.service.cancelAutoRedeem(accountKey, 'credit-1')
    expect(snapshot.pendingCredits).toEqual([])
    expect(snapshot.history).toEqual([])

    await harness.clock.advance(35 * MINUTE)
    await harness.service.idle()
    expect(harness.consume).toHaveBeenCalledTimes(1)
    expect(harness.service.getSnapshot().history.map(row => row.kind)).toEqual(['codex_credit_redeem'])
  })

  it('does not let a guessed cancellation take over the silent write-ahead marker', async () => {
    let releaseConsume: ((value: ConsumeResetCreditOutcome) => void) | undefined
    const account = codexAccount({ expiresAt: T0 + 6 * MINUTE })
    const harness = await setup({
      account,
      settings: silent(),
      consume: () => new Promise<ConsumeResetCreditOutcome>(resolve => { releaseConsume = resolve })
    })
    harness.service.observe(report(account))
    await harness.service.idle()

    await harness.clock.advance(MINUTE)
    await vi.waitFor(() => { expect(releaseConsume).toBeDefined() })

    await harness.service.cancelAutoRedeem(accountKey, 'credit-1')
    releaseConsume!('reset')
    await harness.service.idle()

    expect(harness.consume).toHaveBeenCalledTimes(1)
    const history = harness.service.getSnapshot().history
    expect(history[0]).toMatchObject({ kind: 'codex_credit_redeem', outcome: 'ok' })
    expect(history.some(row => row.kind === 'codex_credit_cancel')).toBe(false)
  })

  it('recovers a crashed silent marker as failed instead of replaying the redemption', async () => {
    const dir = await stateDir()
    const stateFile = join(dir, 'automation-state.json')
    const seeded = createAutomationStateStore({ file: stateFile, now: () => T0 - 1_000 })
    await seeded.commit({
      wakeupCooldowns: {},
      history: [],
      creditStates: {
        [`${accountKey}:credit-1`]: {
          status: 'redeemed', detail: 'auto-redeem:submitted', accountId: accountKey,
          displayName: 'u***@example.com', creditId: 'credit-1',
          expiresAt: new Date(T0 + 30 * MINUTE).toISOString(),
          autoRedeemAt: new Date(T0 + 25 * MINUTE).toISOString(),
          updatedAt: T0 - 1_000
        }
      }
    })

    const harness = await setup({
      account: codexAccount({ expiresAt: T0 + 30 * MINUTE }), settings: silent(), stateFile
    })
    harness.service.observe(report(codexAccount({ expiresAt: T0 + 30 * MINUTE })))
    await harness.service.idle()
    await harness.clock.advance(30 * MINUTE)
    await harness.service.idle()

    expect(harness.consume).not.toHaveBeenCalled()
    expect(harness.service.getSnapshot().pendingCredits).toEqual([])
    const persisted = JSON.parse(await readFile(stateFile, 'utf8')) as {
      creditStates: Record<string, { status: string }>
    }
    expect(Object.values(persisted.creditStates)).toEqual([expect.objectContaining({ status: 'failed' })])
  })

  it('records a terminal skip when the write-ahead itself consumes the remaining margin', async () => {
    // Re-import the service against a writer that holds only the irreversible marker write, so the
    // wall clock can move between that write and the post-marker guard deterministically.
    vi.resetModules()
    let releaseMarker: (() => void) | undefined
    vi.doMock('../src/main/jsonFile', async importOriginal => {
      const actual = await importOriginal<typeof import('../src/main/jsonFile')>()
      return {
        ...actual,
        writeJsonAtomic: (file: string, value: unknown) => {
          if (JSON.stringify(value).includes('auto-redeem:submitted')) {
            return new Promise<void>(resolve => { releaseMarker = resolve })
          }
          return actual.writeJsonAtomic(file, value)
        }
      }
    })
    try {
      const { createAutomationService: createService } = await import('../src/main/automation/service')
      const clock = createHarness()
      const dir = await stateDir()
      const stateFile = join(dir, 'automation-state.json')
      const account = codexAccount()
      const latest = report(account)
      const consume = vi.fn(async () => 'reset' as const)
      const service = createService({
        stateFile,
        getSettings: async () => silent(),
        getReport: () => latest,
        refresh: async () => latest,
        exclusive: async operation => operation(),
        wakeup: async () => undefined,
        consumeCredit: consume,
        now: clock.now,
        timers: clock.timers,
        delay: async () => undefined,
        notify: vi.fn()
      })
      services.push(service)
      await service.ready
      service.observe(latest)
      await service.idle()

      await clock.advance(35 * MINUTE)
      await vi.waitFor(() => { expect(releaseMarker).toBeDefined() })
      // Two seconds before expiry: inside AUTO_REDEEM_MARGIN once the marker lands.
      clock.setNow(Date.parse(account.resetCreditsExpiresAt!) - 2_000)
      releaseMarker!()
      await service.idle()

      expect(consume).not.toHaveBeenCalled()
      const snapshot = service.getSnapshot()
      expect(snapshot.pendingCredits).toEqual([])
      expect(snapshot.history[0]).toMatchObject({
        kind: 'codex_credit_redeem', outcome: 'skipped', detail: '剩余时间不足，已跳过'
      })
      const persisted = JSON.parse(await readFile(stateFile, 'utf8')) as {
        creditStates: Record<string, { status: string; detail?: string }>
      }
      expect(Object.values(persisted.creditStates)).toEqual([expect.objectContaining({ status: 'skipped' })])
    } finally {
      vi.doUnmock('../src/main/jsonFile')
      vi.resetModules()
    }
  })
})
