import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EMPTY_TOTALS, type UsageRecord } from '../src/shared/types'
import { pathKey } from '../src/main/accounts/discovery'
import { readConfig, writeConfig } from '../src/main/configStore'
import { OPENCODE_READER_VERSION } from '../src/main/usage/readerContract'
import { fileFingerprint } from '../src/main/usage/scanCache'
import { resetModelsDevState } from '../src/main/usage/modelsDev'
import { createUsageService } from '../src/main/usage/service'
import type { OpenCodeWindowReader } from '../src/main/usage/service'

interface QueuedRead {
  mode: 'replace' | 'delta'
  records: UsageRecord[]
  cursors?: Record<string, number>
  readerVersion?: number
}

/**
 * The service owns no in-process SQLite fallback: every OpenCode read comes
 * from the dedicated reader client. Tests inject its seam explicitly and queue
 * the exact results the service must apply.
 */
const reader = vi.hoisted(() => ({
  responses: [] as unknown[],
  calls: [] as { file: string; cutoffMs: number; windowStartMs?: number }[],
}))

const fakeReader: OpenCodeWindowReader = {
  async read(file, cutoffMs, windowStartMs) {
    reader.calls.push({ file, cutoffMs, windowStartMs })
    const next = reader.responses.shift() as QueuedRead | undefined
    if (!next) throw new Error('no queued OpenCode read')
    return {
      mode: next.mode,
      records: next.records,
      cursors: next.cursors ?? {},
      readerVersion: next.readerVersion ?? OPENCODE_READER_VERSION,
      complete: windowStartMs === undefined,
    }
  },
  async terminate() { /* no child in tests */ },
}

const cleanups: (() => Promise<void>)[] = []
const query = { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'UTC' }

beforeEach(() => {
  resetModelsDevState()
  reader.responses = []
  reader.calls = []
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  resetModelsDevState()
  vi.unstubAllGlobals()
})

function record(id: string, input = 100): UsageRecord {
  return {
    provider: 'opencode', model: 'opencode/gpt-5.6-sol', timestampMs: Date.parse('2026-11-22T11:00:00Z'),
    sessionId: `session-${id}`, speed: 'standard', reportedCostUsd: null, dedupeKey: `opencode:${id}`,
    totals: { ...EMPTY_TOTALS, uncachedInputTokens: input },
  }
}

async function fixture(): Promise<{
  userData: string
  opencodeDir: string
  dbPath: string
  options: Parameters<typeof createUsageService>[0]
}> {
  const home = await mkdtemp(join(tmpdir(), 'usage-opencode-contract-'))
  cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }))
  const userData = join(home, 'app')
  const opencodeDir = join(home, 'opencode-data')
  await mkdir(opencodeDir, { recursive: true })
  const dbPath = join(opencodeDir, 'opencode.db')
  // The injected reader owns the parse, so the file only needs a fingerprint.
  await writeFile(dbPath, 'sqlite-placeholder')
  const config = await readConfig(userData)
  config.accounts = [{ id: 'opencode', provider: 'opencode', displayName: 'OpenCode', dataDir: opencodeDir }]
  await writeConfig(userData, config)
  return {
    userData, opencodeDir, dbPath,
    options: {
      home, env: {}, userData, now: () => Date.parse('2026-11-24T00:00:00Z'),
      bundledSnapshot: resolve('resources/models-dev-snapshot.json'),
      openCodeReader: fakeReader,
    },
  }
}

describe('OpenCode replace/delta contract', () => {
  it('replaces the cached rows on a whole-DB read and merges only proved deltas', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    const { dbPath, options } = await fixture()
    const service = createUsageService(options)

    reader.responses = [
      { mode: 'replace', records: [record('a'), record('b')], cursors: { message: 10 } },
      // A fork-evicted row disappears: a stale union would resurrect `b`.
      { mode: 'replace', records: [record('a')], cursors: { message: 20 } },
      { mode: 'delta', records: [record('c')], cursors: { message: 30 } },
    ]

    const first = await service.getSummary(query, true)
    expect(first.buckets.find(bucket => bucket.provider === 'opencode')?.records).toBe(2)
    expect(reader.calls).toHaveLength(1)

    await writeFile(dbPath, 'sqlite-placeholder-grew')
    const replaced = await service.getSummary(query, true)
    expect(replaced.buckets.find(bucket => bucket.provider === 'opencode')?.records).toBe(1)
    expect(reader.calls).toHaveLength(2)

    await writeFile(dbPath, 'sqlite-placeholder-grew-again')
    const appended = await service.getSummary(query, true)
    expect(appended.buckets.find(bucket => bucket.provider === 'opencode')?.records).toBe(2)
    expect(reader.calls).toHaveLength(3)
    expect(appended.buckets[0].totals.uncachedInputTokens).toBe(200)
  })

  it('rereads a cache entry written without the reader contract, then persists the marker', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    const { userData, opencodeDir, dbPath, options } = await fixture()
    const canonicalRoot = await realpath(opencodeDir)
    const canonicalFile = join(canonicalRoot, 'opencode.db')
    const root = pathKey(canonicalRoot)
    const key = `opencode:${pathKey(canonicalFile)}`
    await writeFile(join(userData, 'scan-cache-opencode.json'), JSON.stringify({
      version: 4,
      files: {
        [key]: {
          provider: 'opencode', root, fingerprint: await fileFingerprint(canonicalFile, true),
          // Written before the explicit mode contract: no readerVersion.
          cursors: { message: 1 }, records: [record('legacy')],
        },
      },
    }))
    reader.responses = [{ mode: 'replace', records: [record('fresh')], cursors: { message: 9 } }]

    const service = createUsageService(options)
    const summary = await service.getSummary(query, true)
    await service.drain()
    expect(summary.buckets.find(bucket => bucket.provider === 'opencode')?.records).toBe(1)
    expect(summary.buckets[0].totals.uncachedInputTokens).toBe(100)
    expect(reader.calls).toHaveLength(1)

    const shard = await readFile(join(userData, 'scan-cache-opencode.json'), 'utf8').then(JSON.parse)
    const entry = shard.files[key]
    expect(entry.readerVersion).toBe(OPENCODE_READER_VERSION)
    expect(entry.records).toHaveLength(1)
    expect(entry.records[0].dedupeKey).toBe('opencode:fresh')
  })
})
