import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetModelsDevState } from '../src/main/usage/modelsDev'
import { createUsageService } from '../src/main/usage/service'
import { readConfig, writeConfig } from '../src/main/configStore'

/** Counts the work a zero-change refresh must not repeat. */
const work = vi.hoisted(() => ({
  claudeReads: 0,
  antigravityMerges: 0,
  shardWrites: 0,
}))

vi.mock('../src/main/usage/readers/claude', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/usage/readers/claude')>()
  return {
    ...actual,
    async readClaudeFile(file: string) {
      work.claudeReads++
      return actual.readClaudeFile(file)
    },
    async readClaudeFileIncremental(file: string, checkpoint?: Parameters<typeof actual.readClaudeFileIncremental>[1]) {
      work.claudeReads++
      return actual.readClaudeFileIncremental(file, checkpoint)
    },
  }
})

vi.mock('../src/main/usage/readers/antigravity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/usage/readers/antigravity')>()
  return {
    ...actual,
    mergeAntigravityRecords(...args: Parameters<typeof actual.mergeAntigravityRecords>) {
      work.antigravityMerges++
      return actual.mergeAntigravityRecords(...args)
    },
  }
})

vi.mock('../src/main/usage/scanCache', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/usage/scanCache')>()
  return {
    ...actual,
    async writeProviderScanCache(...args: Parameters<typeof actual.writeProviderScanCache>) {
      work.shardWrites++
      return actual.writeProviderScanCache(...args)
    },
  }
})

const DAY = 86_400_000
const RECORDED_AT = Date.parse('2026-11-22T11:00:00Z')
const query = { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'UTC' }

const cleanups: (() => Promise<void>)[] = []

beforeEach(() => {
  resetModelsDevState()
  work.claudeReads = 0
  work.antigravityMerges = 0
  work.shardWrites = 0
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  resetModelsDevState()
  vi.unstubAllGlobals()
})

async function fixture(): Promise<{ home: string; userData: string; options: Parameters<typeof createUsageService>[0] }> {
  const home = await mkdtemp(join(tmpdir(), 'usage-hot-'))
  cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }))
  const userData = join(home, 'app')
  const claudeDir = join(home, 'claude-data')
  const antigravityDir = join(home, 'antigravity-data')
  const projects = join(claudeDir, 'projects')
  const conversations = join(antigravityDir, 'conversations')
  await mkdir(projects, { recursive: true })
  await mkdir(conversations, { recursive: true })
  await writeFile(join(projects, 'session.jsonl'), JSON.stringify({
    type: 'assistant', timestamp: new Date(RECORDED_AT).toISOString(), requestId: 'req-1', sessionId: 'sess',
    message: { id: 'msg-1', model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: 10 } },
  }) + '\n')
  const dbPath = join(conversations, 'agent.db')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB)')
    // Generation model 1071 (gemini-3.6-flash-high), 15 input tokens.
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, Buffer.from('0a0718af082202100f', 'hex'))
  } finally {
    db.close()
  }
  // No generation timestamp in the blob: the reader falls back to the DB mtime.
  await utimes(dbPath, new Date(RECORDED_AT), new Date(RECORDED_AT))
  const config = await readConfig(userData)
  config.accounts = [
    { id: 'claude', provider: 'claude', displayName: 'Claude', dataDir: claudeDir },
    { id: 'antigravity', provider: 'antigravity', displayName: 'Antigravity', dataDir: antigravityDir },
  ]
  await writeConfig(userData, config)
  return {
    home, userData,
    options: {
      home, env: {}, userData, now: () => Date.parse('2026-11-24T00:00:00Z'),
      bundledSnapshot: resolve('resources/models-dev-snapshot.json'),
    },
  }
}

describe('usage zero-change refresh', () => {
  it('reuses parsed records, the antigravity merge and disk shards', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    const { options } = await fixture()
    let clock = Date.parse('2026-11-24T00:00:00Z')
    const service = createUsageService({ ...options, now: () => clock })

    const first = await service.getSummary(query, true)
    await service.drain()
    expect(first.buckets.find(bucket => bucket.provider === 'claude')?.records).toBe(1)
    expect(first.buckets.find(bucket => bucket.provider === 'antigravity')?.records).toBe(1)
    expect(work.claudeReads).toBe(1)
    expect(work.antigravityMerges).toBe(1)
    expect(work.shardWrites).toBeGreaterThan(0)
    const baseline = { ...work }
    const expiresAt = RECORDED_AT + 92 * DAY

    // A same-day refresh fingerprints the files, finds nothing new and stops.
    clock += 60_000
    const hot = await service.getSummary(query, true)
    await service.drain()
    expect(work).toEqual(baseline)
    expect(hot.readAt).not.toBe(first.readAt)
    expect(hot.buckets).toBe(first.buckets)
    expect(hot.sources.find(source => source.provider === 'claude')).toMatchObject({ scannedFiles: 0, skippedFiles: 1 })
    expect(hot.sources.find(source => source.provider === 'antigravity')).toMatchObject({ scannedFiles: 0, skippedFiles: 1 })

    // Crossing a day runs the batched expiry pass; nothing is old enough to trim.
    clock += DAY
    const nextDay = await service.getSummary(query, true)
    await service.drain()
    expect(work).toEqual(baseline)
    expect(nextDay.buckets).toBe(first.buckets)

    // Just before the earliest record expires the view is still reusable.
    clock = expiresAt - 1
    const beforeExpiry = await service.getSummary(query, true)
    expect(beforeExpiry.buckets.find(bucket => bucket.provider === 'claude')?.records).toBe(1)
    expect(work).toEqual(baseline)

    // Past expiry the merged views are trimmed in place: no reader, no union-find.
    clock = expiresAt + 1
    const expired = await service.getSummary(query, true)
    await service.drain()
    expect(expired.buckets).toEqual([])
    expect(work.claudeReads).toBe(baseline.claudeReads)
    expect(work.antigravityMerges).toBe(baseline.antigravityMerges)
    // The shard may keep under one extra day, so this trim writes nothing either.
    expect(work.shardWrites).toBe(baseline.shardWrites)
  })
})
