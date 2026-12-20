import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readConfig, writeConfig } from '../src/main/configStore'
import { resetModelsDevState } from '../src/main/usage/modelsDev'
import { OPENCODE_READER_VERSION } from '../src/main/usage/readerContract'
import { readScanCache } from '../src/main/usage/scanCache'
import { createUsageService } from '../src/main/usage/service'
import type { OpenCodeWindowReader } from '../src/main/usage/service'
import { EMPTY_TOTALS, type UsageRecord } from '../src/shared/types'

/**
 * SPEC 024 §2.1: a short view is one on-demand OpenCode window scan with no
 * background 92-day pass. The OpenCode shard keeps its last complete read while
 * the other providers commit normally.
 */

/** Records every shard write so a test can prove which providers persisted. */
const writes = vi.hoisted(() => ({
  calls: 0,
  providers: [] as string[],
}))

vi.mock('../src/main/usage/scanCache', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/usage/scanCache')>()
  return {
    ...actual,
    async writeProviderScanCache(...args: Parameters<typeof actual.writeProviderScanCache>) {
      writes.calls++
      writes.providers.push(args[2])
      return actual.writeProviderScanCache(...args)
    },
  }
})

const NOW = Date.parse('2026-11-24T00:00:00Z')
const bundledSnapshot = resolve('resources/models-dev-snapshot.json')
const narrowQuery = { sinceDay: '2026-10-25', untilDay: '2026-11-24', timeZone: 'UTC' }
const sevenDayQuery = { sinceDay: '2026-11-18', untilDay: '2026-11-24', timeZone: 'UTC' }
const dayQuery = { sinceDay: '2026-11-23', untilDay: '2026-11-24', timeZone: 'UTC' }
const thirtyDayQuery = { sinceDay: '2026-10-26', untilDay: '2026-11-24', timeZone: 'UTC' }
const wideQuery = { sinceDay: '2026-08-26', untilDay: '2026-11-24', timeZone: 'UTC' }

interface Gate {
  wait: Promise<void>
  release: () => void
}

function gate(): Gate {
  let release: () => void = () => undefined
  const wait = new Promise<void>((resolveWait) => { release = resolveWait })
  return { wait, release }
}

/** A deterministic reader seam that records every call and can park one read. */
function makeReader() {
  const state = {
    narrowCalls: [] as { file: string; windowStartMs?: number }[],
    fullCalls: [] as string[],
    gate: undefined as Gate | undefined,
    narrowGate: undefined as Gate | undefined,
    records: (_file: string, _windowStartMs: number | undefined): UsageRecord[] => [],
    terminated: 0,
  }
  const reader: OpenCodeWindowReader = {
    async read(file: string, cutoffMs: number, windowStartMs?: number) {
      const records = state.records(file, windowStartMs).filter(record => record.timestampMs >= cutoffMs)
      if (windowStartMs === undefined) {
        state.fullCalls.push(file)
        const parked = state.gate
        state.gate = undefined
        if (parked) await parked.wait
      } else {
        state.narrowCalls.push({ file, windowStartMs })
        const parked = state.narrowGate
        state.narrowGate = undefined
        if (parked) await parked.wait
      }
      return {
        mode: 'replace',
        records,
        cursors: {},
        readerVersion: OPENCODE_READER_VERSION,
        complete: windowStartMs === undefined,
      }
    },
    async terminate() { state.terminated++ },
  }
  return { state, reader }
}

function record(id: string, timestampMs: number, model = 'opencode/gpt-5.6-sol'): UsageRecord {
  return {
    provider: 'opencode', model, timestampMs,
    sessionId: `session-${id}`, speed: 'standard', reportedCostUsd: null, dedupeKey: `opencode:${id}`,
    totals: { ...EMPTY_TOTALS, uncachedInputTokens: 100 },
  }
}

const cleanups: (() => Promise<void>)[] = []

beforeEach(() => {
  resetModelsDevState()
  writes.calls = 0
  writes.providers.length = 0
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  resetModelsDevState()
  vi.unstubAllGlobals()
})

async function fixture(): Promise<{
  home: string
  userData: string
  opencodeDir: string
  options: Parameters<typeof createUsageService>[0]
}> {
  const home = await mkdtemp(join(tmpdir(), 'usage-on-demand-'))
  cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }))
  const userData = join(home, 'app')
  const opencodeDir = join(home, 'opencode-data')
  await mkdir(opencodeDir, { recursive: true })
  // The injected reader owns the parse, so the file only needs a stable fingerprint.
  await writeFile(join(opencodeDir, 'opencode.db'), 'sqlite-placeholder')
  const config = await readConfig(userData)
  config.accounts = [{ id: 'opencode', provider: 'opencode', displayName: 'OpenCode', dataDir: opencodeDir }]
  await writeConfig(userData, config)
  return {
    home, userData, opencodeDir,
    options: {
      home, env: {}, userData, bundledSnapshot,
      now: () => NOW,
      writeDebounceMs: 0,
    },
  }
}

