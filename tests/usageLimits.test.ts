import { describe, expect, it } from 'vitest'
import type { LimitAccountReading } from '../src/shared/limitsTypes'
import { poolUsageLimits } from '../src/shared/usageLimits'

const now = '2026-11-24T12:00:00.000Z'
const nowMs = Date.parse(now)
const firstReset = '2026-11-24T13:00:00.000Z'
const lastReset = '2026-11-24T13:01:00.000Z'

function account(id: string, usedPercent: number, resetsAt?: string): LimitAccountReading {
  return {
    id, provider: 'antigravity', displayName: id, origin: 'native',
    checkedAt: now, stale: false,
    windows: [{ id: 'gemini-5h', kind: 'session', label: 'Gemini', usedPercent, resetsAt }]
  }
}

describe('poolUsageLimits', () => {
  it('includes a week-blocked Antigravity session in the three-account pool without a 5h cadence', () => {
    const accounts = ['a', 'b', 'c'].map(id => account(id, 0))
    for (const reading of accounts) {
      reading.windows.push({ id: '3p-5h', label: '5-hour', kind: 'session', usedPercent: 0, windowDurationMins: 300 })
    }
    accounts[0].windows.push({ id: '3p-weekly', label: 'Weekly', kind: 'weekly', usedPercent: 100, resetsAt: lastReset })
    const pools = poolUsageLimits(accounts, nowMs)
    const pool = pools.find(item => item.windowId === '3p-5h')!
    expect(pool.accounts[0]).toMatchObject({ remainingPercent: 0, resetsAt: lastReset, windowDurationMins: undefined })
    expect(pool.accounts[0].recoveryPercent).toBeCloseTo(100 / 3)
    expect(pool.meanRemainingPercent).toBeCloseTo(200 / 3)
    expect(pool.nextReset?.at).toBe(lastReset)
    expect(pool.nextReset?.shares.map(share => share.accountId)).toEqual(['a'])
    expect(pool.nextReset?.shares[0].recoveryPercent).toBeCloseTo(100 / 3)
    expect(pool.nextReset?.recoveryPercent).toBeCloseTo(100 / 3)
    expect(pool.trend).toBeUndefined()
    expect(pools.find(item => item.windowId === 'gemini-5h')?.accounts[0].remainingPercent).toBe(100)
  })

  it.each([
    [firstReset, lastReset, 40, lastReset, 100],
    [lastReset, firstReset, 40, firstReset, 60],
    [lastReset, firstReset, 100, lastReset, 100],
    [undefined, firstReset, 100, undefined, undefined],
  ] as const)('uses the correct recovery for Antigravity session %s before/after week %s (%i%% used)',
    (sessionReset, weeklyReset, usedPercent, resetsAt, recoveryPercent) => {
      const reading = account('a', 0)
      reading.windows = [
        { id: '3p-5h', label: '5-hour', kind: 'session', usedPercent, resetsAt: sessionReset },
        { id: '3p-weekly', label: 'Weekly', kind: 'weekly', usedPercent: 100, resetsAt: weeklyReset },
      ]
      expect(poolUsageLimits([reading], nowMs)[0].accounts[0]).toMatchObject({
        remainingPercent: 0, resetsAt, recoveryPercent, windowDurationMins: undefined,
      })
    })

  it.each([
    {
      ids: ['gemini-5h', '3p-5h', 'gemini-weekly', '3p-weekly'],
      expected: ['gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly']
    },
    {
      ids: ['3p-weekly', 'gemini-carbon-weekly', 'gemini-argon-5h', '3p-5h', 'gemini-argon-weekly', 'gemini-carbon-5h'],
      expected: ['gemini-argon-5h', 'gemini-argon-weekly', 'gemini-carbon-5h', 'gemini-carbon-weekly', '3p-5h', '3p-weekly']
    }
  ])('groups Antigravity windows by family for $ids', ({ ids, expected }) => {
    const reading = account('a', 0)
    reading.windows = ids.map(id => ({
      id, label: id, kind: id.endsWith('-5h') ? 'session' : 'weekly', usedPercent: 0
    }))
    expect(poolUsageLimits([reading], nowMs).map(pool => pool.windowId)).toEqual(expected)
  })

  it('keeps Antigravity families together without reordering other providers', () => {
    const antigravity = account('a', 0)
    antigravity.windows.push({ id: 'gemini-weekly', kind: 'weekly', label: 'Weekly', usedPercent: 0 })
    const claude = { ...account('b', 0), provider: 'claude' as const }
    claude.windows[0].id = 'claude-session'
    const opencode = { ...account('c', 0), provider: 'opencode' as const }
    opencode.windows[0] = { id: 'opencode-weekly', kind: 'weekly', label: 'Weekly', usedPercent: 0 }
    expect(poolUsageLimits([opencode, antigravity, claude], nowMs).map(pool => pool.windowId)).toEqual([
      'gemini-5h', 'gemini-weekly', 'claude-session', 'opencode-weekly'
    ])
  })

  it('coalesces the next reset shares across three accounts without including later resets', () => {
    const [pool] = poolUsageLimits([
      account('c', 15, lastReset),
      account('b', 60, '2026-11-24T13:00:45.000Z'),
      account('a', 90, firstReset)
    ], nowMs)
    expect(pool.meanRemainingPercent).toBeCloseTo(45)
    expect(pool.nextReset).toEqual({
      at: firstReset,
      recoveryPercent: 50,
      shares: [
        { accountId: 'a', recoveryPercent: 30 },
        { accountId: 'b', recoveryPercent: 20 }
      ]
    })
    expect(pool.accounts.map((member) => member.id)).toEqual(['a', 'b', 'c'])
    expect(pool.accounts.find((member) => member.id === 'c')).toMatchObject({ remainingPercent: 85, recoveryPercent: 5 })
  })

  it('puts the current account first and passes its switch metadata through', () => {
    const current = { ...account('z', 40, firstReset), current: true, canSwitch: false }
    const switchable = { ...account('a', 20, firstReset), canSwitch: true }
    const [pool] = poolUsageLimits([switchable, current], nowMs)
    expect(pool.accounts.map((member) => member.id)).toEqual(['z', 'a'])
    expect(pool.accounts[0]).toMatchObject({ current: true, canSwitch: false })
    expect(pool.accounts[1]).toMatchObject({ current: undefined, canSwitch: true })
  })

  it.each([
    [undefined, 'unknown'],
    ['invalid', 'unknown'],
    ['2026-11-24T11:59:00.000Z', 'passed'],
    [now, 'passed']
  ] as const)('keeps reported quota without predicting a refill when reset is %s', (at, status) => {
    const reading = account('a', 100, at)
    reading.stale = true
    reading.windows[0].windowDurationMins = 300
    const [pool] = poolUsageLimits([reading], nowMs)
    expect(pool.meanRemainingPercent).toBe(0)
    expect(pool.nextReset).toBeUndefined()
    expect(pool.trend).toBeUndefined()
    expect(pool.accounts[0]).toMatchObject({ stale: true, remainingPercent: 0, resetStatus: status })
    expect(pool.accounts[0].recoveryPercent).toBeUndefined()
  })

  it('keeps providers distinct and computes full-pool pace with idle accounts at 100% expected remaining', () => {
    const timed = account('a', 80, firstReset)
    timed.windows[0].windowDurationMins = 120
    const other = { ...account('c', 0), provider: 'opencode' as const }
    const [pool, otherPool] = poolUsageLimits([timed, account('b', 0), other], nowMs)
    expect(pool.meanRemainingPercent).toBe(60)
    expect(pool.trend).toEqual({ pace: 'ahead', expectedRemainingPercent: 75 })
    expect(otherPool).toMatchObject({ provider: 'opencode', meanRemainingPercent: 100 })
  })

  it('keeps multi-account pace consistent with full-pool remaining and omits trend on untimed usage', () => {
    const timed = account('a', 44, '2026-11-29T12:00:00.000Z')
    timed.windows[0].windowDurationMins = 7 * 24 * 60
    const [pool] = poolUsageLimits([timed, account('b', 0), account('c', 0)], nowMs)
    expect(pool.meanRemainingPercent).toBeCloseTo((56 + 100 + 100) / 3)
    expect(pool.trend?.pace).toBe('ahead')
    expect(pool.trend?.expectedRemainingPercent).toBeCloseTo(((5 / 7) * 100 + 100 + 100) / 3)

    const [untimedUsedPool] = poolUsageLimits([timed, account('b', 30)], nowMs)
    expect(untimedUsedPool.trend).toBeUndefined()
  })

  it('pools Codex slots by kind and counts mixed plans equally', () => {
    const plus = { ...account('plus', 60, firstReset), provider: 'codex' as const, plan: 'ChatGPT Plus Subscription' }
    const pro = { ...account('pro', 0), provider: 'codex' as const, plan: 'ChatGPT Pro 100 Subscription' }
    plus.windows[0].id = 'primary'
    pro.windows[0].id = 'secondary'
    const [pool] = poolUsageLimits([plus, pro], nowMs)
    expect(pool.windowId).toBe('session')
    expect(pool.meanRemainingPercent).toBeCloseTo(70)
    expect(pool.nextReset?.recoveryPercent).toBeCloseTo(30)
    expect(pool.accounts.map((member) => member.capacitySharePercent)).toEqual([50, 50])
  })

  it('shows a weekly-blocked Claude session as empty and recovers at the weekly reset', () => {
    const blocked = { ...account('a', 25, lastReset), provider: 'claude' as const }
    blocked.windows.push({ id: 'seven_day', kind: 'weekly', label: 'Weekly', usedPercent: 100, resetsAt: firstReset })
    const [session] = poolUsageLimits([blocked], nowMs)
    expect(session.meanRemainingPercent).toBe(0)
    expect(session.nextReset).toMatchObject({ at: firstReset, recoveryPercent: 75 })
    expect(session.trend).toBeUndefined()
  })
})
