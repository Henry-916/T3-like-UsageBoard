import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AutomationSettings } from '../src/shared/automationTypes'
import type { LimitAccountReading, LimitWindow, LimitsReport } from '../src/shared/limitsTypes'
import { createAutomationService, type AutomationService } from '../src/main/automation/service'

const T0 = Date.parse('2026-12-01T00:00:00.000Z')

const flush = () => new Promise<void>(resolve => setImmediate(resolve))

function createHarness(start = T0) {
  let nowMs = start
  let sequence = 0
  const tasks = new Map<number, { id: number; at: number; run: () => void }>()
  const timers = {
    setTimeout(run: () => void, ms: number) {
      const id = ++sequence
      tasks.set(id, { id, at: nowMs + Math.max(0, ms), run })
      return id
    },
    clearTimeout(handle: unknown) {
      tasks.delete(handle as number)
    }
  }
  return {
    now: () => nowMs,
    timers,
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

const settings = (overrides: Partial<AutomationSettings> = {}): AutomationSettings => ({
  resetWakeup: {
    providers: { antigravity: true, codex: true },
    excludedAccountIds: []
  },
  codexAutoRedeem: { enabled: false, leadMinutes: 180, excludedAccountIds: [] },
  ...overrides
})

function account(overrides: Partial<LimitAccountReading> = {}, clock = T0): LimitAccountReading {
  return {
    id: 'account-1',
    provider: 'codex',
    displayName: 'user@example.com',
    origin: 'native',
    windows: [],
    checkedAt: new Date(clock).toISOString(),
    stale: false,
    ...overrides
  }
}

function window(overrides: Partial<LimitWindow> = {}): LimitWindow {
  return { id: 'primary', kind: 'session', label: '5-Hour', usedPercent: 50, ...overrides }
}

function report(accounts: LimitAccountReading[], options: { refreshing?: boolean; checkedAt?: string } = {}): LimitsReport {
  return {
    accounts,
    checkedAt: options.checkedAt ?? new Date(T0).toISOString(),
    refreshing: options.refreshing ?? false
  }
}

const directories: string[] = []
const services: AutomationService[] = []

async function stateDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'usage-automation-wakeup-'))
  directories.push(dir)
  return dir
}

interface SetupOptions {
  settings?: AutomationSettings
  account?: LimitAccountReading
  refresh?: (includeAccountIds?: string[]) => Promise<LimitsReport>
  wakeup?: (account: unknown, window: LimitWindow) => Promise<void>
  stateFile?: string
  notify?: (notice: { title: string; body: string; tone: 'success' | 'failure' }) => void
}

async function setup(options: SetupOptions = {}) {
  const clock = createHarness()
  const dir = await stateDir()
  const wakeup = vi.fn(options.wakeup ?? (async () => undefined))
  const notify = vi.fn(options.notify ?? (() => undefined))
  const refresh = vi.fn(options.refresh ?? (async () => latest))
  let latest = report([options.account ?? account()])
  let current = options.settings ?? settings()
  const service = createAutomationService({
    stateFile: options.stateFile ?? join(dir, 'automation-state.json'),
    getSettings: async () => current,
    getReport: () => latest,
    refresh,
    exclusive: async operation => operation(),
    wakeup,
    consumeCredit: vi.fn(async () => 'reset' as const),
    now: clock.now,
    timers: clock.timers,
    delay: async () => undefined,
    publish: () => undefined,
    showReminder: () => undefined,
    dismissReminder: () => undefined,
    notify
  })
  services.push(service)
  await service.ready
  return {
    clock,
    dir,
    service,
    wakeup,
    notify,
    refresh,
    setLatest(value: LimitsReport) { latest = value },
    getLatest: () => latest,
    setSettings(value: AutomationSettings) { current = value }
  }
}

afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.stop()))
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('wakeup transition state machine', () => {
  it('never triggers from a cold-start cache or a window that was already full', async () => {
    const harness = await setup()
    harness.setLatest(report([account({ stale: true, windows: [window({ usedPercent: 0 })] })]))
    harness.service.observe(report([account({ stale: true, windows: [window({ usedPercent: 0 })] })]))
    await harness.service.idle()
    expect(harness.wakeup).not.toHaveBeenCalled()

    const initial = report([account({ windows: [window({ usedPercent: 0 })] })])
    harness.setLatest(initial)
    harness.service.observe(initial)
    await harness.service.idle()
    expect(harness.wakeup).not.toHaveBeenCalled()

    harness.service.observe(initial)
    await harness.service.idle()
    expect(harness.wakeup).not.toHaveBeenCalled()
  })

  it('triggers exactly once after a consumed session resets without a new countdown', async () => {
    const first = report([account({ windows: [window({ usedPercent: 50, resetsAt: new Date(T0 + 2 * 3_600_000).toISOString() })] })])
    const harness = await setup({ refresh: async () => second })
    const second = report([account({ windows: [window({ usedPercent: 0 })] }, T0 + 60_000)])
    harness.setLatest(first)
    harness.service.observe(first)
    await harness.service.idle()
    expect(harness.wakeup).not.toHaveBeenCalled()

    harness.clock.setNow(T0 + 60_000)
    harness.setLatest(second)
    harness.service.observe(second)
    await harness.service.idle()

    expect(harness.wakeup).toHaveBeenCalledTimes(1)
    expect(harness.wakeup.mock.calls[0][0]).toMatchObject({ id: 'account-1', provider: 'codex' })
    expect(harness.wakeup.mock.calls[0][1]).toMatchObject({ id: 'primary', kind: 'session' })
    expect(harness.service.getSnapshot().history[0]).toMatchObject({ kind: 'wakeup', outcome: 'ok' })

    harness.service.observe(second)
    await harness.service.idle()
    expect(harness.wakeup).toHaveBeenCalledTimes(1)
  })

  it('skips a reset that already locked an earlier new countdown', async () => {
    const first = report([account({ windows: [window({ usedPercent: 50, resetsAt: new Date(T0 + 60_000).toISOString() })] })])
    const harness = await setup({
      refresh: async () => first,
      account: account({ windows: [window({ usedPercent: 50, resetsAt: new Date(T0 + 60_000).toISOString() })] })
    })
    harness.service.observe(first)
    await harness.service.idle()

    const second = report([account({
      windows: [window({ usedPercent: 0, resetsAt: new Date(T0 + 120_000 + 4 * 3_600_000).toISOString() })]
    }, T0 + 120_000)])
    harness.clock.setNow(T0 + 120_000)
    harness.setLatest(second)
    harness.service.observe(second)
    await harness.service.idle()

    expect(harness.wakeup).not.toHaveBeenCalled()
  })

  it('isolates Antigravity families and skips a family whose weekly quota is spent', async () => {
    const windows = (geminiSession: number, threePSession: number): LimitWindow[] => [
      window({ id: 'gemini-5h', label: 'Gemini · 5-hour', usedPercent: geminiSession }),
      window({ id: 'gemini-weekly', kind: 'weekly', label: 'Gemini · Weekly', usedPercent: 100 }),
      window({ id: '3p-5h', label: 'Claude & GPT (shared) · 5-hour', usedPercent: threePSession }),
      window({ id: '3p-weekly', kind: 'weekly', label: 'Claude & GPT (shared) · Weekly', usedPercent: 10 })
    ]
    const first = report([account({ provider: 'antigravity', current: true, windows: windows(50, 40) })])
    const harness = await setup({
      account: account({ provider: 'antigravity', current: true, windows: windows(50, 40) }),
      refresh: async () => second
    })
    harness.service.observe(first)
    await harness.service.idle()

    const second = report([account({ provider: 'antigravity', current: true, windows: windows(0, 0) }, T0 + 60_000)])
    harness.clock.setNow(T0 + 60_000)
    harness.setLatest(second)
    harness.service.observe(second)
    await harness.service.idle()

    expect(harness.wakeup).toHaveBeenCalledTimes(1)
    expect(harness.wakeup.mock.calls[0][1]).toMatchObject({ id: '3p-5h' })
  })

  it('wakes an inactive managed Antigravity account and names it in the success re-check', async () => {
    const consumedWindows = [window({ id: 'gemini-5h', label: 'Gemini · 5-hour', usedPercent: 50 })]
    const resetWindows = [
      window({ id: 'gemini-5h', label: 'Gemini · 5-hour', usedPercent: 0 }),
      window({ id: 'gemini-weekly', kind: 'weekly', label: 'Gemini · Weekly', usedPercent: 10 })
    ]
    const consumed = report([account({ provider: 'antigravity', current: false, windows: consumedWindows })])
    const second = report([account({ provider: 'antigravity', current: false, windows: resetWindows }, T0 + 60_000)])
    const harness = await setup({
      account: account({ provider: 'antigravity', current: false, windows: consumedWindows }),
      refresh: async () => second
    })
    harness.service.observe(consumed)
    await harness.service.idle()

    harness.clock.setNow(T0 + 60_000)
    harness.setLatest(second)
    harness.service.observe(second)
    await harness.service.idle()

    expect(harness.wakeup).toHaveBeenCalledTimes(1)
    expect(harness.wakeup.mock.calls[0][0]).toMatchObject({ id: 'account-1', provider: 'antigravity', current: false })
    // A targeted re-check is what actually re-probes the inactive account.
    expect(harness.refresh).toHaveBeenCalledWith(['account-1'])
  })

  it('re-checks only the accounts behind due reset windows', async () => {
    const agyWindows = [window({
      id: 'gemini-5h', label: 'Gemini · 5-hour', usedPercent: 30,
      resetsAt: new Date(T0 + 10 * 60_000).toISOString()
    })]
    const codexWindows = [window({
      usedPercent: 10, resetsAt: new Date(T0 + 20 * 60_000).toISOString()
    })]
    const managed = account({ id: 'agy-managed', provider: 'antigravity', current: false, windows: agyWindows })
    const codex = account({
      id: 'codex-1', provider: 'codex', displayName: 'codex@example.com', windows: codexWindows
    })
    const harness = await setup({ refresh: async () => report([managed, codex]) })
    harness.service.observe(report([managed, codex]))
    await harness.service.idle()
    expect(harness.refresh).not.toHaveBeenCalled()

    await harness.clock.advance(10 * 60_000 + 15_000)
    await harness.service.idle()

    expect(harness.refresh).toHaveBeenCalledTimes(1)
    // Only the earliest due batch fires: codex-1 is due 20 minutes later and keeps its own timer.
    expect(harness.refresh.mock.calls[0][0]).toEqual(['agy-managed'])

    await harness.clock.advance(10 * 60_000 + 15_000)
    await harness.service.idle()
    expect(harness.refresh.mock.calls[1]?.[0]).toEqual(['codex-1'])
  })

  it('respects disabled providers and excluded accounts', async () => {
    const harness = await setup({
      settings: settings({
        resetWakeup: { providers: { antigravity: false, codex: false }, excludedAccountIds: [] }
      })
    })
    const consumed = report([account({ windows: [window({ usedPercent: 60 })] })])
    harness.service.observe(consumed)
    await harness.service.idle()
    const reset = report([account({ windows: [window({ usedPercent: 0 })] }, T0 + 60_000)])
    harness.clock.setNow(T0 + 60_000)
    harness.setLatest(reset)
    harness.service.observe(reset)
    await harness.service.idle()
    expect(harness.wakeup).not.toHaveBeenCalled()

    harness.setSettings(settings())
    await harness.service.settingsChanged()
    const again = report([account({ windows: [window({ usedPercent: 60 })] }, T0 + 120_000)])
    harness.clock.setNow(T0 + 120_000)
    harness.setLatest(again)
    harness.service.observe(again)
    await harness.service.idle()
    const excluded = report([account({ windows: [window({ usedPercent: 0 })] }, T0 + 180_000)])
    harness.clock.setNow(T0 + 180_000)
    harness.setLatest(excluded)
    harness.setSettings(settings({
      resetWakeup: { providers: { antigravity: true, codex: true }, excludedAccountIds: ['account-1'] }
    }))
    await harness.service.settingsChanged()
    harness.service.observe(excluded)
    await harness.service.idle()
    expect(harness.wakeup).not.toHaveBeenCalled()
  })

  it('honours the persisted 4-hour cooldown across a restart', async () => {
    const dir = await stateDir()
    const stateFile = join(dir, 'automation-state.json')
    const wakeup1 = vi.fn(async () => undefined)
    const firstHarness = await setup({ stateFile, wakeup: wakeup1 })
    const consumed = report([account({ windows: [window({ usedPercent: 50 })] })])
    firstHarness.service.observe(consumed)
    await firstHarness.service.idle()
    const reset = report([account({ windows: [window({ usedPercent: 0 })] }, T0 + 60_000)])
    firstHarness.clock.setNow(T0 + 60_000)
    firstHarness.setLatest(reset)
    firstHarness.service.observe(reset)
    await firstHarness.service.idle()
    expect(wakeup1).toHaveBeenCalledTimes(1)
    await firstHarness.service.stop()

    const wakeup2 = vi.fn(async () => undefined)
    const secondHarness = await setup({ stateFile, wakeup: wakeup2 })
    secondHarness.clock.setNow(T0 + 3_600_000)
    const laterConsumed = report([account({ windows: [window({ usedPercent: 50 })] }, T0 + 3_600_000)])
    const laterReset = report([account({ windows: [window({ usedPercent: 0 })] }, T0 + 3_660_000)])
    secondHarness.setLatest(laterConsumed)
    secondHarness.service.observe(laterConsumed)
    await secondHarness.service.idle()
    secondHarness.clock.setNow(T0 + 3_660_000)
    secondHarness.setLatest(laterReset)
    secondHarness.service.observe(laterReset)
    await secondHarness.service.idle()
    expect(wakeup2).not.toHaveBeenCalled()

    secondHarness.clock.setNow(T0 + 4 * 3_600_000 + 60_000)
    const nextConsumed = report([account({ windows: [window({ usedPercent: 50 })] }, T0 + 4 * 3_600_000 + 60_000)])
    const nextReset = report([account({ windows: [window({ usedPercent: 0 })] }, T0 + 4 * 3_600_000 + 120_000)])
    secondHarness.setLatest(nextConsumed)
    secondHarness.service.observe(nextConsumed)
    await secondHarness.service.idle()
    secondHarness.clock.setNow(T0 + 4 * 3_600_000 + 120_000)
    secondHarness.setLatest(nextReset)
    secondHarness.service.observe(nextReset)
    await secondHarness.service.idle()
    expect(wakeup2).toHaveBeenCalledTimes(1)
  })

  it('retries once after five minutes, then folds the second failure into a four-hour cooldown', async () => {
    const dir = await stateDir()
    const stateFile = join(dir, 'automation-state.json')
    const wakeup = vi.fn(async () => { throw new Error('fixture failure user@example.com sk-secretvalue123456') })
    const harness = await setup({ stateFile, wakeup })
    const consumed = report([account({ windows: [window({ usedPercent: 50 })] })])
    harness.service.observe(consumed)
    await harness.service.idle()
    const reset = report([account({ windows: [window({ usedPercent: 0 })] }, T0 + 60_000)])
    harness.clock.setNow(T0 + 60_000)
    harness.setLatest(reset)
    harness.service.observe(reset)
    await harness.service.idle()
    expect(wakeup).toHaveBeenCalledTimes(1)

    const stateAfterFirst = JSON.parse(await readFile(stateFile, 'utf8')) as {
      wakeupCooldowns: Record<string, { consecutiveFailures: number; nextAllowedAt: number }>
    }
    const cooldownKey = Object.keys(stateAfterFirst.wakeupCooldowns)[0]
    expect(stateAfterFirst.wakeupCooldowns[cooldownKey].consecutiveFailures).toBe(1)
    expect(stateAfterFirst.wakeupCooldowns[cooldownKey].nextAllowedAt).toBe(T0 + 60_000 + 5 * 60_000)

    await harness.clock.advance(5 * 60_000)
    await harness.service.idle()
    expect(wakeup).toHaveBeenCalledTimes(2)
    // The retry decision re-probes the exact account instead of trusting the stale report.
    expect(harness.refresh).toHaveBeenCalledWith(['account-1'])

    const stateAfterSecond = JSON.parse(await readFile(stateFile, 'utf8')) as {
      wakeupCooldowns: Record<string, { consecutiveFailures: number; nextAllowedAt: number }>
      history: { outcome: string; detail?: string }[]
    }
    expect(stateAfterSecond.wakeupCooldowns[cooldownKey].consecutiveFailures).toBe(2)
    expect(stateAfterSecond.wakeupCooldowns[cooldownKey].nextAllowedAt).toBe(T0 + 60_000 + 5 * 60_000 + 4 * 3_600_000)
    expect(stateAfterSecond.history[0]).toMatchObject({ outcome: 'failed' })
    expect(stateAfterSecond.history[0].detail).not.toContain('user@example.com')
    expect(stateAfterSecond.history[0].detail).not.toContain('sk-secretvalue')

    await harness.clock.advance(15 * 60_000)
    await harness.service.idle()
    expect(wakeup).toHaveBeenCalledTimes(2)
  })

  describe('wakeup failure summaries', () => {
    const cases: { name: string; error: unknown; summary: string }[] = [
      { name: 'an unsupported auth method', error: new Error('unsupported_auth_method'), summary: '账号登录方式暂不支持' },
      { name: 'a timeout', error: new Error('timeout'), summary: '执行超时' },
      { name: 'an expired login', error: new Error('expired'), summary: '登录已过期' },
      { name: 'a raw executor message', error: new Error('fixture failure user@example.com'), summary: '自动发消息失败' },
      // A thrown `undefined` must never look like a delivered message.
      { name: 'a rejection with undefined', error: undefined, summary: '自动发消息失败' }
    ]

    it.each(cases)('stores only the whitelisted summary for $name', async ({ error, summary }) => {
      const wakeup = vi.fn(async () => { throw error })
      const harness = await setup({ wakeup })
      harness.service.observe(report([account({ windows: [window({ usedPercent: 50 })] })]))
      await harness.service.idle()

      const reset = report([account({ windows: [window({ usedPercent: 0 })] }, T0 + 60_000)], {
        checkedAt: new Date(T0 + 60_000).toISOString()
      })
      harness.clock.setNow(T0 + 60_000)
      harness.setLatest(reset)
      harness.service.observe(reset)
      await harness.service.idle()

      expect(wakeup).toHaveBeenCalledTimes(1)
      expect(harness.service.getSnapshot().history[0]).toMatchObject({
        kind: 'wakeup', outcome: 'failed', detail: summary
      })
      expect(harness.notify).toHaveBeenCalledWith({
        title: '自动发消息失败',
        body: `u***@example.com · ${summary}`,
        tone: 'failure'
      })
    })
  })

  it('folds a dropped five-minute retry and the next transition failure into four hours', async () => {
    const dir = await stateDir()
    const stateFile = join(dir, 'automation-state.json')
    const wakeup = vi.fn(async () => { throw new Error('failed') })
    const harness = await setup({ stateFile, wakeup })
    harness.service.observe(report([account({ windows: [window({ usedPercent: 50 })] })]))
    await harness.service.idle()

    const firstReset = report([account({ windows: [window({ usedPercent: 0 })] }, T0 + 60_000)], {
      checkedAt: new Date(T0 + 60_000).toISOString()
    })
    harness.clock.setNow(T0 + 60_000)
    harness.setLatest(firstReset)
    harness.service.observe(firstReset)
    await harness.service.idle()
    expect(wakeup).toHaveBeenCalledTimes(1)

    // The five-minute retry re-probes the account, finds the window consumed again and is dropped
    // without a second attempt, so only the failure record remains.
    const reconsumed = report([account({ windows: [window({ usedPercent: 50 })] }, T0 + 6 * 60_000)], {
      checkedAt: new Date(T0 + 6 * 60_000).toISOString()
    })
    harness.setLatest(reconsumed)
    await harness.clock.advance(5 * 60_000)
    await harness.service.idle()
    expect(wakeup).toHaveBeenCalledTimes(1)

    const secondReset = report([account({ windows: [window({ usedPercent: 0 })] }, T0 + 7 * 60_000)], {
      checkedAt: new Date(T0 + 7 * 60_000).toISOString()
    })
    harness.clock.setNow(T0 + 7 * 60_000)
    harness.setLatest(secondReset)
    harness.service.observe(secondReset)
    await harness.service.idle()
    // The second transition closes the same cycle instead of restarting the two-attempt budget.
    expect(wakeup).toHaveBeenCalledTimes(2)

    const stateAfterSecond = JSON.parse(await readFile(stateFile, 'utf8')) as {
      wakeupCooldowns: Record<string, { consecutiveFailures: number; nextAllowedAt: number }>
    }
    const cooldownKey = Object.keys(stateAfterSecond.wakeupCooldowns)[0]
    expect(stateAfterSecond.wakeupCooldowns[cooldownKey].consecutiveFailures).toBe(2)
    expect(stateAfterSecond.wakeupCooldowns[cooldownKey].nextAllowedAt).toBe(T0 + 7 * 60_000 + 4 * 3_600_000)

    await harness.clock.advance(15 * 60_000)
    await harness.service.idle()
    expect(wakeup).toHaveBeenCalledTimes(2)
  })

  it('starts a new two-attempt cycle only after a full four hours since the last failure', async () => {
    const dir = await stateDir()
    const stateFile = join(dir, 'automation-state.json')
    const wakeup = vi.fn(async () => { throw new Error('failed') })
    const harness = await setup({ stateFile, wakeup })
    harness.service.observe(report([account({ windows: [window({ usedPercent: 50 })] })]))
    await harness.service.idle()

    const firstReset = report([account({ windows: [window({ usedPercent: 0 })] }, T0 + 60_000)], {
      checkedAt: new Date(T0 + 60_000).toISOString()
    })
    harness.clock.setNow(T0 + 60_000)
    harness.setLatest(firstReset)
    harness.service.observe(firstReset)
    await harness.service.idle()
    expect(wakeup).toHaveBeenCalledTimes(1)

    // The scheduled retry fails too, so the cycle ends at a four-hour cooldown.
    await harness.clock.advance(5 * 60_000)
    await harness.service.idle()
    expect(wakeup).toHaveBeenCalledTimes(2)
    const lockEnd = T0 + 60_000 + 5 * 60_000 + 4 * 3_600_000
    const stateAfterCycle = JSON.parse(await readFile(stateFile, 'utf8')) as {
      wakeupCooldowns: Record<string, { consecutiveFailures: number; nextAllowedAt: number }>
    }
    const cooldownKey = Object.keys(stateAfterCycle.wakeupCooldowns)[0]
    expect(stateAfterCycle.wakeupCooldowns[cooldownKey].consecutiveFailures).toBe(2)
    expect(stateAfterCycle.wakeupCooldowns[cooldownKey].nextAllowedAt).toBe(lockEnd)

    const reconsumedAt = lockEnd + 60_000
    const reconsumed = report([account({ windows: [window({ usedPercent: 50 })] }, reconsumedAt)], {
      checkedAt: new Date(reconsumedAt).toISOString()
    })
    harness.clock.setNow(reconsumedAt)
    harness.setLatest(reconsumed)
    harness.service.observe(reconsumed)
    await harness.service.idle()

    const resetAt = lockEnd + 120_000
    const nextReset = report([account({ windows: [window({ usedPercent: 0 })] }, resetAt)], {
      checkedAt: new Date(resetAt).toISOString()
    })
    harness.clock.setNow(resetAt)
    harness.setLatest(nextReset)
    harness.service.observe(nextReset)
    await harness.service.idle()
    // The cooldown has fully elapsed: the transition gets a fresh budget and only fails once.
    expect(wakeup).toHaveBeenCalledTimes(3)
    const stateAfterNewCycle = JSON.parse(await readFile(stateFile, 'utf8')) as {
      wakeupCooldowns: Record<string, { consecutiveFailures: number; nextAllowedAt: number }>
    }
    expect(stateAfterNewCycle.wakeupCooldowns[cooldownKey].consecutiveFailures).toBe(1)
    expect(stateAfterNewCycle.wakeupCooldowns[cooldownKey].nextAllowedAt).toBe(resetAt + 5 * 60_000)
  })

  it('arms a one-shot refresh at resetsAt + 15 seconds while usage remains', async () => {
    let refreshes = 0
    const harness = await setup({
      account: account({ windows: [window({ usedPercent: 30, resetsAt: new Date(T0 + 10 * 60_000).toISOString() })] }),
      refresh: async () => {
        refreshes += 1
        return harness.getLatest()
      }
    })
    harness.service.observe(report([account({ windows: [window({ usedPercent: 30, resetsAt: new Date(T0 + 10 * 60_000).toISOString() })] })]))
    await harness.service.idle()
    expect(refreshes).toBe(0)

    await harness.clock.advance(10 * 60_000 + 14_000)
    await harness.service.idle()
    expect(refreshes).toBe(0)

    await harness.clock.advance(1_000)
    await harness.service.idle()
    expect(refreshes).toBe(1)
  })

  it('keeps the supplemental refresh when a periodic report lands inside the grace window', async () => {
    let refreshes = 0
    const resetsAt = new Date(T0 + 10 * 60_000).toISOString()
    const current = account({ windows: [window({ usedPercent: 30, resetsAt })] })
    const harness = await setup({
      account: current,
      refresh: async () => {
        refreshes += 1
        return harness.getLatest()
      }
    })
    harness.service.observe(report([current]))
    await harness.service.idle()

    await harness.clock.advance(10 * 60_000 + 5_000)
    await harness.service.idle()
    expect(refreshes).toBe(0)

    const periodic = report([account({ windows: [window({ usedPercent: 30, resetsAt })] }, harness.clock.now())], { checkedAt: new Date(harness.clock.now()).toISOString() })
    harness.setLatest(periodic)
    harness.service.observe(periodic)
    await harness.service.idle()
    expect(refreshes).toBe(0)

    await harness.clock.advance(10_000)
    await harness.service.idle()
    expect(refreshes).toBe(1)
  })

  it('never revives a persisted retry after reboot and keeps the failure budget across a transition', async () => {
    const dir = await stateDir()
    const stateFile = join(dir, 'automation-state.json')
    const firstWakeup = vi.fn(async () => { throw new Error('failed') })
    const first = await setup({ stateFile, wakeup: firstWakeup })
    first.service.observe(report([account({ windows: [window({ usedPercent: 50 })] })]))
    await first.service.idle()
    const firstReset = report([account({ windows: [window({ usedPercent: 0 })] }, T0 + 60_000)], { checkedAt: new Date(T0 + 60_000).toISOString() })
    first.clock.setNow(T0 + 60_000)
    first.setLatest(firstReset)
    first.service.observe(firstReset)
    await first.service.idle()
    expect(firstWakeup).toHaveBeenCalledTimes(1)
    await first.service.stop()

    const secondWakeup = vi.fn(async () => { throw new Error('failed') })
    const second = await setup({ stateFile, wakeup: secondWakeup })
    await second.clock.advance(10 * 60_000)
    await second.service.idle()
    expect(secondWakeup).not.toHaveBeenCalled()

    const consumed = report([account({ windows: [window({ usedPercent: 50 })] }, T0 + 11 * 60_000)], { checkedAt: new Date(T0 + 11 * 60_000).toISOString() })
    second.clock.setNow(T0 + 11 * 60_000)
    second.setLatest(consumed)
    second.service.observe(consumed)
    await second.service.idle()
    const reset = report([account({ windows: [window({ usedPercent: 0 })] }, T0 + 12 * 60_000)], { checkedAt: new Date(T0 + 12 * 60_000).toISOString() })
    second.clock.setNow(T0 + 12 * 60_000)
    second.setLatest(reset)
    second.service.observe(reset)
    await second.service.idle()
    expect(secondWakeup).toHaveBeenCalledTimes(1)

    // Eleven minutes after the failure is still the same cycle: the transition failure is the
    // second one, so no five-minute retry is armed and the cooldown runs a full four hours.
    await second.clock.advance(5 * 60_000)
    await second.service.idle()
    expect(secondWakeup).toHaveBeenCalledTimes(1)
    const state = JSON.parse(await readFile(stateFile, 'utf8')) as {
      wakeupCooldowns: Record<string, { consecutiveFailures: number; nextAllowedAt: number }>
    }
    const cooldownKey = Object.keys(state.wakeupCooldowns)[0]
    expect(state.wakeupCooldowns[cooldownKey].consecutiveFailures).toBe(2)
    expect(state.wakeupCooldowns[cooldownKey].nextAllowedAt).toBe(T0 + 12 * 60_000 + 4 * 3_600_000)

    await second.clock.advance(15 * 60_000)
    await second.service.idle()
    expect(secondWakeup).toHaveBeenCalledTimes(1)
  })
})