async function waitFor<T>(read: () => T | undefined, label: string): Promise<T> {
  const deadline = Date.now() + 10_000
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolveWait => setTimeout(resolveWait, 5))
  }
}

/** Records currently stored in one provider shard on disk. */
async function shardRecords(userData: string, provider: string): Promise<UsageRecord[]> {
  const shard = JSON.parse(await readFile(join(userData, `scan-cache-${provider}.json`), 'utf8'))
  return Object.values(shard.files as Record<string, { records: UsageRecord[] }>)
    .flatMap(entry => entry.records)
}

function openCodeRecords(summary: { buckets: { provider: string; records: number }[] }): number {
  return summary.buckets
    .filter(bucket => bucket.provider === 'opencode')
    .reduce((sum, bucket) => sum + bucket.records, 0)
}

function claudeRecords(summary: { buckets: { provider: string; records: number }[] }): number {
  return summary.buckets
    .filter(bucket => bucket.provider === 'claude')
    .reduce((sum, bucket) => sum + bucket.records, 0)
}

/** One Claude transcript line shaped like the real reader expects. */
function claudeLine(id: string, timestampMs: number): string {
  return JSON.stringify({
    type: 'assistant', timestamp: new Date(timestampMs).toISOString(),
    requestId: `req-${id}`, sessionId: 'session-claude',
    message: {
      id: `req-${id}`, model: 'claude-sonnet-4-6',
      usage: { input_tokens: 1234, output_tokens: 56 },
    },
  }) + '\n'
}

async function addClaudeAccount(userData: string, home: string, lines: string): Promise<string> {
  const claudeDir = join(home, 'claude')
  await mkdir(join(claudeDir, 'projects'), { recursive: true })
  await writeFile(join(claudeDir, 'projects', 'session.jsonl'), lines)
  const config = await readConfig(userData)
  config.accounts = [
    ...(config.accounts ?? []),
    { id: 'claude', provider: 'claude', displayName: 'Claude', dataDir: claudeDir },
  ]
  await writeConfig(userData, config)
  return claudeDir
}

