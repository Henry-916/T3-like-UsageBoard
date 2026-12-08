import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetModelsDevState } from '../src/main/usage/modelsDev'
import { createUsageService } from '../src/main/usage/service'
import { readConfig, writeConfig } from '../src/main/configStore'

/** Parks one config read so a provider commit can land mid-assembly. */
const configGate = vi.hoisted(() => ({
  calls: 0,
  at: -1,
  wait: undefined as (() => Promise<void>) | undefined,
}))

vi.mock('../src/main/configStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/configStore')>()
  return {
    ...actual,
    async readConfig(userData: string) {
      const index = configGate.calls++
      if (index === configGate.at && configGate.wait) await configGate.wait()
      return actual.readConfig(userData)
    },
  }
})
const cleanups: (() => Promise<void>)[] = []

beforeEach(() => {
  resetModelsDevState()
  configGate.calls = 0
  configGate.at = -1
  configGate.wait = undefined
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  resetModelsDevState()
  configGate.at = -1
  configGate.wait = undefined
  vi.unstubAllGlobals()
})

const line = (id: string, timestamp: string, input = 100): string => JSON.stringify({
  type: 'assistant', timestamp, requestId: id, sessionId: 'sess',
  message: { id, model: 'claude-sonnet-4-6', usage: { input_tokens: input, output_tokens: 10 } },
}) + '\n'

async function fixture(): Promise<{
  userData: string
  transcript: string
  options: Parameters<typeof createUsageService>[0]
}> {
  const home = await mkdtemp(join(tmpdir(), 'usage-summary-cache-'))
  cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }))
  const userData = join(home, 'app')
  const claudeDir = join(home, 'claude-data')
  const projects = join(claudeDir, 'projects')
  await mkdir(projects, { recursive: true })
  const transcript = join(projects, 'session.jsonl')
  await writeFile(transcript, line('req-1', '2026-11-22T11:00:00Z'))
  const config = await readConfig(userData)
  config.accounts = [{ id: 'claude', provider: 'claude', displayName: 'Claude', dataDir: claudeDir }]
  await writeConfig(userData, config)
  return {
    userData, transcript,
    options: {
      home, env: {}, userData, now: () => Date.parse('2026-11-24T00:00:00Z'),
      bundledSnapshot: resolve('resources/models-dev-snapshot.json'),
    },
  }
}

const query = { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'UTC' } as const

describe('getSummary memo', () => {
  it('reuses aggregation and inventory for the same inputs and refreshes readAt only', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    const { options } = await fixture()
    let clock = Date.parse('2026-11-24T00:00:00Z')
    const service = createUsageService({ ...options, now: () => clock })

    const first = await service.getSummary(query)
    expect(first.buckets).toHaveLength(1)
    clock += 1_000
    const refreshed = await service.getSummary(query, true)
    expect(refreshed.buckets).toBe(first.buckets)
    expect(refreshed.modelPrices).toBe(first.modelPrices)
    expect(refreshed.seenModels).toBe(first.seenModels)
    expect(refreshed.readAt).not.toBe(first.readAt)
    // A refresh still verifies the sources.
    expect(refreshed.sources.find(source => source.provider === 'claude')).toMatchObject({
      scannedFiles: 0, skippedFiles: 1,
    })

    // A different query window never reuses the buckets, but the inventory is shared.
    const narrow = await service.getSummary({ sinceDay: '2026-11-23', untilDay: '2026-11-24', timeZone: 'UTC' })
    expect(narrow.buckets).toEqual([])
    expect(narrow.buckets).not.toBe(first.buckets)
    expect(narrow.seenModels).toBe(first.seenModels)
  })

  it('keeps exact hour anchors distinct instead of rounding them together', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    const { options } = await fixture()
    const service = createUsageService(options)
    const exact = (start: string, end: string) => ({
      sinceDay: '2026-11-22', untilDay: '2026-11-22', timeZone: 'UTC',
      resolution: 'hour' as const, sinceTime: start, untilTime: end,
    })

    const before = await service.getSummary(exact('2026-11-22T10:00:00Z', '2026-11-22T11:00:00Z'))
    const inside = await service.getSummary(exact('2026-11-22T11:00:00Z', '2026-11-22T11:30:00Z'))
    expect(before.buckets).toEqual([])
    expect(inside.buckets).toHaveLength(1)
    expect(inside.buckets[0]).toMatchObject({ hourStart: '2026-11-22T11:00:00.000Z' })
    // The adjacent window has a different key even though both sit in hour 11.
    const laterInSameHour = await service.getSummary(exact('2026-11-22T11:30:00Z', '2026-11-22T12:00:00Z'))
    expect(laterInSameHour.buckets).toEqual([])
    expect(laterInSameHour.buckets).not.toBe(inside.buckets)
  })

  it('invalidates on override, rate and provider data changes', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    const { transcript, options } = await fixture()
    const service = createUsageService(options)

    const first = await service.getSummary(query)
    expect(first.buckets[0].costSource).toBe('modelPriced')

    // A user override reprices through a new overrides object identity.
    const config = await readConfig(options.userData)
    config.priceOverrides = {
      'claude-sonnet-4-6': { inputCostPerMillionTokens: 1000, outputCostPerMillionTokens: 1000 },
    }
    await writeConfig(options.userData, config)
    const repriced = await service.getSummary(query)
    expect(repriced.buckets).not.toBe(first.buckets)
    expect(repriced.buckets[0].costUsd).toBeCloseTo(0.11, 10)
    expect(repriced.seenModels).not.toBe(first.seenModels)
    expect(repriced.seenModels).toEqual(first.seenModels)

    // Restoring the config returns to the original aggregation inputs.
    config.priceOverrides = {}
    await writeConfig(options.userData, config)
    const restored = await service.getSummary(query)
    expect(restored.buckets).toEqual(first.buckets)

    // New provider data is a new revision, so the aggregation and inventory move.
    await writeFile(transcript, line('req-1', '2026-11-22T11:00:00Z') + line('req-2', '2026-11-22T11:05:00Z'))
    const grown = await service.getSummary(query, true)
    expect(grown.buckets[0].records).toBe(2)
    expect(grown.buckets).not.toBe(restored.buckets)
    expect(grown.seenModels).not.toBe(restored.seenModels)
    expect(grown.seenModelTokens).toEqual({ 'claude-sonnet-4-6': 220 })
  })

  it('never lends a newer data revision to an older accepted scan result', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    const { transcript, options } = await fixture()
    const service = createUsageService(options)

    // Park the first summary after its scan is accepted but before its config
    // read resolves, then let a provider commit land in that window.
    configGate.calls = 0
    configGate.at = 1
    let release!: () => void
    configGate.wait = () => new Promise<void>((done) => { release = done })

    const full = service.getSummary(query, true)
    // Sharing the in-flight scan tells us when it has been accepted.
    await service.getSummary(query)

    await writeFile(transcript, line('req-1', '2026-11-22T11:00:00Z') + line('req-2', '2026-11-22T11:05:00Z'))
    const local = await service.getSummary(
      { sinceDay: '2026-11-23', untilDay: '2026-11-24', timeZone: 'UTC' }, true, 'claude'
    )
    expect(local.buckets).toEqual([])

    release()
    const stale = await full
    // The parked summary keeps the data it accepted (one record).
    expect(stale.buckets.find(bucket => bucket.provider === 'claude')?.records).toBe(1)

    // The newer snapshot must not hit a memo stored with its revision for the
    // older records: it recomputes and sees both lines.
    const settled = await service.getSummary(query)
    expect(settled.buckets.find(bucket => bucket.provider === 'claude')?.records).toBe(2)
  })
})
