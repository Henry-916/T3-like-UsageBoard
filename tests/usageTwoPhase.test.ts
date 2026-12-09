import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readConfig, writeConfig } from '../src/main/configStore'
import { resetModelsDevState } from '../src/main/usage/modelsDev'
import { OPENCODE_READER_VERSION } from '../src/main/usage/readerContract'
import { readScanCache } from '../src/main/usage/scanCache'
import { createUsageService } from '../src/main/usage/service'
import type { OpenCodeWindowReader } from '../src/main/usage/service'
import { EMPTY_TOTALS, type UsageRecord } from '../src/shared/types'

/**
 * SPEC 022 §2: the unified two-phase refresh. Phase 1 answers a narrow window
 * from staged in-memory data (never disk); phase 2 completes the 92-day pass
 * and its acceptance is guarded against a stale account/path configuration.
 */

/**
 * Shard-write seam: parks or fails one write so settlement can be observed
 * without touching the real serialized writer's timing.
 */
const writes = vi.hoisted(() => ({
  calls: 0,
  hold: undefined as Promise<void> | undefined,
  failNext: 0,
}))

vi.mock('../src/main/usage/scanCache', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/usage/scanCache')>()
  return {
    ...actual,
    async writeProviderScanCache(...args: Parameters<typeof actual.writeProviderScanCache>) {
      writes.calls++
      const hold = writes.hold
      if (hold) await hold
      if (writes.failNext > 0) {
        writes.failNext--
        throw new Error('disk full')
      }
      return actual.writeProviderScanCache(...args)
    },
  }
})

const DAY = 86_400_000
const NOW = Date.parse('2026-11-24T00:00:00Z')
const bundledSnapshot = resolve('resources/models-dev-snapshot.json')
const narrowQuery = { sinceDay: '2026-10-25', untilDay: '2026-11-24', timeZone: 'UTC' }

interface Gate {
  wait: Promise<void>
  release: () => void
}

function gate(): Gate {
  let release: () => void = () => undefined
  const wait = new Promise<void>((resolveWait) => { release = resolveWait })
  return { wait, release }
}

/** A deterministic reader seam that records every call and can park one full read. */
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
  writes.hold = undefined
  writes.failNext = 0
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
  const home = await mkdtemp(join(tmpdir(), 'usage-two-phase-'))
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