describe('on-demand window refresh', { timeout: 20_000 }, () => {
  it('answers a 7d refresh with one narrow read and no background 92-day pass', async () => {
    const { userData, options } = await fixture()
    const { state, reader } = makeReader()
    const old = record('old', Date.parse('2026-10-24T11:00:00Z'))
    const fresh = record('fresh', Date.parse('2026-11-22T11:00:00Z'))
    state.records = () => [old, fresh]
    const service = createUsageService({ ...options, openCodeReader: reader })

    const first = await service.getSummaryPanel(narrowQuery, { refresh: true, twoPhase: true })
    // No background task exists, so no id is reported.
    expect(first.refreshId).toBeUndefined()
    expect(state.narrowCalls).toHaveLength(1)
    expect(state.narrowCalls[0].windowStartMs).toBe(Date.parse('2026-10-25T00:00:00Z'))
    expect(state.fullCalls).toHaveLength(0)
    // Only the in-window record answers the panel.
    expect(openCodeRecords(first.summary)).toBe(1)
    await new Promise(resolveWait => setTimeout(resolveWait, 40))
    // The narrow pass never writes the OpenCode shard.
    await expect(readFile(join(userData, 'scan-cache-opencode.json'), 'utf8')).rejects.toThrow()

    // A repeat refresh is free to run at once: no settling lock.
    const repeat = await service.getSummaryPanel(narrowQuery, { refresh: true, twoPhase: true })
    expect(repeat.refreshId).toBeUndefined()
    expect(state.narrowCalls).toHaveLength(2)
    expect(state.fullCalls).toHaveLength(0)

    await service.awaitUsageRefresh('0:9')
    await service.drain()
    await expect(readFile(join(userData, 'scan-cache-opencode.json'), 'utf8')).rejects.toThrow()
  })

  it('joins an identical in-flight narrow refresh and releases the next one at once', async () => {
    const { options } = await fixture()
    const { state, reader } = makeReader()
    state.records = () => [record('fresh', Date.parse('2026-11-22T11:00:00Z'))]
    const parked = gate()
    state.narrowGate = parked
    const service = createUsageService({ ...options, openCodeReader: reader })

    const first = service.getSummaryPanel(narrowQuery, { refresh: true, twoPhase: true })
    await waitFor(() => state.narrowCalls.length ? true : undefined, 'the narrow read')
    // A concurrent request inside the same window reuses the same scan.
    const joined = service.getSummaryPanel(narrowQuery, { refresh: true, twoPhase: true })
    await new Promise(resolveWait => setTimeout(resolveWait, 20))
    expect(state.narrowCalls).toHaveLength(1)

    parked.release()
    const [a, b] = await Promise.all([first, joined])
    expect(a.refreshId).toBeUndefined()
    expect(b.refreshId).toBeUndefined()
    expect(openCodeRecords(a.summary)).toBe(1)
    expect(openCodeRecords(b.summary)).toBe(1)

    // Once the scan returned, the next refresh starts a new one immediately.
    const next = await service.getSummaryPanel(narrowQuery, { refresh: true, twoPhase: true })
    expect(next.refreshId).toBeUndefined()
    expect(state.narrowCalls).toHaveLength(2)
    await service.drain()
  })

  it('serves an inside range from memory and scans only the range it grows to', async () => {
    const { options } = await fixture()
    const { state, reader } = makeReader()
    state.records = () => [
      record('earlier', Date.parse('2026-11-19T11:00:00Z')),
      record('fresh', Date.parse('2026-11-23T12:00:00Z')),
    ]
    const service = createUsageService({ ...options, openCodeReader: reader })

    const seven = await service.getSummaryPanel(sevenDayQuery, { refresh: true, twoPhase: true })
    expect(seven.refreshId).toBeUndefined()
    expect(openCodeRecords(seven.summary)).toBe(2)
    expect(state.narrowCalls).toHaveLength(1)

    // 7d → 24h is inside the overlay: no disk read at all.
    const day = await service.getSummaryPanel(dayQuery)
    expect(day.refreshId).toBeUndefined()
    expect(openCodeRecords(day.summary)).toBe(1)
    expect(state.narrowCalls).toHaveLength(1)

    // 7d → 30d grows past the overlay: one on-demand 30d scan, not a 92-day pass.
    const thirty = await service.getSummaryPanel(thirtyDayQuery)
    expect(thirty.refreshId).toBeUndefined()
    expect(state.narrowCalls).toHaveLength(2)
    expect(state.narrowCalls[1].windowStartMs).toBe(Date.parse('2026-10-26T00:00:00Z'))
    expect(state.fullCalls).toHaveLength(0)
    expect(openCodeRecords(thirty.summary)).toBe(2)

    // The grown overlay now answers the wider range without a new read.
    const thirtyAgain = await service.getSummaryPanel(thirtyDayQuery)
    expect(openCodeRecords(thirtyAgain.summary)).toBe(2)
    expect(state.narrowCalls).toHaveLength(2)

    // 30d → 24h shrinks back into the grown overlay.
    const inside = await service.getSummaryPanel(dayQuery)
    expect(openCodeRecords(inside.summary)).toBe(1)
    expect(state.narrowCalls).toHaveLength(2)
    await service.drain()
  })

  it('grows to 90d with one complete pass that commits every shard and clears the overlay', async () => {
    const { userData, options } = await fixture()
    const { state, reader } = makeReader()
    state.records = () => [
      record('early', Date.parse('2026-09-01T11:00:00Z')),
      record('fresh', Date.parse('2026-11-22T11:00:00Z')),
    ]
    const service = createUsageService({ ...options, openCodeReader: reader })

    await service.getSummaryPanel(sevenDayQuery, { refresh: true, twoPhase: true })
    expect(openCodeRecords((await service.getSummaryPanel(sevenDayQuery)).summary)).toBe(1)

    const wide = await service.getSummaryPanel(wideQuery)
    expect(wide.refreshId).toBeUndefined()
    // One complete retained-window scan, never a narrow one for the 90d view.
    expect(state.fullCalls).toHaveLength(1)
    expect(openCodeRecords(wide.summary)).toBe(2)

    // The complete pass committed the real snapshot and the OpenCode shard.
    await service.drain()
    expect(await shardRecords(userData, 'opencode')).toHaveLength(2)

    // The overlay is gone: the complete snapshot answers a later 90d view
    // without another scan, even though it is wider than the old 7d view.
    const wideAgain = await service.getSummaryPanel(wideQuery)
    expect(openCodeRecords(wideAgain.summary)).toBe(2)
    expect(state.narrowCalls).toHaveLength(1)
    expect(state.fullCalls).toHaveLength(1)
    await service.drain()
  })

  it('keeps the OpenCode 92-day shard while the other providers persist their shards', async () => {
    const { home, userData, options } = await fixture()
    const claudeDir = await addClaudeAccount(
      userData, home, claudeLine('a', Date.parse('2026-11-22T10:00:00Z'))
    )
    const old = record('old', Date.parse('2026-09-01T11:00:00Z'))
    const fresh = record('fresh', Date.parse('2026-11-22T11:00:00Z'))
    const seedReader = makeReader()
    seedReader.state.records = () => [old, fresh]
    const seed = createUsageService({ ...options, openCodeReader: seedReader.reader })
    await seed.getSummary(wideQuery, true)
    await seed.drain()

    const shardPath = join(userData, 'scan-cache-opencode.json')
    const before = await readFile(shardPath, 'utf8')
    expect(await shardRecords(userData, 'opencode')).toHaveLength(2)
    writes.providers.length = 0

    // A changed OpenCode database and a new Claude line: only the window is read
    // from OpenCode, while Claude accumulates its new transcript line.
    await writeFile(join(home, 'opencode-data', 'opencode.db'), 'sqlite-placeholder-changed')
    await writeFile(
      join(claudeDir, 'projects', 'session.jsonl'),
      claudeLine('a', Date.parse('2026-11-22T10:00:00Z')) + claudeLine('b', Date.parse('2026-11-23T10:00:00Z'))
    )
    const { state, reader } = makeReader()
    state.records = () => [old, fresh]
    const service = createUsageService({ ...options, openCodeReader: reader })

    const result = await service.getSummaryPanel(narrowQuery, { refresh: true, twoPhase: true })
    expect(result.refreshId).toBeUndefined()
    expect(state.narrowCalls).toHaveLength(1)
    expect(state.fullCalls).toHaveLength(0)
    expect(openCodeRecords(result.summary)).toBe(1)
    await service.drain()

    // OpenCode's shard is byte-identical: the disk still holds the full 92 days.
    expect(await readFile(shardPath, 'utf8')).toBe(before)
    expect(writes.providers).toContain('claude')
    expect(writes.providers).not.toContain('opencode')
    expect(await shardRecords(userData, 'claude')).toHaveLength(2)

    // A cold worker only reads the shard: both 92-day OpenCode rows survive.
    const cold = createUsageService({ ...options, openCodeReader: makeReader().reader })
    const detail = await cold.getSummary(wideQuery)
    expect(openCodeRecords(detail)).toBe(2)
    await cold.drain()
  })

  it('merges the 92-day OpenCode inventory with the models of the narrow window', async () => {
    const { home, userData, options } = await fixture()
    const seedReader = makeReader()
    seedReader.state.records = () => [
      record('old', Date.parse('2026-09-01T11:00:00Z'), 'opencode/zzz-old-model'),
    ]
    const seed = createUsageService({ ...options, openCodeReader: seedReader.reader })
    await seed.getSummary(wideQuery, true)
    await seed.drain()

    await writeFile(join(home, 'opencode-data', 'opencode.db'), 'sqlite-placeholder-new-model')
    const { state, reader } = makeReader()
    state.records = () => [
      record('new', Date.parse('2026-11-23T11:00:00Z'), 'opencode/zzz-new-model'),
    ]
    const service = createUsageService({ ...options, openCodeReader: reader })
    const result = await service.getSummaryPanel(sevenDayQuery, { refresh: true, twoPhase: true })
    expect(state.narrowCalls).toHaveLength(1)

    const seen = result.summary.seenModels ?? []
    // The old 92-day model never disappears from the pricing suggestions.
    expect(seen.some(model => model.includes('zzz-old-model'))).toBe(true)
    // The narrow window's new model is discovered at once.
    expect(seen.some(model => model.includes('zzz-new-model'))).toBe(true)
    const unpriced = result.summary.unpricedModels ?? []
    expect(unpriced.some(model => model.includes('zzz-old-model'))).toBe(true)
    expect(unpriced.some(model => model.includes('zzz-new-model'))).toBe(true)
    await service.drain()
  })

  it('starts a cold panel mount that asks for twoPhase without a refresh flag', async () => {
    const { options } = await fixture()
    const { state, reader } = makeReader()
    state.records = () => [record('fresh', Date.parse('2026-11-22T11:00:00Z'))]
    const service = createUsageService({ ...options, openCodeReader: reader })

    // The renderer mounts with `refresh: false` and expects the first frame to
    // establish its range instead of showing an empty disk cache forever.
    const result = await service.getSummaryPanel(narrowQuery, { refresh: false, twoPhase: true })
    expect(result.refreshId).toBeUndefined()
    expect(state.narrowCalls).toHaveLength(1)
    expect(state.narrowCalls[0].windowStartMs).toBe(Date.parse('2026-10-25T00:00:00Z'))
    expect(state.fullCalls).toHaveLength(0)
    expect(openCodeRecords(result.summary)).toBe(1)
    await service.drain()
  })

  it('scans a cold panel mount that asks for a full pass without a refresh flag', async () => {
    const { options } = await fixture()
    // A persisted shard makes a disk-only answer tempting, but a cold panel
    // must still establish its exact range.
    const warm = makeReader()
    warm.state.records = () => [record('old', Date.parse('2026-09-01T11:00:00Z'))]
    const seed = createUsageService({ ...options, openCodeReader: warm.reader })
    await seed.getSummary(narrowQuery, true)
    await seed.drain()
    // Change the database so reusing the persisted shard is not valid: the
    // panel must read again rather than answer from disk.
    await writeFile(join(options.home!, 'opencode-data', 'opencode.db'), 'sqlite-placeholder-cold')

    const { state, reader } = makeReader()
    state.records = () => [
      record('old', Date.parse('2026-09-01T11:00:00Z')),
      record('fresh', Date.parse('2026-11-22T11:00:00Z')),
    ]
    const cold = createUsageService({ ...options, openCodeReader: reader })
    const result = await cold.getSummaryPanel(wideQuery, { refresh: false, twoPhase: false })
    expect(result.refreshId).toBeUndefined()
    expect(state.narrowCalls).toHaveLength(0)
    expect(state.fullCalls).toHaveLength(1)
    expect(openCodeRecords(result.summary)).toBe(2)
    await cold.drain()

    // Default `twoPhase` (no options) still follows the range: a cold narrow
    // mount establishes one window pass instead of a 92-day scan.
    await writeFile(join(options.home!, 'opencode-data', 'opencode.db'), 'sqlite-placeholder-plain')
    const { state: plainState, reader: plainReader } = makeReader()
    plainState.records = () => [record('fresh', Date.parse('2026-11-22T11:00:00Z'))]
    const plain = createUsageService({ ...options, openCodeReader: plainReader })
    const plainResult = await plain.getSummaryPanel(narrowQuery)
    expect(plainState.narrowCalls).toHaveLength(1)
    expect(plainState.fullCalls).toHaveLength(0)
    expect(openCodeRecords(plainResult.summary)).toBe(1)
    await plain.drain()
  })

  it('answers legacy detail from the complete snapshot while a narrow scan is held', async () => {
    const { options } = await fixture()
    const { state, reader } = makeReader()
    state.records = () => [
      record('a', Date.parse('2026-09-01T11:00:00Z')),
      record('b', Date.parse('2026-11-22T11:00:00Z')),
    ]
    const service = createUsageService({ ...options, openCodeReader: reader })
    expect(openCodeRecords(await service.getSummary(wideQuery, true))).toBe(2)
    // Keep the same live reader: a drain would recycle the injected instance.

    await writeFile(join(options.home!, 'opencode-data', 'opencode.db'), 'sqlite-placeholder-held')
    const parked = gate()
    state.gate = undefined
    state.narrowGate = parked
    const pending = service.getSummaryPanel(narrowQuery, { refresh: true, twoPhase: true })
    await waitFor(() => state.narrowCalls.length === 1 ? true : undefined, 'the held narrow read')

    // The narrow overlay cannot answer this wider detail; the complete snapshot
    // must, without waiting for the parked narrow pass.
    const detail = await Promise.race([
      service.getSummary(wideQuery),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('detail waited for the narrow read')), 1_000)),
    ])
    expect(openCodeRecords(detail)).toBe(2)

    parked.release()
    const result = await pending
    expect(result.refreshId).toBeUndefined()
    expect(openCodeRecords(result.summary)).toBe(1)
    await service.drain()
  })

  it('runs one complete pass for 90d even when the caller asks for twoPhase', async () => {
    const { options } = await fixture()
    const { state, reader } = makeReader()
    state.records = () => [
      record('early', Date.parse('2026-09-01T11:00:00Z')),
      record('late', Date.parse('2026-11-22T11:00:00Z')),
    ]
    const service = createUsageService({ ...options, openCodeReader: reader })
    const result = await service.getSummaryPanel(wideQuery, { refresh: true, twoPhase: true })
    // No overlay, no refresh id: one complete 92-day pass.
    expect(result.refreshId).toBeUndefined()
    expect(state.narrowCalls).toHaveLength(0)
    expect(state.fullCalls).toHaveLength(1)
    expect(openCodeRecords(result.summary)).toBe(2)
    await service.drain()
  })

  it('does not publish a foreground measured under a superseded config', async () => {
    const { home, options } = await fixture()
    const { state, reader } = makeReader()
    const old = record('old', Date.parse('2026-11-22T11:00:00Z'), 'opencode/old-model')
    const replacement = record('new', Date.parse('2026-11-22T11:01:00Z'), 'opencode/new-model')
    state.records = (file) => file.includes('opencode-data') ? [old] : [replacement]
    const narrow = gate()
    state.narrowGate = narrow
    const service = createUsageService({ ...options, openCodeReader: reader })

    const pending = service.getSummaryPanel(narrowQuery, { refresh: true, twoPhase: true })
    await waitFor(() => state.narrowCalls.length === 1 ? true : undefined, 'the first narrow read')

    // Invalidate the account and move the provider while the scan is held.
    const movedDir = join(home, 'opencode-replacement')
    await mkdir(movedDir, { recursive: true })
    await writeFile(join(movedDir, 'opencode.db'), 'sqlite-placeholder-b')
    const config = await readConfig(options.userData)
    config.accounts = [{ id: 'opencode-new', provider: 'opencode', displayName: 'OpenCode', dataDir: movedDir }]
    await writeConfig(options.userData, config)

    narrow.release()
    const first = await pending
    expect(first.refreshId).toBeUndefined()
    // The stale pass was thrown away and the window rebuilt under B.
    expect(state.narrowCalls).toHaveLength(2)
    expect(state.fullCalls).toHaveLength(0)
    expect(openCodeRecords(first.summary)).toBe(1)
    // The narrow path never writes the OpenCode shard at all.
    await service.drain()
    await expect(readFile(join(options.userData, 'scan-cache-opencode.json'), 'utf8')).rejects.toThrow()
  })

  it('keeps the previous entries when the reader crashes and rebuilds on the next change', async () => {
    const { options } = await fixture()
    const seed = makeReader()
    seed.state.records = () => [
      record('kept-a', Date.parse('2026-09-01T11:00:00Z')),
      record('kept-b', Date.parse('2026-11-22T11:00:00Z')),
    ]
    const accepted = createUsageService({ ...options, openCodeReader: seed.reader })
    await accepted.getSummary(wideQuery, true)
    await accepted.drain()

    const crashedReader = makeReader()
    crashedReader.state.records = () => { throw new Error('reader crashed') }
    const crashed = createUsageService({ ...options, openCodeReader: crashedReader.reader })
    // A changed file forces the read that then fails; the previous entry stays.
    await writeFile(join(options.home!, 'opencode-data', 'opencode.db'), 'sqlite-placeholder-crashed')
    const retained = await crashed.getSummary(wideQuery, true)
    expect(openCodeRecords(retained)).toBe(2)
    expect(retained.sources.find(source => source.provider === 'opencode')?.status).toBe('partial')
    await crashed.drain()

    // The next changed database rebuilds through a fresh reader instance.
    await writeFile(join(options.home!, 'opencode-data', 'opencode.db'), 'sqlite-placeholder-grown')
    const recovered = makeReader()
    recovered.state.records = () => [
      record('kept-a', Date.parse('2026-09-01T11:00:00Z')),
      record('kept-b', Date.parse('2026-11-22T11:00:00Z')),
      record('new-c', Date.parse('2026-11-23T11:00:00Z')),
    ]
    const service = createUsageService({ ...options, openCodeReader: recovered.reader })
    const rebuilt = await service.getSummary(wideQuery, true)
    expect(openCodeRecords(rebuilt)).toBe(3)
    expect(rebuilt.sources.find(source => source.provider === 'opencode')?.status).toBe('ok')
    await service.drain()
  })

  it('refreshes OpenCode inside the live overlay without touching the shard', async () => {
    const { home, userData, options } = await fixture()
    const { state, reader } = makeReader()
    let records = [record('a', Date.parse('2026-11-22T11:00:00Z'))]
    state.records = () => records
    const service = createUsageService({ ...options, openCodeReader: reader })

    const first = await service.getSummaryPanel(sevenDayQuery, { refresh: true, twoPhase: true })
    expect(openCodeRecords(first.summary)).toBe(1)

    // A changed DB plus a new model inside the window.
    await writeFile(join(home, 'opencode-data', 'opencode.db'), 'sqlite-placeholder-provider')
    records = [
      record('a', Date.parse('2026-11-22T11:00:00Z')),
      record('b', Date.parse('2026-11-23T11:00:00Z')),
    ]
    const refreshed = await service.getSummaryPanel(sevenDayQuery, {
      refresh: true, refreshProvider: 'opencode', twoPhase: true,
    })
    expect(refreshed.refreshId).toBeUndefined()
    expect(state.narrowCalls).toHaveLength(2)
    expect(openCodeRecords(refreshed.summary)).toBe(2)

    // The overlay answers the same window without another read.
    const follow = await service.getSummaryPanel(sevenDayQuery)
    expect(openCodeRecords(follow.summary)).toBe(2)
    expect(state.narrowCalls).toHaveLength(2)
    // The provider refresh never commits the OpenCode shard.
    await service.drain()
    await expect(readFile(join(userData, 'scan-cache-opencode.json'), 'utf8')).rejects.toThrow()
  })

  it('narrows the foreground after a window-only OpenCode refresh so a wider range rescans', async () => {
    const { home, userData, options } = await fixture()
    const { state, reader } = makeReader()
    const older = record('older', Date.parse('2026-10-27T11:00:00Z'))
    const recent = record('recent', Date.parse('2026-11-22T11:00:00Z'))
    // A real narrow read only returns rows from its window onwards.
    state.records = (_file, windowStartMs) =>
      [older, recent].filter(row => windowStartMs === undefined || row.timestampMs >= windowStartMs)
    const service = createUsageService({ ...options, openCodeReader: reader })

    const wide = await service.getSummaryPanel(thirtyDayQuery, { refresh: true, twoPhase: true })
    expect(state.narrowCalls).toHaveLength(1)
    expect(state.narrowCalls[0].windowStartMs).toBe(Date.parse('2026-10-26T00:00:00Z'))
    expect(openCodeRecords(wide.summary)).toBe(2)

    // A 7d model-detail refresh re-reads only the 7d window into the same overlay.
    await writeFile(join(home, 'opencode-data', 'opencode.db'), 'sqlite-placeholder-narrowed')
    const refreshed = await service.getSummaryPanel(sevenDayQuery, {
      refresh: true, refreshProvider: 'opencode', twoPhase: true,
    })
    expect(state.narrowCalls).toHaveLength(2)
    expect(state.narrowCalls[1].windowStartMs).toBe(Date.parse('2026-11-18T00:00:00Z'))
    expect(openCodeRecords(refreshed.summary)).toBe(1)

    // The refreshed overlay no longer owns day 8–30, so 30d must rescan that range
    // instead of answering from an OpenCode set that only covers 7 days.
    const again = await service.getSummaryPanel(thirtyDayQuery)
    expect(state.narrowCalls).toHaveLength(3)
    expect(state.narrowCalls[2].windowStartMs).toBe(Date.parse('2026-10-26T00:00:00Z'))
    expect(openCodeRecords(again.summary)).toBe(2)
    await service.drain()
    await expect(readFile(join(userData, 'scan-cache-opencode.json'), 'utf8')).rejects.toThrow()
  })

  it('refreshes another provider into the overlay and commits its shard', async () => {
    const { home, userData, options } = await fixture()
    const claudeDir = await addClaudeAccount(
      userData, home, claudeLine('a', Date.parse('2026-11-22T10:00:00Z'))
    )
    const { state, reader } = makeReader()
    state.records = () => [record('fresh', Date.parse('2026-11-22T11:00:00Z'))]
    const service = createUsageService({ ...options, openCodeReader: reader })

    const first = await service.getSummaryPanel(narrowQuery, { refresh: true, twoPhase: true })
    expect(claudeRecords(first.summary)).toBe(1)

    await writeFile(
      join(claudeDir, 'projects', 'session.jsonl'),
      claudeLine('a', Date.parse('2026-11-22T10:00:00Z')) + claudeLine('b', Date.parse('2026-11-23T10:00:00Z'))
    )
    writes.providers.length = 0
    const refreshed = await service.getSummaryPanel(narrowQuery, {
      refresh: true, refreshProvider: 'claude', twoPhase: true,
    })
    expect(claudeRecords(refreshed.summary)).toBe(2)
    // No new OpenCode window read: only the requested provider scanned.
    expect(state.narrowCalls).toHaveLength(1)

    // The overlay is updated: a non-refresh read sees the new Claude row at once.
    const follow = await service.getSummaryPanel(narrowQuery)
    expect(claudeRecords(follow.summary)).toBe(2)
    expect(state.narrowCalls).toHaveLength(1)
    await service.drain()
    expect(await shardRecords(userData, 'claude')).toHaveLength(2)
    expect(writes.providers).not.toContain('opencode')
  })

  it('answers a wider window read from a 7d OpenCode narrow refresh without breaking the 24h overlay', async () => {
    const { home, options } = await fixture()
    const { state, reader } = makeReader()
    const records = [
      record('day', Date.parse('2026-11-23T12:00:00Z')),
      record('week', Date.parse('2026-11-19T12:00:00Z')),
    ]
    // A real narrow read returns only rows from its own window onwards.
    state.records = (_file, windowStartMs) =>
      records.filter(row => windowStartMs === undefined || row.timestampMs >= windowStartMs)
    const service = createUsageService({ ...options, openCodeReader: reader })

    // The main panel stops on 24h: the overlay covers only 2026-11-23.
    const day = await service.getSummaryPanel(dayQuery, { refresh: true, twoPhase: true })
    expect(state.narrowCalls).toHaveLength(1)
    expect(openCodeRecords(day.summary)).toBe(1)

    // A 7d model-detail refresh re-reads seven days into the same overlay.
    await writeFile(join(home, 'opencode-data', 'opencode.db'), 'sqlite-placeholder-week')
    const seven = await service.getSummaryPanel(sevenDayQuery, {
      refresh: true, refreshProvider: 'opencode', twoPhase: true,
    })
    expect(state.narrowCalls).toHaveLength(2)
    expect(state.narrowCalls[1].windowStartMs).toBe(Date.parse('2026-11-18T00:00:00Z'))
    expect(openCodeRecords(seven.summary)).toBe(2)

    // The 24h overlay keeps answering its own window from the refreshed rows.
    const dayAgain = await service.getSummaryPanel(dayQuery)
    expect(openCodeRecords(dayAgain.summary)).toBe(1)
    expect(state.narrowCalls).toHaveLength(2)

    // A wider exact-window read (the local ledger hourly read) still sees the
    // complete 7d OpenCode data, not the 24h overlay's narrower slice.
    const windowed = await service.getSummary({
      sinceDay: '2026-11-18', untilDay: '2026-11-24', timeZone: 'UTC', resolution: 'hour' as const,
      sinceTime: '2026-11-18T00:00:00.000Z', untilTime: '2026-11-24T00:00:00.000Z',
    }, false, 'opencode')
    expect(openCodeRecords(windowed)).toBe(2)
    expect(state.narrowCalls).toHaveLength(2)
    await service.drain()
    // Still memory-only: the narrow passes never wrote the OpenCode shard.
    await expect(readFile(join(options.userData, 'scan-cache-opencode.json'), 'utf8')).rejects.toThrow()
  })

  it('keeps the inventory memo when a provider refresh changes no records', async () => {
    const { home, options } = await fixture()
    await addClaudeAccount(
      options.userData, home, claudeLine('a', Date.parse('2026-11-22T10:00:00Z'))
    )
    const { state, reader } = makeReader()
    state.records = () => [record('fresh', Date.parse('2026-11-22T11:00:00Z'))]
    const service = createUsageService({ ...options, openCodeReader: reader })

    const first = await service.getSummaryPanel(sevenDayQuery, { refresh: true, twoPhase: true })
    expect(claudeRecords(first.summary)).toBe(1)

    // Two no-change Claude refreshes: the view array is reused, so the summary
    // and inventory memos must keep their cached arrays instead of recomputing.
    const refreshed = await service.getSummaryPanel(sevenDayQuery, {
      refresh: true, refreshProvider: 'claude', twoPhase: true,
    })
    expect(claudeRecords(refreshed.summary)).toBe(1)
    const repeated = await service.getSummaryPanel(sevenDayQuery, {
      refresh: true, refreshProvider: 'claude', twoPhase: true,
    })
    expect(claudeRecords(repeated.summary)).toBe(1)
    expect(repeated.summary.seenModels).toBe(refreshed.summary.seenModels)
    expect(repeated.summary.seenModelTokens).toBe(refreshed.summary.seenModelTokens)
    await service.drain()
  })

  it('anchors a DST day window at the exact local midnight', async () => {
    const { options } = await fixture()
    const { state, reader } = makeReader()
    state.records = () => [record('dst', Date.parse('2026-11-01T12:00:00Z'))]
    const service = createUsageService({ ...options, openCodeReader: reader })
    const query = { sinceDay: '2026-11-01', untilDay: '2026-11-01', timeZone: 'America/New_York' }
    const result = await service.getSummaryPanel(query, { refresh: true, twoPhase: true })
    // 2026-11-01 is the US fall-back day: local midnight is 04:00Z, not the
    // 05:00Z the next day starts at.
    expect(state.narrowCalls[0].windowStartMs).toBe(Date.parse('2026-11-01T04:00:00.000Z'))
    expect(openCodeRecords(result.summary)).toBe(1)
    await service.drain()
  })

  it('anchors a 24h foreground at the exact query time, not a calendar guess', async () => {
    const { options } = await fixture()
    const { state, reader } = makeReader()
    state.records = () => [record('fresh', Date.parse('2026-11-23T12:00:00Z'))]
    const service = createUsageService({ ...options, openCodeReader: reader })
    const query = {
      sinceDay: '2026-11-23',
      untilDay: '2026-11-24',
      timeZone: 'UTC',
      resolution: 'hour' as const,
      sinceTime: '2026-11-23T09:00:00.000Z',
      untilTime: '2026-11-24T09:00:00.000Z',
    }
    const result = await service.getSummaryPanel(query, { refresh: true, twoPhase: true })
    expect(state.narrowCalls[0].windowStartMs).toBe(Date.parse('2026-11-23T09:00:00.000Z'))
    expect(result.refreshId).toBeUndefined()
    await service.drain()
  })

  it('a narrow pass never commits the accepted 92-day OpenCode shard', async () => {
    const { userData, options } = await fixture()
    const seed = makeReader()
    seed.state.records = () => [
      record('kept-a', Date.parse('2026-09-01T11:00:00Z')),
      record('kept-b', Date.parse('2026-11-22T11:00:00Z')),
    ]
    const accepted = createUsageService({ ...options, openCodeReader: seed.reader })
    await accepted.getSummary(wideQuery, true)
    await accepted.drain()
    const shardPath = join(userData, 'scan-cache-opencode.json')
    const before = await readFile(shardPath, 'utf8')

    // A narrow pass reads only the window and is never allowed to commit it.
    const { state, reader } = makeReader()
    state.records = () => [record('narrow-only', Date.parse('2026-11-22T11:00:00Z'))]
    const service = createUsageService({ ...options, openCodeReader: reader })
    const first = await service.getSummaryPanel(narrowQuery, { refresh: true, twoPhase: true })
    expect(first.refreshId).toBeUndefined()
    await new Promise(resolveWait => setTimeout(resolveWait, 40))

    expect(await readFile(shardPath, 'utf8')).toBe(before)
    const held = [...(await readScanCache(userData)).values()]
      .filter(entry => entry.provider === 'opencode')
      .flatMap(entry => entry.records)
    expect(held).toHaveLength(2)
    await service.drain()
  })
})

describe('warmup without a scan', { timeout: 20_000 }, () => {
  it('preloads caches and pricing but starts no 92-day pass', async () => {
    const { userData, options } = await fixture()
    const { state, reader } = makeReader()
    state.records = () => [record('fresh', Date.parse('2026-11-22T11:00:00Z'))]
    const service = createUsageService({ ...options, openCodeReader: reader })

    await service.warmup()
    expect(state.narrowCalls).toHaveLength(0)
    expect(state.fullCalls).toHaveLength(0)
    await expect(readFile(join(userData, 'scan-cache-opencode.json'), 'utf8')).rejects.toThrow()

    const summary = await service.getSummaryPanel(narrowQuery, { refresh: true, twoPhase: true })
    // The first real request still establishes the data in one window pass.
    expect(openCodeRecords(summary.summary)).toBe(1)
    expect(summary.refreshId).toBeUndefined()
    expect(state.narrowCalls).toHaveLength(1)
    expect(state.fullCalls).toHaveLength(0)
    await service.drain()
  })
})
