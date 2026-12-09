import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UsageRecord } from '../src/shared/types'
import { readConfig, writeConfig } from '../src/main/configStore'
import { resetModelsDevState } from '../src/main/usage/modelsDev'
import { createUsageService } from '../src/main/usage/service'

/** Counts background shard writes to prove a burst coalesces. */
const writes = vi.hoisted(() => ({ count: 0 }))

vi.mock('../src/main/usage/scanCache', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/usage/scanCache')>()
  return {
    ...actual,
    async writeProviderScanCache(...args: Parameters<typeof actual.writeProviderScanCache>) {
      writes.count++
      return actual.writeProviderScanCache(...args)
    },
  }
})

const cleanups: (() => Promise<void>)[] = []
const query = { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'UTC' }

const line = (id: string, minute: number): string => JSON.stringify({
  type: 'assistant', timestamp: `2026-11-22T11:0${minute}:00Z`, requestId: id, sessionId: 'sess',
  message: { id, model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: 10 } },
}) + '\n'

beforeEach(() => {
  resetModelsDevState()
  writes.count = 0
})

afterEach(async () => {
  // The test parks the debounce timer under fake timers; always restore before
  // cleanup so removal and any later suite work use real time.
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0)) await cleanup()
  resetModelsDevState()
  vi.unstubAllGlobals()
})

async function shardRecords(userData: string): Promise<UsageRecord[]> {
  try {
    const data = JSON.parse(await readFile(join(userData, 'scan-cache-claude.json'), 'utf8'))
    return Object.values(data.files as Record<string, { records: UsageRecord[] }>).flatMap(entry => entry.records)
  } catch {
    return []
  }
}

describe('usage cache write debounce', () => {
  it('coalesces two fast real updates into one shard write with the latest data', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    const home = await mkdtemp(join(tmpdir(), 'usage-write-debounce-'))
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }))
    const userData = join(home, 'app')
    const claudeDir = join(home, 'claude-data')
    const projects = join(claudeDir, 'projects')
    await mkdir(projects, { recursive: true })
    const transcript = join(projects, 'session.jsonl')
    const firstLine = line('req-1', 0)
    await writeFile(transcript, firstLine)
    const config = await readConfig(userData)
    config.accounts = [{ id: 'claude', provider: 'claude', displayName: 'Claude', dataDir: claudeDir }]
    await writeConfig(userData, config)

    const service = createUsageService({
      home, env: {}, userData, now: () => Date.parse('2026-11-24T00:00:00Z'),
      bundledSnapshot: resolve('resources/models-dev-snapshot.json'),
      // A long window makes the "old deadline vs restarted deadline" timing
      // observable without relying on tight margins.
      writeDebounceMs: 400,
    })
    await service.getSummary(query, true)
    // An explicit drain flushes at once instead of waiting out the quiet window.
    await service.drain()
    writes.count = 0
    expect(await shardRecords(userData)).toHaveLength(1)

    // Two real updates land inside the first change's quiet window. Fake only
    // the debounce timers so deadline comparisons are clock-exact; file I/O and
    // the summary promises still run normally.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await writeFile(transcript, firstLine + line('req-2', 1))
      await service.getSummary(query, true, 'claude')

      await vi.advanceTimersByTimeAsync(200)
      expect(writes.count).toBe(0)

      await writeFile(transcript, firstLine + line('req-2', 1) + line('req-3', 2))
      await service.getSummary(query, true, 'claude')

      // Past the first update's deadline (t=400) but before the second update's
      // restarted deadline (t=600): the old timer must not have written the
      // intermediate two-row shard.
      await vi.advanceTimersByTimeAsync(250)
      expect(writes.count).toBe(0)
      expect(await shardRecords(userData)).toHaveLength(1)

      // Reaching the restarted deadline starts the queued write by itself.
      await vi.advanceTimersByTimeAsync(150)
      expect(writes.count).toBe(1)

      // The queued task still needs its real I/O to settle; an explicit drain
      // only waits for it and must not be what triggers the timer.
      await service.drain()
      expect(await shardRecords(userData)).toHaveLength(3)
      expect((await shardRecords(userData)).map(record => record.dedupeKey).sort())
        .toEqual(['req-1:req-1', 'req-2:req-2', 'req-3:req-3'])
    } finally {
      vi.useRealTimers()
    }
  })
})