/** Real SQLite fixture with the live schema shape the OpenCode reader expects. */
async function seedDatabase(dir: string, rows: { id: string; timestamp: number }[]): Promise<void> {
  await mkdir(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, 'opencode.db'))
  try {
    db.exec(`
      CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER, data TEXT NOT NULL);
      CREATE INDEX message_time_created_idx ON message(time_created);
    `)
    const insert = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)')
    for (const { id, timestamp } of rows) {
      insert.run(id, 'session', timestamp, JSON.stringify({
        role: 'assistant', model: { modelID: 'gpt-5.6-sol', providerID: 'opencode' }, cost: 0.1,
        tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: timestamp },
      }))
    }
  } finally {
    db.close()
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

describe('two-phase windowed refresh', { timeout: 20_000 }, () => {
  it('answers a narrow refresh from phase 1, joins repeat requests, then persists the full window', async () => {
    const { userData, options } = await fixture()
    const { state, reader } = makeReader()
    const old = record('old', Date.parse('2026-10-24T11:00:00Z'))
    const fresh = record('fresh', Date.parse('2026-11-22T11:00:00Z'))
    state.records = () => [old, fresh]
    const parked = gate()
    state.gate = parked
    const service = createUsageService({ ...options, openCodeReader: reader })

    const first = await service.getSummaryPanel(narrowQuery, { refresh: true, twoPhase: true })
    expect(first.refreshId).toMatch(/^0:\d+$/)
    // The foreground view replaced the DB slice with its in-window records only.
    expect(state.narrowCalls).toHaveLength(1)
    expect(state.narrowCalls[0].windowStartMs).toBe(Date.parse('2026-10-25T00:00:00Z'))
    expect(openCodeRecords(first.summary)).toBe(1)
    // Phase 1 never commits: nothing is dirty and therefore nothing is written.
    await new Promise(resolveWait => setTimeout(resolveWait, 40))
    await expect(readFile(join(userData, 'scan-cache-opencode.json'), 'utf8')).rejects.toThrow()

    // A repeat narrow refresh joins phase 1 instead of starting another pass.
    const joined = await service.getSummaryPanel(narrowQuery, { refresh: true, twoPhase: true })
    expect(joined.refreshId).toBe(first.refreshId)
    expect(state.narrowCalls).toHaveLength(1)

    // A non-refresh detail inside the foreground keeps following the task.
    const detail = await service.getSummaryPanel(narrowQuery)
    expect(detail.refreshId).toBe(first.refreshId)
    expect(openCodeRecords(detail.summary)).toBe(1)

    // A provider refresh while the global task runs joins it: no second read.
    const providerJoin = await service.getSummaryPanel(narrowQuery, { refresh: true, refreshProvider: 'opencode' })
    expect(providerJoin.refreshId).toBe(first.refreshId)
    expect(state.narrowCalls).toHaveLength(1)

    // Both coverage bounds reject a foreground answer: an earlier start and a
    // start after the scanned coverage wait for the complete pass.
    let earlierResolved = false
    let futureResolved = false
    const earlier = service.getSummaryPanel({ sinceDay: '2026-10-20', untilDay: '2026-11-24', timeZone: 'UTC' })
      .then(result => { earlierResolved = true; return result })
    const future = service.getSummaryPanel({ sinceDay: '2027-01-01', untilDay: '2027-01-01', timeZone: 'UTC' })
      .then(result => { futureResolved = true; return result })
    await new Promise(resolveWait => setTimeout(resolveWait, 40))
    expect(earlierResolved).toBe(false)
    expect(futureResolved).toBe(false)

    // A 90d request during the background pass waits for it, never a second scan.
    const wideQuery = { sinceDay: '2026-08-26', untilDay: '2026-11-24', timeZone: 'UTC' }
    const wide = service.getSummaryPanel(wideQuery, { refresh: true, twoPhase: true })
    await waitFor(() => state.fullCalls.length ? true : undefined, 'the background full read')

    // An unknown or older-generation refresh id settles instead of hanging.
    await expect(service.awaitUsageRefresh('99:1')).resolves.toBeUndefined()

    parked.release()
    await service.awaitUsageRefresh(first.refreshId!)
    expect(state.fullCalls).toHaveLength(1)
    expect(openCodeRecords((await wide).summary)).toBe(2)
    expect(openCodeRecords((await earlier).summary)).toBe(2)
    expect(openCodeRecords((await future).summary)).toBe(0)

    // After settlement the full 92-day slice is on disk, not the narrow one.
    await service.drain()
    expect(await shardRecords(userData, 'opencode')).toHaveLength(2)
    expect(state.terminated).toBe(1)
  })

  it('answers a wider panel at the memory commit while the shard write is still held', async () => {
    const { userData, options } = await fixture()
    const { state, reader } = makeReader()
    state.records = () => [
      record('old', Date.parse('2026-10-01T11:00:00Z')),
      record('fresh', Date.parse('2026-11-22T11:00:00Z')),
    ]
    const parked = gate()
    writes.hold = parked.wait
    const service = createUsageService({ ...options, openCodeReader: reader })

    const first = await service.getSummaryPanel(narrowQuery, { refresh: true, twoPhase: true })
    expect(first.refreshId).toBeDefined()
    await waitFor(() => writes.calls > 0 ? true : undefined, 'the held shard write')

    // The background commit is already in memory: a 90d panel must not wait
    // for the shard write that `awaitUsageRefresh` is responsible for.
    const wideQuery = { sinceDay: '2026-08-26', untilDay: '2026-11-24', timeZone: 'UTC' }
    const wide = await service.getSummaryPanel(wideQuery, { refresh: true, twoPhase: false })
    expect(openCodeRecords(wide.summary)).toBe(2)

    let settled = false
    const settlement = service.awaitUsageRefresh(first.refreshId!).then(() => { settled = true })
    await new Promise(resolveWait => setTimeout(resolveWait, 40))
    expect(settled).toBe(false)

    parked.release()
    writes.hold = undefined
    await settlement
    await service.drain()
    expect(await shardRecords(userData, 'opencode')).toHaveLength(2)
  })

  it('settles the refresh when this round shard write fails', async () => {
    const { options } = await fixture()
    const { state, reader } = makeReader()
    state.records = () => [record('fresh', Date.parse('2026-11-22T11:00:00Z'))]
    writes.failNext = 1
    const service = createUsageService({ ...options, openCodeReader: reader })

    const first = await service.getSummaryPanel(narrowQuery, { refresh: true, twoPhase: true })
    await expect(service.awaitUsageRefresh(first.refreshId!)).resolves.toBeUndefined()
    // The failed shard stays dirty; an explicit drain retries it exactly once.
    await service.drain()
    expect(writes.calls).toBeGreaterThan(1)
  })

  it('cold legacy detail reads the accepted shard without opening the reader', async () => {
    const { options } = await fixture()
    const { state, reader } = makeReader()
    state.records = () => [
      record('old', Date.parse('2026-10-01T11:00:00Z')),
      record('fresh', Date.parse('2026-11-22T11:00:00Z')),
    ]
    const service = createUsageService({ ...options, openCodeReader: reader })
    const first = await service.getSummaryPanel(narrowQuery, { refresh: true, twoPhase: true })
    await service.awaitUsageRefresh(first.refreshId!)
    await service.drain()

    const cold = makeReader()
    const detailService = createUsageService({ ...options, openCodeReader: cold.reader })
    // Legacy detail (`getSummary`) never scans; the panel mount below does.
    const detail = await detailService.getSummary(narrowQuery)
    expect(openCodeRecords(detail)).toBe(1)
    expect(cold.state.narrowCalls).toHaveLength(0)
    expect(cold.state.fullCalls).toHaveLength(0)
    await detailService.drain()
  })

  it('starts a cold panel mount that asks for twoPhase without a refresh flag', async () => {
    const { options } = await fixture()
    const { state, reader } = makeReader()
    state.records = () => [record('fresh', Date.parse('2026-11-22T11:00:00Z'))]
    const service = createUsageService({ ...options, openCodeReader: reader })

    // The renderer mounts with `refresh: false` and expects the first frame to
    // establish its range instead of showing an empty disk cache forever.
    const result = await service.getSummaryPanel(narrowQuery, { refresh: false, twoPhase: true })
    expect(result.refreshId).toMatch(/^0:\d+$/)
    expect(state.narrowCalls).toHaveLength(1)
    expect(state.narrowCalls[0].windowStartMs).toBe(Date.parse('2026-10-25T00:00:00Z'))
    expect(openCodeRecords(result.summary)).toBe(1)

    await service.awaitUsageRefresh(result.refreshId!)
    expect(state.fullCalls).toHaveLength(1)
    await service.drain()
  })

  it('scans a cold panel mount that asks for a full pass without a refresh flag', async () => {
    const { options } = await fixture()
    const wideQuery = { sinceDay: '2026-08-26', untilDay: '2026-11-24', timeZone: 'UTC' }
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

    // Default `twoPhase` (no options) is the same one-pass refresh.
    await writeFile(join(options.home!, 'opencode-data', 'opencode.db'), 'sqlite-placeholder-plain')
    const { state: plainState, reader: plainReader } = makeReader()
    plainState.records = () => [record('fresh', Date.parse('2026-11-22T11:00:00Z'))]
    const plain = createUsageService({ ...options, openCodeReader: plainReader })
    const plainResult = await plain.getSummaryPanel(narrowQuery)
    expect(plainState.narrowCalls).toHaveLength(0)
    expect(plainState.fullCalls).toHaveLength(1)
    expect(openCodeRecords(plainResult.summary)).toBe(1)
    await plain.drain()
  })

  it('serves a panel inside the initiating coverage end and holds a range past it', async () => {
    const { options } = await fixture()
    const { state, reader } = makeReader()
    state.records = () => [
      record('a', Date.parse('2026-10-30T11:00:00Z')),
      record('b', Date.parse('2026-11-22T11:00:00Z')),
    ]
    const parked = gate()
    state.gate = parked
    const service = createUsageService({ ...options, openCodeReader: reader })
    // The initiating window ends at 11-24T00:00Z (exclusive): that is coverage.
    const initiator = { sinceDay: '2026-10-24', untilDay: '2026-11-23', timeZone: 'UTC' }
    const first = await service.getSummaryPanel(initiator, { refresh: true, twoPhase: true })
    expect(first.refreshId).toBeDefined()

    // A later-shifted start with the same exclusive end is inside coverage.
    const shifted = await service.getSummaryPanel(
      { sinceDay: '2026-10-28', untilDay: '2026-11-23', timeZone: 'UTC' }
    )
    expect(openCodeRecords(shifted.summary)).toBe(2)

    // One day past the coverage end may not borrow the overlay: it waits for
    // the complete pass instead of letting phase 1 answer a range it never read.
    let beyondResolved = false
    const beyond = service.getSummaryPanel(
      { sinceDay: '2026-10-28', untilDay: '2026-11-24', timeZone: 'UTC' }
    ).then(result => { beyondResolved = true; return result })
    await new Promise(resolveWait => setTimeout(resolveWait, 40))
    expect(beyondResolved).toBe(false)

    parked.release()
    await service.awaitUsageRefresh(first.refreshId!)
    expect(openCodeRecords((await beyond).summary)).toBe(2)
    await service.drain()
  })

  it('answers legacy detail from the complete snapshot while a full read is held', async () => {
    const { options } = await fixture()
    const { state, reader } = makeReader()
    const wideQuery = { sinceDay: '2026-08-26', untilDay: '2026-11-24', timeZone: 'UTC' }
    state.records = () => [
      record('a', Date.parse('2026-09-01T11:00:00Z')),
      record('b', Date.parse('2026-11-22T11:00:00Z')),
    ]
    const service = createUsageService({ ...options, openCodeReader: reader })
    expect(openCodeRecords(await service.getSummary(wideQuery, true))).toBe(2)

    // A later database change means the background phase really reads again.
    await writeFile(join(options.home!, 'opencode-data', 'opencode.db'), 'sqlite-placeholder-grown')
    const parked = gate()
    state.gate = parked
    const first = await service.getSummaryPanel(narrowQuery, { refresh: true, twoPhase: true })
    await waitFor(() => state.fullCalls.length === 2 ? true : undefined, 'the held background read')

    // The narrow overlay cannot answer this wider detail; the complete snapshot
    // must, without waiting for the parked background pass.
    const detail = await Promise.race([
      service.getSummary(wideQuery),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('detail waited for the background read')), 1_000)),
    ])
    expect(openCodeRecords(detail)).toBe(2)

    // The panel does not follow that shortcut: a wider panel keeps waiting for
    // the new background commit instead of answering the prior snapshot.
    let widePanelResolved = false
    const widePanel = service.getSummaryPanel(wideQuery)
      .then(result => { widePanelResolved = true; return result })
    await new Promise(resolveWait => setTimeout(resolveWait, 40))
    expect(widePanelResolved).toBe(false)

    parked.release()
    await service.awaitUsageRefresh(first.refreshId!)
    expect(openCodeRecords((await widePanel).summary)).toBe(2)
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
    const wideQuery = { sinceDay: '2026-08-26', untilDay: '2026-11-24', timeZone: 'UTC' }
    const result = await service.getSummaryPanel(wideQuery, { refresh: true, twoPhase: true })
    // No foreground phase, no refresh id: one complete 92-day pass.
    expect(result.refreshId).toBeUndefined()
    expect(state.narrowCalls).toHaveLength(0)
    expect(state.fullCalls).toHaveLength(1)
    expect(openCodeRecords(result.summary)).toBe(2)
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
    await waitFor(() => state.narrowCalls.length === 1 ? true : undefined, 'the first foreground read')

    // Invalidate the account and move the provider mid-foreground.
    const movedDir = join(home, 'opencode-replacement')
    await mkdir(movedDir, { recursive: true })
    await writeFile(join(movedDir, 'opencode.db'), 'sqlite-placeholder-b')
    const config = await readConfig(options.userData)
    config.accounts = [{ id: 'opencode-new', provider: 'opencode', displayName: 'OpenCode', dataDir: movedDir }]
    await writeConfig(options.userData, config)

    narrow.release()
    const first = await pending
    // The stale pass was thrown away and the foreground rebuilt under B.
    expect(state.narrowCalls).toHaveLength(2)
    expect(openCodeRecords(first.summary)).toBe(1)
    await service.awaitUsageRefresh(first.refreshId!)
    await service.drain()

    const persisted = await shardRecords(options.userData, 'opencode')
    expect(persisted).toHaveLength(1)
    expect(persisted[0].model).toBe('opencode/new-model')
  })

  it('keeps the previous entries when the reader crashes and rebuilds on the next change', async () => {
    const { options } = await fixture()
    const wideQuery = { sinceDay: '2026-08-26', untilDay: '2026-11-24', timeZone: 'UTC' }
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

  it('starts a new task when the account config changed before a refresh', async () => {
    const { home, userData, options } = await fixture()
    const { state, reader } = makeReader()
    const old = record('old', Date.parse('2026-11-22T11:00:00Z'), 'opencode/old-model')
    const replacement = record('new', Date.parse('2026-11-22T11:01:00Z'), 'opencode/new-model')
    state.records = (file) => file.includes('opencode-data') ? [old] : [replacement]
    const parked = gate()
    state.gate = parked
    const service = createUsageService({ ...options, openCodeReader: reader })

    const first = await service.getSummaryPanel(narrowQuery, { refresh: true, twoPhase: true })
    expect(first.refreshId).toBeDefined()
    // The background pass has read its own account/path signature already.
    await waitFor(() => state.fullCalls.length === 1 ? true : undefined, 'the first full read')

    // Invalidate the old account and point the provider at a different data dir
    // while stage 2 is blocked.
    const movedDir = join(home, 'opencode-replacement')
    await mkdir(movedDir, { recursive: true })
    await writeFile(join(movedDir, 'opencode.db'), 'sqlite-placeholder-b')
    const config = await readConfig(userData)
    config.accounts = [{ id: 'opencode-new', provider: 'opencode', displayName: 'OpenCode', dataDir: movedDir }]
    await writeConfig(userData, config)

    // A refresh must not join the task started under the old config: it
    // detaches it and starts its own foreground under the current one, without
    // waiting for the stale pass to finish.
    const next = service.getSummaryPanel(narrowQuery, { refresh: true, twoPhase: true })
    await waitFor(() => state.narrowCalls.length === 2 ? true : undefined, 'the superseding foreground')
    expect(state.fullCalls).toHaveLength(1)

    parked.release()
    const nextResult = await next
    expect(nextResult.refreshId).not.toBe(first.refreshId)
    expect(openCodeRecords(nextResult.summary)).toBe(1)
    // The stale id still settles so its renderer spinner stops.
    await expect(service.awaitUsageRefresh(first.refreshId!)).resolves.toBeUndefined()
    await service.awaitUsageRefresh(nextResult.refreshId!)

    // One stale pass (rejected) plus one pass under the new config; the stale
    // pass never ran again.
    expect(state.fullCalls).toHaveLength(2)
    expect(state.narrowCalls).toHaveLength(2)

    const settled = await service.getSummaryPanel(narrowQuery)
    expect(openCodeRecords(settled.summary)).toBe(1)

    await service.drain()
    const persisted = await shardRecords(userData, 'opencode')
    expect(persisted).toHaveLength(1)
    expect(persisted[0].model).toBe('opencode/new-model')
  })
  it('supersedes a task whose shard write is still held when the config changed', async () => {
    const { home, userData, options } = await fixture()
    const { state, reader } = makeReader()
    const old = record('old', Date.parse('2026-11-22T11:00:00Z'), 'opencode/old-model')
    const replacement = record('new', Date.parse('2026-11-22T11:01:00Z'), 'opencode/new-model')
    state.records = (file) => file.includes('opencode-data') ? [old] : [replacement]
    const parked = gate()
    writes.hold = parked.wait
    const service = createUsageService({ ...options, openCodeReader: reader })

    const first = await service.getSummaryPanel(narrowQuery, { refresh: true, twoPhase: true })
    // The memory commit already landed; settlement is stuck on its shard write.
    await waitFor(() => writes.calls > 0 ? true : undefined, 'the held shard write')

    // Replace the account config while that write is blocked.
    const movedDir = join(home, 'opencode-replacement')
    await mkdir(movedDir, { recursive: true })
    await writeFile(join(movedDir, 'opencode.db'), 'sqlite-placeholder-b')
    const config = await readConfig(userData)
    config.accounts = [{ id: 'opencode-new', provider: 'opencode', displayName: 'OpenCode', dataDir: movedDir }]
    await writeConfig(userData, config)

    const next = await service.getSummaryPanel(narrowQuery, { refresh: true, twoPhase: true })
    expect(next.refreshId).not.toBe(first.refreshId)

    // The old task stays stuck in its held write until released, and its stale
    // committed snapshot must never answer a detail request.
    let firstSettled = false
    void service.awaitUsageRefresh(first.refreshId!).then(() => { firstSettled = true })
    const wideQuery = { sinceDay: '2026-10-20', untilDay: '2026-11-24', timeZone: 'UTC' }
    const detail = await service.getSummary(wideQuery)
    expect(detail.buckets.find(bucket => bucket.provider === 'opencode')?.model).toBe('opencode/new-model')
    expect(firstSettled).toBe(false)

    parked.release()
    writes.hold = undefined
    await service.awaitUsageRefresh(next.refreshId!)
    await service.awaitUsageRefresh(first.refreshId!)
    await service.drain()

    // The stale shard entry may stay on disk until retention, but it belongs to
    // a root the current config no longer allows: a fresh worker reading disk
    // must still answer only with the new account's model.
    const cold = createUsageService({ ...options, openCodeReader: makeReader().reader })
    const fromDisk = await cold.getSummary(wideQuery)
    expect(fromDisk.buckets.find(bucket => bucket.provider === 'opencode')?.model).toBe('opencode/new-model')
    await cold.drain()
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
    await service.awaitUsageRefresh(result.refreshId!)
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
    expect(result.refreshId).toBeDefined()
    await service.awaitUsageRefresh(result.refreshId!)
    await service.drain()
  })
  it('a foreground pass that never commits leaves the accepted 92-day shard intact', async () => {
    const home = await mkdtemp(join(tmpdir(), 'usage-two-phase-crash-'))
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }))
    const userData = join(home, 'app')
    const opencodeDir = join(home, 'opencode-data')
    await seedDatabase(opencodeDir, [
      { id: 'kept-a', timestamp: Date.parse('2026-09-01T11:00:00Z') },
      { id: 'kept-b', timestamp: Date.parse('2026-11-22T11:00:00Z') },
    ])
    const config = await readConfig(userData)
    config.accounts = [{ id: 'opencode', provider: 'opencode', displayName: 'OpenCode', dataDir: opencodeDir }]
    await writeConfig(userData, config)
    const options = { home, env: {}, userData, bundledSnapshot, now: () => NOW, writeDebounceMs: 0 }
    const wideQuery = { sinceDay: '2026-08-26', untilDay: '2026-11-24', timeZone: 'UTC' }

    // One accepted full pass writes the shard this test then leaves untouched.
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

    // A second instance only produces a foreground pass; its background pass is
    // parked as if the worker were killed before phase 2 could commit.
    const { state, reader } = makeReader()
    state.records = () => [record('narrow-only', Date.parse('2026-11-22T11:00:00Z'))]
    state.gate = gate()
    const crashed = createUsageService({ ...options, openCodeReader: reader })
    const first = await crashed.getSummaryPanel(narrowQuery, { refresh: true, twoPhase: true })
    expect(first.refreshId).toBeDefined()
    await new Promise(resolveWait => setTimeout(resolveWait, 30))

    expect(await readFile(shardPath, 'utf8')).toBe(before)
    const held = [...(await readScanCache(userData)).values()]
      .filter(entry => entry.provider === 'opencode')
      .flatMap(entry => entry.records)
    expect(held).toHaveLength(2)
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
    // The first real request still establishes the data (foreground first).
    expect(openCodeRecords(summary.summary)).toBe(1)
    expect(state.narrowCalls).toHaveLength(1)
    await service.awaitUsageRefresh(summary.refreshId!)
  })
})
