import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EMPTY_TOTALS, type UsageRecord } from '../src/shared/types'
import { readConfig, writeConfig } from '../src/main/configStore'
import type { JsonlCheckpoint } from '../src/main/usage/readerContract'
import { resetModelsDevState } from '../src/main/usage/modelsDev'
import { createUsageService } from '../src/main/usage/service'

interface ClaudeStep {
  mode: 'replace' | 'append'
  records: UsageRecord[]
  provisional: UsageRecord[]
  checkpoint: JsonlCheckpoint
}

const claude = vi.hoisted(() => ({
  responses: [] as unknown[],
  checkpoints: [] as unknown[],
}))

vi.mock('../src/main/usage/readers/claude', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/usage/readers/claude')>()
  return {
    ...actual,
    async readClaudeFileIncremental(_file: string, checkpoint?: JsonlCheckpoint) {
      claude.checkpoints.push(checkpoint)
      const next = claude.responses.shift() as ClaudeStep | undefined
      if (!next) throw new Error('no queued Claude read')
      return next
    },
    async readClaudeFile(): Promise<UsageRecord[]> {
      throw new Error('the service must use byte-offset continuation')
    },
  }
})

const cleanups: (() => Promise<void>)[] = []
const query = { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'UTC' }
const checkpoint = (byteOffset: number, size: number, tailHash: string): JsonlCheckpoint => ({
  version: 1, byteOffset, size, identity: 'device:1', tailHash,
})

function record(id: string, input: number, output: number): UsageRecord {
  return {
    provider: 'claude', model: 'claude-sonnet-4-6', timestampMs: Date.parse('2026-11-22T11:00:00Z'),
    sessionId: 'sess', speed: 'standard', reportedCostUsd: null, dedupeKey: `message-${id}:request-${id}`,
    totals: { ...EMPTY_TOTALS, uncachedInputTokens: input, outputTokens: output },
  }
}

beforeEach(() => {
  resetModelsDevState()
  claude.responses = []
  claude.checkpoints = []
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  resetModelsDevState()
  vi.unstubAllGlobals()
})

async function fixture(): Promise<{
  userData: string
  transcript: string
  options: Parameters<typeof createUsageService>[0]
}> {
  const home = await mkdtemp(join(tmpdir(), 'usage-claude-incremental-'))
  cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }))
  const userData = join(home, 'app')
  const claudeDir = join(home, 'claude-data')
  const projects = join(claudeDir, 'projects')
  await mkdir(projects, { recursive: true })
  const transcript = join(projects, 'session.jsonl')
  await writeFile(transcript, '{"type":"assistant"}\n')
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

async function claudeEntry(userData: string): Promise<{ records: UsageRecord[]; provisional?: UsageRecord[]; checkpoint?: JsonlCheckpoint }> {
  const data = JSON.parse(await readFile(join(userData, 'scan-cache-claude.json'), 'utf8'))
  return Object.values(data.files as Record<string, { records: UsageRecord[]; provisional?: UsageRecord[]; checkpoint?: JsonlCheckpoint }>)[0]
}

describe('Claude byte-offset continuation', () => {
  it('extends committed rows, replaces the provisional tail and never double counts', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    const { userData, transcript, options } = await fixture()
    const service = createUsageService(options)
    const tokens = (summary: Awaited<ReturnType<typeof service.getSummary>>) =>
      summary.seenModelTokens?.['claude-sonnet-4-6']

    claude.responses = [
      {
        mode: 'replace', records: [record('1', 100, 10)], provisional: [record('2', 5, 10)],
        checkpoint: checkpoint(10, 20, 'h1'),
      },
    ]
    const first = await service.getSummary(query, true)
    expect(first.buckets[0].records).toBe(2)
    expect(tokens(first)).toBe(125)
    expect(claude.checkpoints).toEqual([undefined])
    await service.drain()
    let entry = await claudeEntry(userData)
    // Committed rows and the provisional tail stay apart on disk.
    expect(entry.records.map(item => item.dedupeKey)).toEqual(['message-1:request-1'])
    expect(entry.provisional?.map(item => item.dedupeKey)).toEqual(['message-2:request-2'])
    expect(entry.checkpoint?.byteOffset).toBe(10)

    // The unterminated tail completes with more tokens: it replaces, never stacks.
    await writeFile(transcript, '{"type":"assistant"}\n{"type":"assistant"}\n')
    claude.responses = [
      {
        mode: 'append', records: [record('3', 7, 1)], provisional: [record('2', 5, 40)],
        checkpoint: checkpoint(30, 50, 'h2'),
      },
    ]
    const appended = await service.getSummary(query, true)
    expect(appended.buckets[0].records).toBe(3)
    expect(tokens(appended)).toBe(163)
    expect(claude.checkpoints[1]).toEqual(checkpoint(10, 20, 'h1'))
    await service.drain()
    entry = await claudeEntry(userData)
    expect(entry.records).toHaveLength(2)
    expect(entry.provisional).toHaveLength(1)

    // The line now ends with LF: it becomes committed and the next tail is new.
    await writeFile(transcript, '{"type":"assistant"}\n{"type":"assistant"}\n{"type":"assistant"}\n')
    claude.responses = [
      {
        mode: 'append', records: [record('2', 5, 40)], provisional: [record('4', 9, 2)],
        checkpoint: checkpoint(60, 70, 'h3'),
      },
    ]
    const completed = await service.getSummary(query, true)
    expect(completed.buckets[0].records).toBe(4)
    expect(tokens(completed)).toBe(174)
    expect(claude.checkpoints[2]).toEqual(checkpoint(30, 50, 'h2'))
    await service.drain()
    entry = await claudeEntry(userData)
    expect(entry.records.map(item => item.dedupeKey)).toEqual([
      'message-1:request-1', 'message-3:request-3', 'message-2:request-2',
    ])
    expect(entry.provisional?.map(item => item.dedupeKey)).toEqual(['message-4:request-4'])

    // A failed verification rereads the whole file and drops every stale row.
    await writeFile(transcript, '{"type":"assistant"}\n')
    claude.responses = [{ mode: 'replace', records: [record('1', 100, 10)], provisional: [], checkpoint: checkpoint(10, 10, 'h4') }]
    const reread = await service.getSummary(query, true)
    expect(reread.buckets[0].records).toBe(1)
    expect(tokens(reread)).toBe(110)
    await service.drain()
    entry = await claudeEntry(userData)
    expect(entry.records).toHaveLength(1)
    expect(entry.provisional).toBeUndefined()
  })
})
