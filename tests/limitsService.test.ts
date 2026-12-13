import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { createLimitsService, createProbeLimiter } from '../src/main/limits/service'
import type { LimitsProbeContext, LimitsProbeResult, LimitsReport } from '../src/shared/limitsTypes'
import type { DiscoveredAccount } from '../src/shared/types'

/**
 * SPEC 023 §2.2 makes inactive Antigravity probes serialized with a real 3–6 s stagger and a
 * 10-minute cooldown. The suite opts out of both by default so unrelated tests stay fast; the
 * dedicated tests below pass the real seams explicitly.
 */
type LimitsServiceOptions = Parameters<typeof createLimitsService>[0]
function createFastLimitsService(options: LimitsServiceOptions) {
  return createLimitsService({
    inactiveAntigravityCooldownMs: 0,
    antigravityInactiveDelayMs: () => 0,
    delay: async () => undefined,
    ...options
  })
}

test('deduplicates identities, keeps last-good on failure and removes disabled accounts immediately', async () => {
  const native: DiscoveredAccount = { id: 'native', provider: 'antigravity', displayName: 'Native', enabled: true, origin: 'native' }
  const legacy: DiscoveredAccount = { ...native, id: 'legacy', origin: 'manual', displayName: 'Legacy' }
  const codex: DiscoveredAccount = { ...native, id: 'codex', provider: 'codex', displayName: 'Codex' }
  let discovered = [native, legacy, codex]
  let now = Date.parse('2026-11-24T02:00:00Z')
  let offline = false
  let nativeExpired = false
  const ok: LimitsProbeResult = {
    kind: 'ok', fingerprint: 'same-sha256', windows: [{ id: 'weekly', kind: 'weekly', label: 'Weekly', usedPercent: 42 }]
  }
  const probe = async (account: DiscoveredAccount): Promise<LimitsProbeResult> =>
    nativeExpired && account.id === 'native' ? { kind: 'failed', reason: 'expired' } : offline ? { kind: 'failed' } : ok
  const updates: LimitsReport[] = []
  const service = createFastLimitsService({
    discover: async () => discovered,
    probes: { antigravity: probe, codex: probe, claude: probe, opencode: probe },
    readCredential: async () => undefined, getManualApiKey: async () => undefined,
    onUpdate: data => updates.push(data), now: () => now
  })
  const first = await service.refresh({ includeInactiveAntigravity: true })
  expect(first.accounts.map(a => a.id)).toEqual(['legacy', 'codex'])
  expect(updates[0].refreshing).toBe(true)
  nativeExpired = true
  expect((await service.refresh({ includeInactiveAntigravity: true })).issues).toBeUndefined()
  offline = true
  now += 10_000
  const recovered = await service.refresh({ includeInactiveAntigravity: true })
  expect(recovered.accounts).toMatchObject(first.accounts.map(item => ({ id: item.id, stale: true })))
  expect(recovered.checkedAt).not.toEqual(first.checkedAt)
  expect(recovered.issues).toEqual([
    { id: 'native', displayName: 'Native', provider: 'antigravity', origin: 'native', cached: true, reason: 'expired' },
    { id: 'legacy', displayName: 'Legacy', provider: 'antigravity', origin: 'manual', cached: true, reason: 'failed' },
    { id: 'codex', displayName: 'Codex', provider: 'codex', origin: 'native', cached: true, reason: 'failed' }
  ])
  discovered = [native]
  service.accountsChanged([{ ...native, hasCredential: true }])
  expect(service.get().accounts.map(a => a.id)).toEqual(['native'])
  expect(service.get().issues?.map(issue => issue.id)).toEqual(['native'])
  await service.refresh()
  service.stop()
})

const native: DiscoveredAccount = { id: 'native', provider: 'antigravity', displayName: 'Google', origin: 'native', enabled: true }
const legacy: DiscoveredAccount = { ...native, id: 'legacy', origin: 'manual', displayName: 'Legacy' }
const ok: LimitsProbeResult = {
  kind: 'ok', fingerprint: 'same-account', resetCredits: 1,
  windows: [{ id: 'weekly', kind: 'weekly', label: 'Weekly', usedPercent: 42 }]
}
const unsupported = async () => ({ kind: 'unsupported' } as const)

test('switch drains a running probe, blocks new quota work, and refreshes after release', async () => {
  const source: DiscoveredAccount = { ...native, provider: 'codex', current: true }
  const representative: DiscoveredAccount = { ...source, id: 'manual', origin: 'manual', credentialSource: source }
  let entered!: () => void
  let release!: () => void
  const probing = new Promise<void>(resolve => { entered = resolve })
  const pending = new Promise<void>(resolve => { release = resolve })
  const probe = vi.fn(async (_account: DiscoveredAccount) => {
    entered()
    await pending
    return ok
  })
  const redeem = vi.fn(async () => 'reset' as const)
  const service = createFastLimitsService({
    discover: async () => [representative], probes: { codex: probe, antigravity: unsupported, claude: unsupported, opencode: unsupported },
    getManualApiKey: async () => undefined, readCredential: async () => undefined,
    consumeCodexCredit: redeem, onUpdate: () => undefined
  })
  const refresh = service.refresh()
  await probing
  const switchOperation = vi.fn(async () => {
    expect(probe).toHaveBeenCalledTimes(1)
    await service.refresh()
    await expect(service.consumeResetCredit('manual')).rejects.toThrow()
  })
  const switching = service.exclusiveSwitch(switchOperation)
  await expect(service.exclusiveSwitch(async () => undefined)).rejects.toThrow()
  expect(switchOperation).not.toHaveBeenCalled()
  release()
  expect((await refresh).accounts).toMatchObject([{ id: 'manual', current: true }])
  expect(probe.mock.calls[0][0]).toBe(source)
  await switching
  await service.refresh()
  expect(probe).toHaveBeenCalledTimes(2)
  expect(redeem).not.toHaveBeenCalled()
  service.stop()
})

