import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AutomationSettings } from '../src/shared/automationTypes'
import type { ConsumeResetCreditOutcome, LimitAccountReading, LimitsReport } from '../src/shared/limitsTypes'
import { createAutomationService, type AutomationService } from '../src/main/automation/service'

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
    providers: { antigravity: false, codex: false, claude: false },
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
  consume?: (accountId: string, creditId: string) => Promise<ConsumeResetCreditOutcome>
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
})
