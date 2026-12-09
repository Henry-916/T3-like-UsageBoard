import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { readConfig, writeConfig } from '../src/main/configStore'
import { resetModelsDevState } from '../src/main/usage/modelsDev'
import { OPENCODE_READER_VERSION } from '../src/main/usage/readerContract'
import { createUsageService } from '../src/main/usage/service'
import { EMPTY_TOTALS, type UsageRecord } from '../src/shared/types'

/**
 * The default OpenCode reader is the dedicated worker client, never an
 * in-process fallback. A drain terminates the child; if the main process then
 * decides not to recycle the usage worker, the next request must lazily build
 * a fresh client instead of degrading.
 */
const clients = vi.hoisted(() => ({
  created: 0,
  terminated: 0,
  reads: [] as { windowStartMs?: number }[],
}))

vi.mock('../src/main/usage/opencodeDbClient', () => ({
  OpenCodeDbClient: class {
    constructor() { clients.created++ }
    async read(_filePath: string, _cutoffMs: number, windowStartMs?: number) {
      clients.reads.push({ windowStartMs })
      const records: UsageRecord[] = [{
        provider: 'opencode', model: 'opencode/gpt-5.6-sol', timestampMs: Date.parse('2026-11-22T11:00:00Z'),
        sessionId: 'session', speed: 'standard', reportedCostUsd: null, dedupeKey: 'opencode:a',
        totals: { ...EMPTY_TOTALS, uncachedInputTokens: 100 },
      }]
      return {
        mode: 'replace' as const,
        records,
        cursors: {},
        readerVersion: OPENCODE_READER_VERSION,
        complete: windowStartMs === undefined,
      }
    }
    async terminate() { clients.terminated++ }
  },
}))

const cleanups: (() => Promise<void>)[] = []
const query = { sinceDay: '2026-10-25', untilDay: '2026-11-24', timeZone: 'UTC' }

beforeEach(() => {
  resetModelsDevState()
  clients.created = 0
  clients.terminated = 0
  clients.reads = []
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  resetModelsDevState()
})

async function fixture(): Promise<Parameters<typeof createUsageService>[0]> {
  const home = await mkdtemp(join(tmpdir(), 'usage-reader-lifecycle-'))
  cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }))
  const userData = join(home, 'app')
  const opencodeDir = join(home, 'opencode-data')
  await mkdir(opencodeDir, { recursive: true })
  await writeFile(join(opencodeDir, 'opencode.db'), 'sqlite-placeholder')
  const config = await readConfig(userData)
  config.accounts = [{ id: 'opencode', provider: 'opencode', displayName: 'OpenCode', dataDir: opencodeDir }]
  await writeConfig(userData, config)
  return {
    home, env: {}, userData, bundledSnapshot: resolve('resources/models-dev-snapshot.json'),
    now: () => Date.parse('2026-11-24T00:00:00Z'),
  }
}

it('recreates the reader client lazily after a drain closed the child', async () => {
  const options = await fixture()
  const service = createUsageService(options)

  const first = await service.getSummaryPanel(query, { refresh: true, twoPhase: true })
  await service.awaitUsageRefresh(first.refreshId!)
  await service.drain()
  expect(clients.created).toBe(1)
  expect(clients.terminated).toBe(1)

  // Force a real read so the next pass must reach the (rebuilt) client.
  await writeFile(join(options.home!, 'opencode-data', 'opencode.db'), 'sqlite-placeholder-b')
  const second = await service.getSummaryPanel(query, { refresh: true, twoPhase: true })
  expect(clients.created).toBe(2)
  await service.awaitUsageRefresh(second.refreshId!)
  await service.drain()
  expect(clients.terminated).toBe(2)
  expect(clients.reads.some(call => call.windowStartMs !== undefined)).toBe(true)
}, 20_000)