test('reset credit pins a discovered account and waits for confirmed quota and credit changes', async () => {
  const codex: DiscoveredAccount = { ...native, id: 'codex', provider: 'codex' }
  let checks = 0
  const consumeCodexCredit = vi.fn(async () => 'reset' as const)
  const probe = async (): Promise<LimitsProbeResult> => {
    const updated = ++checks >= 3
    return {
      kind: 'ok', resetCredits: updated ? 1 : 2, nextResetCreditId: updated ? 'next-credit' : 'first-credit',
      resetCreditsExpiresAt: '2030-01-01T00:00:00.000Z',
      windows: [{ id: 'primary', kind: 'session', label: '5h', usedPercent: updated ? 0 : 35 }]
    }
  }
  let clock = Date.parse('2026-11-24T02:00:00Z')
  const service = createFastLimitsService({
    discover: async () => [codex, native], consumeCodexCredit, resetRecheckDelaysMs: [0, 0, 0],
    now: () => ++clock, readCredential: async () => undefined, getManualApiKey: async () => undefined,
    onUpdate: () => undefined, probes: { codex: probe, antigravity: unsupported, opencode: unsupported, claude: unsupported }
  })
  await service.refresh()
  await expect(service.consumeResetCredit(native.id)).rejects.toThrow('不可用')
  expect(consumeCodexCredit).not.toHaveBeenCalled()
  const result = await service.consumeResetCredit(codex.id)
  expect(consumeCodexCredit).toHaveBeenCalledOnce()
  expect(consumeCodexCredit).toHaveBeenCalledWith(codex, expect.objectContaining({ signal: expect.any(AbortSignal) }), 'first-credit')
  expect(checks).toBe(3)
  expect(result).toMatchObject({ outcome: 'reset', report: { accounts: [{
    id: codex.id, resetCredits: 1, nextResetCreditId: 'next-credit', resetCreditsExpiresAt: '2030-01-01T00:00:00.000Z',
    windows: [{ usedPercent: 0 }]
  }] } })
  expect(result.warning).toBeUndefined()
  service.stop()
})

test('automation waits for switch and manual redemption, then checks and pins the exact live credit', async () => {
  const codex: DiscoveredAccount = { ...native, id: 'codex', provider: 'codex' }
  const now = Date.parse('2030-01-01T00:00:00Z')
  let entered!: () => void
  let release!: () => void
  const enteredPromise = new Promise<void>(resolve => { entered = resolve })
  const releasePromise = new Promise<void>(resolve => { release = resolve })
  const consume = vi.fn()
    .mockImplementationOnce(async () => { entered(); await releasePromise; return 'noCredit' })
    .mockResolvedValue('noCredit')
  const probe = vi.fn(async (): Promise<LimitsProbeResult> => ({
    kind: 'ok', resetCredits: 1, nextResetCreditId: 'available-credit',
    resetCreditsExpiresAt: new Date(now + 300_000).toISOString(),
    windows: [{ id: 'session', kind: 'session', label: '5-Hour', usedPercent: 20 }]
  }))
  const service = createFastLimitsService({
    discover: async () => [codex], consumeCodexCredit: consume, now: () => now,
    readCredential: async () => undefined, getManualApiKey: async () => undefined, onUpdate: () => undefined,
    probes: { codex: probe, antigravity: unsupported, opencode: unsupported, claude: unsupported }
  })
  await service.refresh()
  const manual = service.consumeResetCredit(codex.id)
  await enteredPromise
  const operation = vi.fn(async () => {
    await expect(service.exclusiveSwitch(async () => undefined)).rejects.toThrow()
    await expect(service.consumeResetCredit(codex.id)).rejects.toThrow()
    const before = probe.mock.calls.length
    await service.refresh()
    expect(probe.mock.calls).toHaveLength(before)
    await service.refreshForAutomation()
    expect(probe.mock.calls.length).toBeGreaterThan(before)
    expect((await service.consumeResetCredit(codex.id, 'other-credit')).outcome).toBe('noCredit')
    expect(consume).toHaveBeenCalledTimes(1)
    await service.consumeResetCredit(codex.id, 'available-credit')
  })
  const automation = service.exclusiveAutomation(operation)
  await Promise.resolve()
  expect(operation).not.toHaveBeenCalled()
  release()
  await Promise.all([manual, automation])
  expect(consume).toHaveBeenLastCalledWith(codex, expect.objectContaining({ signal: expect.any(AbortSignal) }), 'available-credit', true)

  let finishSwitch!: () => void
  const switching = new Promise<void>(resolve => { finishSwitch = resolve })
  const shift = service.exclusiveSwitch(() => switching)
  const later = vi.fn(async () => undefined)
  const queued = service.exclusiveAutomation(later)
  await Promise.resolve()
  expect(later).not.toHaveBeenCalled()
  finishSwitch()
  await Promise.all([shift, queued])
  expect(later).toHaveBeenCalledOnce()
  service.stop()
})

test('an unconfirmed reset returns a warning without submitting another redemption', async () => {
  const codex: DiscoveredAccount = { ...native, id: 'codex', provider: 'codex' }
  const consumeCodexCredit = vi.fn(async () => 'reset' as const)
  const service = createFastLimitsService({
    discover: async () => [codex], consumeCodexCredit, resetRecheckDelaysMs: [0, 0, 0, 0],
    readCredential: async () => undefined, getManualApiKey: async () => undefined, onUpdate: () => undefined,
    probes: { codex: async () => ok, antigravity: unsupported, opencode: unsupported, claude: unsupported }
  })
  await service.refresh()
  expect((await service.consumeResetCredit(codex.id)).warning).toContain('暂时无法确认')
  expect(consumeCodexCredit).toHaveBeenCalledOnce()
  service.stop()
})

test('suppresses only issues with a healthy same-provider name or known identity', async () => {
  const sameName: DiscoveredAccount = { ...native, id: 'manual', origin: 'manual' }
  const otherProvider: DiscoveredAccount = { ...native, id: 'codex', provider: 'codex' }
  let fail = false
  let fallback: LimitsProbeResult = { kind: 'failed', reason: 'expired' }
  const service = createFastLimitsService({
    discover: async () => [native, legacy, sameName, otherProvider],
    readCredential: async () => undefined, getManualApiKey: async () => undefined, onUpdate: () => undefined,
    probes: {
      antigravity: async account => account.id === 'manual' ? fallback : account.id === 'legacy' && fail ? fallback : ok,
      codex: async () => ({ kind: 'failed', reason: 'cli_missing' }), claude: unsupported, opencode: unsupported
    }
  })
  expect((await service.refresh({ includeInactiveAntigravity: true })).issues?.map(issue => issue.id)).toEqual(['codex'])
  fail = true
  expect((await service.refresh({ includeInactiveAntigravity: true })).issues).toEqual([
    { id: 'codex', provider: 'codex', displayName: 'Google', origin: 'native', cached: false, reason: 'cli_missing' }
  ])
  fallback = { kind: 'unsupported' }
  const report = await service.refresh({ includeInactiveAntigravity: true })
  expect(report.issues?.map(issue => issue.id)).toEqual(['codex'])
  expect(report.accounts.map(account => account.id)).toEqual(['native'])
})

test('restores stale readings before probing and persists disabled or removed rows being pruned', async () => {
  const userData = await mkdtemp(join(tmpdir(), 'limits-service-'))
  try {
    const path = join(userData, 'limits-cache.json')
    let discovered = [native, legacy]
    let result: LimitsProbeResult = ok
    let now = Date.parse('2026-11-24T02:00:00Z')
    const options = {
      userData, discover: async () => discovered,
      readCredential: async () => undefined, getManualApiKey: async () => undefined,
      onUpdate: () => undefined, now: () => now,
      probes: { antigravity: async () => result, codex: unsupported, claude: unsupported, opencode: unsupported }
    }
    const original = createFastLimitsService(options)
    await original.refresh({ includeInactiveAntigravity: true })
    now += 10_000
    await original.refresh({ includeInactiveAntigravity: true })
    original.stop()
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual([
      expect.objectContaining({ id: 'native', identity: 'antigravity:fp:same-account' }),
      expect.objectContaining({ id: 'legacy', identity: 'antigravity:fp:same-account' })
    ])

    discovered = [native, { ...legacy, enabled: false }]
    result = { kind: 'failed', reason: 'expired' }
    const restored = createFastLimitsService(options)
    await restored.ready
    const account = expect.objectContaining({
      id: 'native', checkedAt: new Date(now).toISOString(), stale: true,
      resetCredits: 1, previous: { checkedAt: new Date(now - 10_000).toISOString(), windows: ok.windows }
    })
    expect(restored.get().accounts).toEqual([account])
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual([
      { id: 'native', identity: 'antigravity:fp:same-account', data: expect.not.objectContaining({ stale: expect.anything() }) }
    ])
    expect((await restored.refresh({ includeInactiveAntigravity: true })).issues).toEqual([
      { id: 'native', provider: 'antigravity', displayName: 'Google', origin: 'native', cached: true, reason: 'expired' }
    ])
    discovered = []
    restored.accountsChanged([])
    expect(restored.get().accounts).toEqual([])
    expect(restored.get().issues).toBeUndefined()
    await restored.refresh()
    restored.stop()
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual([])
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})

test('a hung probe times out without dropping the other provider', async () => {
  const service = createFastLimitsService({
    discover: async () => [
      { id: 'slow', displayName: 'Slow', provider: 'claude', enabled: true, origin: 'native' },
      { id: 'okay', displayName: 'Okay', provider: 'opencode', enabled: true, origin: 'native' }
    ],
    readCredential: async () => undefined, getManualApiKey: async () => undefined,
    onUpdate: () => undefined, timeoutMs: 25,
    probes: {
      claude: async () => new Promise(() => undefined),
      antigravity: async () => ({ kind: 'unsupported' }),
      codex: async () => ({ kind: 'unsupported' }),
      opencode: async () => ({ kind: 'ok', windows: [{ id: 'rolling', kind: 'session', label: '5h', usedPercent: 22 }] })
    }
  })
  const report = await service.refresh()
  expect(report.accounts.map(a => a.id)).toEqual(['okay'])
  expect(report.issues).toMatchObject([{ id: 'slow', reason: 'failed', cached: false }])
  service.stop()
})

test('restores stale display-only cache and persists removal across hydration and account changes', async () => {
  const userData = await mkdtemp(join(tmpdir(), 'limits-service-'))
  const path = join(userData, 'limits-cache.json')
  const native: DiscoveredAccount = { id: 'native', provider: 'antigravity', displayName: 'Native', enabled: true, origin: 'native' }
  const second: DiscoveredAccount = { ...native, id: 'second', displayName: 'Second' }
  let discovered = [native, second]
  const probe = async (): Promise<LimitsProbeResult> => ({
    kind: 'ok', windows: [{ id: 'weekly', kind: 'weekly', label: 'Weekly', usedPercent: 42 }]
  })
  const create = (onUpdate: (report: LimitsReport) => void = () => undefined) => createFastLimitsService({
    userData, onUpdate, discover: async () => discovered,
    probes: { antigravity: probe, claude: probe, codex: probe, opencode: probe },
    readCredential: async () => undefined, getManualApiKey: async () => undefined
  })
  try {
    const initial = create()
    await initial.refresh({ includeInactiveAntigravity: true })
    const persisted = JSON.parse(await readFile(path, 'utf8'))
    expect(persisted).toHaveLength(2)
    expect(persisted[0].data).not.toHaveProperty('stale')
    persisted[0].data.credentialPath = 'do-not-retain'
    await writeFile(path, JSON.stringify([...persisted, { id: 'invalid' }]))

    discovered = [{ ...native, displayName: 'Renamed' }, { ...second, enabled: false }]
    const updates: LimitsReport[] = []
    const restored = create(report => updates.push(report))
    await restored.ready
    expect(restored.get().accounts).toMatchObject([{ id: 'native', displayName: 'Renamed', stale: true }])
    expect(updates.flatMap(report => report.accounts.map(account => account.id))).toEqual(['native'])
    const pruned = JSON.parse(await readFile(path, 'utf8'))
    expect(pruned).toHaveLength(1)
    expect(pruned[0].data).not.toHaveProperty('credentialPath')

    discovered = []
    restored.accountsChanged([])
    expect(restored.get().accounts).toEqual([])
    await restored.refresh()
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual([])
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})

test('pushes a completed account progressively before slower probes finish', async () => {
  const slow: DiscoveredAccount = { id: 'slow', provider: 'claude', displayName: 'Slow', enabled: true, origin: 'native' }
  const fast: DiscoveredAccount = { id: 'fast', provider: 'opencode', displayName: 'Fast', enabled: true, origin: 'manual' }
  let releaseSlow!: () => void
  const slowGate = new Promise<void>(resolve => { releaseSlow = resolve })
  let pushProgress!: (report: LimitsReport) => void
  const progressed = new Promise<LimitsReport>(resolve => { pushProgress = resolve })
  const updates: LimitsReport[] = []
  const service = createFastLimitsService({
    discover: async () => [slow, fast],
    probes: {
      opencode: async () => ({
        kind: 'ok', fingerprint: 'fast-fp',
        windows: [{ id: 'rolling', kind: 'session', label: '5h', usedPercent: 12 }]
      }),
      claude: async () => {
        await slowGate
        return { kind: 'ok', fingerprint: 'slow-fp', windows: [{ id: 'seven_day', kind: 'weekly', label: 'Weekly', usedPercent: 30 }] }
      },
      antigravity: unsupported, codex: unsupported
    },
    readCredential: async () => undefined, getManualApiKey: async () => undefined,
    onUpdate: report => {
      updates.push(report)
      if (report.refreshing && report.accounts.some(account => account.id === 'fast')
        && !report.accounts.some(account => account.id === 'slow')) pushProgress(report)
    }
  })
  const refresh = service.refresh()
  const early = await progressed
  expect(early.accounts).toMatchObject([{ id: 'fast', stale: false }])
  expect(updates.at(-1)?.refreshing).toBe(true)
  releaseSlow()
  const final = await refresh
  expect(final.refreshing).toBe(false)
  // Final ordering stays discovery order (slow first), not probe completion order.
  expect(final.accounts.map(account => account.id)).toEqual(['slow', 'fast'])
  expect(updates.at(-1)).toBe(final)
  await new Promise(resolve => setTimeout(resolve, 200))
  expect(updates.at(-1)).toBe(final)
  service.stop()
})

test('progressive pushes keep the discovery-order dedupe winner for equal-rank duplicates', async () => {
  const first: DiscoveredAccount = { id: 'first', provider: 'opencode', displayName: 'First', enabled: true, origin: 'native' }
  const second: DiscoveredAccount = { ...first, id: 'second', displayName: 'Second' }
  let releaseFirst!: () => void
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
  let pushProgress!: (report: LimitsReport) => void
  const progressed = new Promise<LimitsReport>(resolve => { pushProgress = resolve })
  const service = createFastLimitsService({
    discover: async () => [first, second],
    probes: {
      opencode: async account => {
        if (account.id === 'first') {
          await firstGate
          return { kind: 'ok', fingerprint: 'shared', plan: 'first-plan', windows: [{ id: 'rolling', kind: 'session', label: '5h', usedPercent: 10 }] }
        }
        return { kind: 'ok', fingerprint: 'shared', plan: 'second-plan', windows: [{ id: 'rolling', kind: 'session', label: '5h', usedPercent: 20 }] }
      },
      antigravity: unsupported, claude: unsupported, codex: unsupported
    },
    readCredential: async () => undefined, getManualApiKey: async () => undefined,
    onUpdate: report => {
      if (report.refreshing && report.accounts.some(account => account.id === 'second')) pushProgress(report)
    }
  })
  const refresh = service.refresh()
  const early = await progressed
  expect(early.accounts).toMatchObject([{ id: 'second' }])
  releaseFirst()
  const final = await refresh
  expect(final.accounts).toHaveLength(1)
  expect(final.accounts[0]).toMatchObject({ id: 'first', plan: 'first-plan' })
  service.stop()
})

test('aborting a refresh stops progressive pushes without leaking a pending timer', async () => {  const fast: DiscoveredAccount = { id: 'fast', provider: 'opencode', displayName: 'Fast', enabled: true, origin: 'manual' }
  const slow: DiscoveredAccount = { id: 'slow', provider: 'claude', displayName: 'Slow', enabled: true, origin: 'native' }
  let fastDone!: () => void
  const fastFinished = new Promise<void>(resolve => { fastDone = resolve })
  const updates: LimitsReport[] = []
  const service = createFastLimitsService({
    discover: async () => [fast, slow],
    probes: {
      opencode: async () => {
        fastDone()
        return { kind: 'ok', fingerprint: 'fast-fp', windows: [{ id: 'rolling', kind: 'session', label: '5h', usedPercent: 12 }] }
      },
      claude: async () => new Promise(() => undefined),
      antigravity: unsupported, codex: unsupported
    },
    readCredential: async () => undefined, getManualApiKey: async () => undefined,
    progressThrottleMs: 60, onUpdate: report => updates.push(report)
  })
  const refresh = service.refresh()
  await fastFinished
  await new Promise(resolve => setTimeout(resolve, 10))
  service.stop()
  const publishedAtStop = updates.length
  await expect(refresh).resolves.toBe(service.get())
  await new Promise(resolve => setTimeout(resolve, 150))
  expect(updates).toHaveLength(publishedAtStop)
  expect(service.get().refreshing).toBe(true)
})

const activeAgy: DiscoveredAccount = {
  id: 'agy-active', provider: 'antigravity', displayName: 'Active', enabled: true, origin: 'native', current: true
}
const managedAgy: DiscoveredAccount = {
  id: 'agy-managed', provider: 'antigravity', displayName: 'Managed', enabled: true, origin: 'manual'
}

function agyProbe(): (account: DiscoveredAccount) => Promise<LimitsProbeResult> {
  return async account => ({
    kind: 'ok', fingerprint: account.id,
    windows: [{ id: 'weekly', kind: 'weekly', label: 'Weekly', usedPercent: account.id === activeAgy.id ? 10 : 20 }]
  })
}

test('background refresh skips inactive Antigravity accounts and keeps their cached reading', async () => {
  let now = Date.parse('2026-12-07T00:00:00Z')
  const probe = vi.fn(agyProbe())
  const service = createFastLimitsService({
    discover: async () => [activeAgy, managedAgy],
    probes: { antigravity: probe, codex: unsupported, claude: unsupported, opencode: unsupported },
    readCredential: async () => undefined, getManualApiKey: async () => undefined,
    onUpdate: () => undefined, now: () => now
  })
  const full = await service.refresh({ includeInactiveAntigravity: true })
  expect(probe.mock.calls.map(([account]) => account.id)).toEqual([activeAgy.id, managedAgy.id])
  const before = full.accounts.find(account => account.id === managedAgy.id)!

  now += 10 * 60_000
  probe.mockClear()
  const report = await service.refresh()
  expect(probe.mock.calls.map(([account]) => account.id)).toEqual([activeAgy.id])
  const after = report.accounts.find(account => account.id === managedAgy.id)!
  expect(after).toMatchObject({
    checkedAt: before.checkedAt, windows: before.windows, stale: before.stale, displayName: 'Managed'
  })
  expect(after.previous).toEqual(before.previous)
  expect(report.accounts.find(account => account.id === activeAgy.id)?.checkedAt)
    .not.toBe(before.checkedAt)
  service.stop()
})

test('upgrades an in-flight background refresh when inactive accounts are requested', async () => {
  let entered!: () => void
  let release!: () => void
  const enteredPromise = new Promise<void>(resolve => { entered = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  let backgroundSignal: AbortSignal | undefined
  const probe = vi.fn(async (account: DiscoveredAccount, ctx: { signal: AbortSignal }): Promise<LimitsProbeResult> => {
    if (account.id === activeAgy.id && !backgroundSignal) {
      backgroundSignal = ctx.signal
      entered()
      await gate
    }
    return agyProbe()(account)
  })
  const service = createFastLimitsService({
    discover: async () => [activeAgy, managedAgy],
    probes: { antigravity: probe, codex: unsupported, claude: unsupported, opencode: unsupported },
    readCredential: async () => undefined, getManualApiKey: async () => undefined, onUpdate: () => undefined
  })
  const background = service.refresh()
  await enteredPromise
  const full = service.refresh({ includeInactiveAntigravity: true })
  expect(backgroundSignal?.aborted).toBe(true)
  release()
  await background
  const report = await full
  expect(report.accounts.map(account => account.id).sort()).toEqual([activeAgy.id, managedAgy.id])
  expect(probe.mock.calls.some(([account]) => account.id === managedAgy.id)).toBe(true)
  service.stop()
})

test('a targeted includeAccountIds request probes only those inactive accounts', async () => {
  const second: DiscoveredAccount = { ...managedAgy, id: 'agy-managed-2', displayName: 'Managed 2' }
  const probe = vi.fn(agyProbe())
  const service = createFastLimitsService({
    discover: async () => [activeAgy, managedAgy, second],
    probes: { antigravity: probe, codex: unsupported, claude: unsupported, opencode: unsupported },
    readCredential: async () => undefined, getManualApiKey: async () => undefined, onUpdate: () => undefined
  })
  await service.refresh()
  expect(probe.mock.calls.map(([account]) => account.id)).toEqual([activeAgy.id])

  probe.mockClear()
  const report = await service.refresh({ includeAccountIds: [managedAgy.id] })
  // Neither the whole inactive set nor a different inactive account is pulled in.
  expect(probe.mock.calls.map(([account]) => account.id).sort()).toEqual([activeAgy.id, managedAgy.id].sort())
  expect(report.accounts.map(account => account.id).sort()).toEqual([activeAgy.id, managedAgy.id].sort())
  expect(report.accounts.find(account => account.id === managedAgy.id)?.stale).toBe(false)
  service.stop()
})

test('a targeted request supersedes a narrower background refresh and keeps the union', async () => {
  let entered!: () => void
  let release!: () => void
  const enteredPromise = new Promise<void>(resolve => { entered = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  let backgroundSignal: AbortSignal | undefined
  const probe = vi.fn(async (account: DiscoveredAccount, ctx: { signal: AbortSignal }): Promise<LimitsProbeResult> => {
    if (account.id === activeAgy.id && !backgroundSignal) {
      backgroundSignal = ctx.signal
      entered()
      await gate
    }
    return agyProbe()(account)
  })
  const service = createFastLimitsService({
    discover: async () => [activeAgy, managedAgy],
    probes: { antigravity: probe, codex: unsupported, claude: unsupported, opencode: unsupported },
    readCredential: async () => undefined, getManualApiKey: async () => undefined, onUpdate: () => undefined
  })
  const background = service.refresh()
  await enteredPromise
  const targeted = service.refresh({ includeAccountIds: [managedAgy.id] })
  expect(backgroundSignal?.aborted).toBe(true)
  release()
  const report = await targeted
  await background
  expect(report.accounts.map(account => account.id).sort()).toEqual([activeAgy.id, managedAgy.id].sort())
  expect(probe.mock.calls.some(([account]) => account.id === managedAgy.id)).toBe(true)
  service.stop()
})

test('passes the credential write-back hook into every probe context', async () => {
  const updateCredential = vi.fn(async () => true)
  const seen: LimitsProbeContext['updateCredential'][] = []
  const service = createFastLimitsService({
    discover: async () => [activeAgy],
    probes: {
      antigravity: async (_account, ctx) => {
        seen.push(ctx.updateCredential)
        return { kind: 'ok', windows: [{ id: 'weekly', kind: 'weekly', label: 'Weekly', usedPercent: 5 }] }
      },
      codex: unsupported, claude: unsupported, opencode: unsupported
    },
    readCredential: async () => undefined, getManualApiKey: async () => undefined,
    onUpdate: () => undefined, updateCredential
  })
  await service.refresh()
  expect(seen).toEqual([updateCredential])
  service.stop()
})

test('refreshClaudeSnapshots re-reads only Claude snapshots without touching inactive Antigravity', async () => {
  const claude: DiscoveredAccount = {
    id: 'claude-a', provider: 'claude', displayName: 'Claude', enabled: true, origin: 'native'
  }
  const disabledClaude: DiscoveredAccount = { ...claude, id: 'claude-off', displayName: 'Claude off', enabled: false }
  let reads = 0
  const claudeProbe = vi.fn(async (account: DiscoveredAccount): Promise<LimitsProbeResult> => {
    reads += 1
    return {
      kind: 'ok', fingerprint: account.id,
      windows: [{ id: 'five_hour', kind: 'session', label: '5-Hour', usedPercent: reads * 10 }]
    }
  })
  const agy = vi.fn(agyProbe())
  const service = createFastLimitsService({
    discover: async () => [claude, disabledClaude, managedAgy],
    probes: { claude: claudeProbe, antigravity: agy, codex: unsupported, opencode: unsupported },
    readCredential: async () => undefined, getManualApiKey: async () => undefined, onUpdate: () => undefined
  })

  const first = await service.refreshClaudeSnapshots()
  expect(claudeProbe).toHaveBeenCalledTimes(1)
  expect(claudeProbe.mock.calls[0][0].id).toBe('claude-a')
  expect(agy).not.toHaveBeenCalled()
  expect(first.refreshing).toBe(false)
  expect(first.accounts).toMatchObject([{ id: 'claude-a', windows: [{ usedPercent: 10 }] }])

  const second = await service.refreshClaudeSnapshots()
  expect(second.accounts).toMatchObject([{ id: 'claude-a', windows: [{ usedPercent: 20 }] }])
  expect(agy).not.toHaveBeenCalled()
  service.stop()
})

test('refreshClaudeSnapshots waits for a running full refresh instead of aborting it', async () => {
  const claude: DiscoveredAccount = {
    id: 'claude-a', provider: 'claude', displayName: 'Claude', enabled: true, origin: 'native'
  }
  let entered!: () => void
  let release!: () => void
  const enteredPromise = new Promise<void>(resolve => { entered = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  let fullSignal: AbortSignal | undefined
  const probe = vi.fn(async (_account: DiscoveredAccount, ctx: { signal: AbortSignal }): Promise<LimitsProbeResult> => {
    if (!fullSignal) {
      fullSignal = ctx.signal
      entered()
      await gate
    }
    return { kind: 'ok', windows: [{ id: 'five_hour', kind: 'session', label: '5-Hour', usedPercent: 12 }] }
  })
  const service = createFastLimitsService({
    discover: async () => [claude],
    probes: { claude: probe, antigravity: unsupported, codex: unsupported, opencode: unsupported },
    readCredential: async () => undefined, getManualApiKey: async () => undefined, onUpdate: () => undefined
  })
  const full = service.refresh()
  await enteredPromise
  const snapshots = service.refreshClaudeSnapshots()
  expect(fullSignal?.aborted).toBe(false)
  release()
  await full
  const report = await snapshots
  expect(report.accounts).toMatchObject([{ id: 'claude-a', windows: [{ usedPercent: 12 }] }])
  expect(probe).toHaveBeenCalledTimes(2)
  service.stop()
})

test('automation deferral preserves the include-inactive request for the follow-up refresh', async () => {
  let entered!: () => void
  let release!: () => void
  const enteredPromise = new Promise<void>(resolve => { entered = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const probe = vi.fn(agyProbe())
  const service = createFastLimitsService({
    discover: async () => [managedAgy],
    probes: { antigravity: probe, codex: unsupported, claude: unsupported, opencode: unsupported },
    readCredential: async () => undefined, getManualApiKey: async () => undefined, onUpdate: () => undefined
  })
  await service.refresh()
  expect(probe).not.toHaveBeenCalled()

  const automation = service.exclusiveAutomation(async () => {
    entered()
    await gate
  })
  await enteredPromise
  await service.refresh({ includeInactiveAntigravity: true })
  expect(probe).not.toHaveBeenCalled()
  release()
  await automation
  await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1))
  expect(probe.mock.calls[0][0].id).toBe(managedAgy.id)
  service.stop()
})

test('the probe limiter caps running tasks and lets priority work jump the queue', async () => {
  const limiter = createProbeLimiter(2)
  const started: string[] = []
  const gates = new Map<string, () => void>()
  const released = new Set<string>()
  const spawnTask = (id: string, priority = false) => limiter.run(async () => {
    started.push(id)
    await new Promise<void>(resolve => { gates.set(id, resolve) })
    return id
  }, { priority })
  const releaseStarted = async (target: number) => {
    while (started.length < target) {
      const before = started.length
      for (const [id, resolve] of [...gates]) {
        if (released.has(id)) continue
        released.add(id)
        resolve()
      }
      await vi.waitFor(() => expect(started.length).toBeGreaterThan(before))
    }
  }

  const first = spawnTask('normal-1')
  const second = spawnTask('normal-2')
  const third = spawnTask('normal-3')
  // Admission is batched on a microtask; the two oldest normals fill both slots.
  await vi.waitFor(() => expect(started).toEqual(['normal-1', 'normal-2']))
  expect(limiter.active()).toBe(2)
  expect(limiter.queued()).toBe(1)

  // Priority work queued after the normals still starts first once a slot frees.
  const priority = spawnTask('active', true)
  released.add('normal-1')
  gates.get('normal-1')!()
  await vi.waitFor(() => expect(started).toEqual(['normal-1', 'normal-2', 'active']))

  await releaseStarted(4)
  for (const [id, resolve] of [...gates]) if (!released.has(id)) { released.add(id); resolve() }
  await expect(Promise.all([first, second, third, priority])).resolves.toEqual([
    'normal-1', 'normal-2', 'normal-3', 'active'
  ])
  expect(started).toEqual(['normal-1', 'normal-2', 'active', 'normal-3'])
  await vi.waitFor(() => expect(limiter.active()).toBe(0))
  expect(limiter.queued()).toBe(0)
})

test('batched admission gives the priority account a free slot even when enumerated last', async () => {
  const limiter = createProbeLimiter(2)
  const started: string[] = []
  const gates = new Map<string, () => void>()
  const runTask = (id: string, priority = false) => limiter.run(async () => {
    started.push(id)
    await new Promise<void>(resolve => { gates.set(id, resolve) })
    return id
  }, { priority })

  void runTask('inactive-a')
  void runTask('inactive-b')
  const active = runTask('active', true)
  await vi.waitFor(() => expect(started).toHaveLength(2))
  // Empty slots, discovery order puts the active account last: it still launches first.
  expect(started).toEqual(['active', 'inactive-a'])
  expect(limiter.queued()).toBe(1)

  gates.get('active')!()
  await vi.waitFor(() => expect(started).toEqual(['active', 'inactive-a', 'inactive-b']))
  gates.get('inactive-a')!()
  gates.get('inactive-b')!()
  await expect(active).resolves.toBe('active')
})

test('the probe limiter releases a slot even when a task throws synchronously', async () => {
  const limiter = createProbeLimiter(1)
  await expect(limiter.run(() => { throw new Error('sync failure') })).rejects.toThrow('sync failure')
  await vi.waitFor(() => expect(limiter.active()).toBe(0))
  await expect(limiter.run(async () => 'next')).resolves.toBe('next')
})

test('a retained cleanup keeps its slot so the next admission waits', async () => {
  const limiter = createProbeLimiter(2)
  let releaseCleanup!: () => void
  const cleanupGate = new Promise<void>(resolve => { releaseCleanup = resolve })
  let releaseRunning!: () => void
  const runningGate = new Promise<void>(resolve => { releaseRunning = resolve })
  const started: string[] = []
  const holder = limiter.run(async retain => {
    started.push('holder')
    retain(cleanupGate)
    return 'holder'
  })
  const running = limiter.run(async () => {
    started.push('running')
    await runningGate
    return 'running'
  })
  await expect(holder).resolves.toBe('holder')
  await vi.waitFor(() => expect(started).toEqual(['holder', 'running']))
  const next = limiter.run(async () => { started.push('next'); return 'next' })
  await new Promise(resolve => setTimeout(resolve, 20))
  // The holder already returned, but its retained cleanup still leases one of the two slots.
  expect(started).toEqual(['holder', 'running'])
  expect(limiter.active()).toBe(2)
  expect(limiter.queued()).toBe(1)
  releaseCleanup()
  await vi.waitFor(() => expect(started).toEqual(['holder', 'running', 'next']))
  await expect(next).resolves.toBe('next')
  releaseRunning()
  await expect(running).resolves.toBe('running')
  await vi.waitFor(() => expect(limiter.active()).toBe(0))
})

test('a retained Antigravity slot blocks the next serialized probe until its cleanup completes', async () => {
  const holder: DiscoveredAccount = { ...activeAgy, id: 'agy-holder', displayName: 'Holder' }
  const nextAccount: DiscoveredAccount = { ...managedAgy, id: 'agy-next', displayName: 'Next' }
  let releaseCleanup!: () => void
  const cleanupGate = new Promise<void>(resolve => { releaseCleanup = resolve })
  let releaseProbe!: () => void
  const probeGate = new Promise<void>(resolve => { releaseProbe = resolve })
  const started: string[] = []
  const probe = vi.fn(async (account: DiscoveredAccount, ctx: LimitsProbeContext): Promise<LimitsProbeResult> => {
    started.push(account.id)
    if (account.id === holder.id) {
      // Report the failure now, but hand the scheduler the scrub that must finish first.
      ctx.retainSlot!(cleanupGate)
      return { kind: 'failed' }
    }
    await probeGate
    return {
      kind: 'ok', fingerprint: account.id,
      windows: [{ id: 'weekly', kind: 'weekly', label: 'Weekly', usedPercent: 10 }]
    }
  })
  const service = createFastLimitsService({
    discover: async () => [holder, nextAccount],
    probes: { antigravity: probe, codex: unsupported, claude: unsupported, opencode: unsupported },
    readCredential: async () => undefined, getManualApiKey: async () => undefined, onUpdate: () => undefined
  })
  const refresh = service.refresh({ includeInactiveAntigravity: true })
  await vi.waitFor(() => expect(started).toEqual([holder.id]))
  await new Promise(resolve => setTimeout(resolve, 30))
  // The holder already returned, but its retained scrub still owns the single slot.
  expect(started).toHaveLength(1)
  expect(service.get().refreshing).toBe(true)
  releaseCleanup()
  await vi.waitFor(() => expect(started).toEqual([holder.id, nextAccount.id]))
  releaseProbe()
  await refresh
  service.stop()
})

test('the probe limiter drops a queued task as soon as its signal aborts', async () => {
  const limiter = createProbeLimiter(1)
  let release!: () => void
  const running = limiter.run(() => new Promise<string>(resolve => { release = () => resolve('running') }))
  await vi.waitFor(() => expect(limiter.active()).toBe(1))
  const controller = new AbortController()
  const never = vi.fn(async () => 'queued')
  const queued = limiter.run(never, { signal: controller.signal })
  expect(limiter.queued()).toBe(1)
  controller.abort(new Error('superseded'))
  await expect(queued).rejects.toThrow('superseded')
  expect(limiter.queued()).toBe(0)
  release()
  await expect(running).resolves.toBe('running')
  expect(never).not.toHaveBeenCalled()
})

test('runs agy probes strictly one at a time and schedules the active account first', async () => {
  const inactive = Array.from({ length: 4 }, (_, index): DiscoveredAccount => ({
    id: `agy-${index}`, provider: 'antigravity', displayName: `Inactive ${index}`,
    enabled: true, origin: 'manual'
  }))
  const active: DiscoveredAccount = { ...activeAgy }
  const started: string[] = []
  const gates = new Map<string, () => void>()
  let running = 0
  let peak = 0
  const probe = vi.fn(async (account: DiscoveredAccount): Promise<LimitsProbeResult> => {
    started.push(account.id)
    running += 1
    peak = Math.max(peak, running)
    try {
      await new Promise<void>(resolve => { gates.set(account.id, resolve) })
      return {
        kind: 'ok', fingerprint: account.id,
        windows: [{ id: 'weekly', kind: 'weekly', label: 'Weekly', usedPercent: 10 }]
      }
    } finally {
      running -= 1
    }
  })
  const service = createFastLimitsService({
    discover: async () => [...inactive, active],
    probes: { antigravity: probe, codex: unsupported, claude: unsupported, opencode: unsupported },
    readCredential: async () => undefined, getManualApiKey: async () => undefined, onUpdate: () => undefined
  })
  const refresh = service.refresh({ includeInactiveAntigravity: true })
  await vi.waitFor(() => expect(started).toHaveLength(1))
  // Discovery order puts the active account last, but priority admission gives it the only slot.
  expect(started).toEqual([activeAgy.id])
  expect(peak).toBe(1)

  const order = [activeAgy.id, 'agy-0', 'agy-1', 'agy-2', 'agy-3']
  for (let index = 0; index < order.length - 1; index += 1) {
    gates.get(order[index])!()
    await vi.waitFor(() => expect(started).toEqual(order.slice(0, index + 2)))
    // A new probe only starts after the previous one settled: the cap is exactly one.
    expect(peak).toBe(1)
  }
  gates.get(order[order.length - 1])!()
  const report = await refresh
  expect(peak).toBe(1)
  expect(report.accounts.map(account => account.id).sort()).toEqual([...inactive.map(a => a.id), activeAgy.id].sort())
  service.stop()
})

test('staggers the second AGY probe and an external abort interrupts the wait before launch', async () => {
  const delays: number[] = []
  let enteredDelay!: () => void
  const inDelay = new Promise<void>(resolve => { enteredDelay = resolve })
  const probe = vi.fn(agyProbe())
  const service = createFastLimitsService({
    discover: async () => [activeAgy, managedAgy],
    probes: { antigravity: probe, codex: unsupported, claude: unsupported, opencode: unsupported },
    readCredential: async () => undefined, getManualApiKey: async () => undefined, onUpdate: () => undefined,
    antigravityInactiveDelayMs: () => 2_500,
    delay: async (ms, signal) => {
      delays.push(ms)
      enteredDelay()
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason)
          return
        }
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }
  })
  const refresh = service.refresh({ includeInactiveAntigravity: true })
  await inDelay
  expect(delays).toEqual([2_500])
  // The active account runs immediately; the inactive one is still waiting to start.
  expect(probe.mock.calls.map(([account]) => account.id)).toEqual([activeAgy.id])

  service.stop()
  await refresh
  expect(probe.mock.calls.map(([account]) => account.id)).toEqual([activeAgy.id])
})

test('the inactive stagger does not consume the per-probe timeout budget', async () => {
  const started: string[] = []
  const probe = vi.fn(async (account: DiscoveredAccount, ctx: LimitsProbeContext): Promise<LimitsProbeResult> => {
    started.push(account.id)
    if (account.id === managedAgy.id) expect(ctx.signal.aborted).toBe(false)
    return {
      kind: 'ok', fingerprint: account.id,
      windows: [{ id: 'weekly', kind: 'weekly', label: 'Weekly', usedPercent: 10 }]
    }
  })
  const service = createFastLimitsService({
    discover: async () => [activeAgy, managedAgy],
    probes: { antigravity: probe, codex: unsupported, claude: unsupported, opencode: unsupported },
    readCredential: async () => undefined, getManualApiKey: async () => undefined, onUpdate: () => undefined,
    timeoutMs: 40,
    antigravityInactiveDelayMs: () => 80,
    delay: async ms => { await new Promise(resolve => setTimeout(resolve, ms)) }
  })
  const report = await service.refresh({ includeInactiveAntigravity: true })
  expect(started).toEqual([activeAgy.id, managedAgy.id])
  // The 80 ms wait sits outside the 40 ms probe budget, so the reading is fresh, not a timeout.
  expect(report.accounts.find(account => account.id === managedAgy.id)).toMatchObject({ stale: false })
  service.stop()
})

test('cools an inactive Antigravity account for ten minutes while the active one keeps probing', async () => {
  let now = Date.parse('2026-12-07T00:00:00Z')
  let failInactive = false
  const probe = vi.fn(async (account: DiscoveredAccount): Promise<LimitsProbeResult> => {
    if (account.id === managedAgy.id && failInactive) return { kind: 'failed' }
    return agyProbe()(account)
  })
  const service = createFastLimitsService({
    discover: async () => [activeAgy, managedAgy],
    probes: { antigravity: probe, codex: unsupported, claude: unsupported, opencode: unsupported },
    readCredential: async () => undefined, getManualApiKey: async () => undefined, onUpdate: () => undefined,
    inactiveAntigravityCooldownMs: 10 * 60_000,
    now: () => now
  })
  const first = await service.refresh({ includeInactiveAntigravity: true })
  const cached = first.accounts.find(account => account.id === managedAgy.id)!
  expect(probe.mock.calls.filter(([account]) => account.id === managedAgy.id)).toHaveLength(1)

  // Inside the window the cached reading survives untouched; the active account is never cooled.
  probe.mockClear()
  now += 9 * 60_000
  const skipped = await service.refresh({ includeInactiveAntigravity: true })
  expect(probe.mock.calls.map(([account]) => account.id)).toEqual([activeAgy.id])
  expect(skipped.accounts.find(account => account.id === managedAgy.id)).toMatchObject({
    checkedAt: cached.checkedAt, windows: cached.windows
  })

  // A failed attempt also restarts the ten-minute cooldown (not just a successful one).
  failInactive = true
  probe.mockClear()
  now += 2 * 60_000
  await service.refresh({ includeInactiveAntigravity: true })
  expect(probe.mock.calls.some(([account]) => account.id === managedAgy.id)).toBe(true)

  probe.mockClear()
  now += 9 * 60_000
  const cooled = await service.refresh({ includeInactiveAntigravity: true })
  expect(probe.mock.calls.map(([account]) => account.id)).toEqual([activeAgy.id])
  expect(cooled.accounts.find(account => account.id === managedAgy.id)).toMatchObject({ stale: true })

  // Once the full ten minutes have elapsed since the failed attempt, probing resumes.
  probe.mockClear()
  now += 2 * 60_000
  await service.refresh({ includeInactiveAntigravity: true })
  expect(probe.mock.calls.some(([account]) => account.id === managedAgy.id)).toBe(true)
  service.stop()
})

test('shares one discovery scope across the probe and identity reconciliation passes', async () => {
  const account: DiscoveredAccount = {
    id: 'agy-managed', provider: 'antigravity', displayName: '正在识别…', enabled: true, origin: 'manual'
  }
  const discovery: unknown[] = []
  const recordIdentity = vi.fn(async () => undefined)
  const service = createFastLimitsService({
    discover: async options => {
      discovery.push(options)
      return [account]
    },
    probes: {
      antigravity: async () => ({ kind: 'failed' }),
      codex: unsupported, claude: unsupported, opencode: unsupported
    },
    readCredential: async () => undefined, getManualApiKey: async () => undefined,
    recordIdentity, onUpdate: () => undefined
  })
  await service.refresh({ includeInactiveAntigravity: true })
  expect(discovery).toHaveLength(2)
  expect(recordIdentity).toHaveBeenCalledOnce()
  const [first, second] = discovery as Array<{ credentialScope?: object }>
  expect(first.credentialScope).toBeInstanceOf(Object)
  // Same scope object: the reconciliation pass reuses the CredMan snapshot.
  expect(second.credentialScope).toBe(first.credentialScope)
  service.stop()
})
