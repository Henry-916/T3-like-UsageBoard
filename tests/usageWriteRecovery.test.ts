import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UsageRecord } from '../src/shared/types'
import { readConfig, writeConfig } from '../src/main/configStore'
import { resetModelsDevState } from '../src/main/usage/modelsDev'
import { createUsageService } from '../src/main/usage/service'

/**
 * A controllable shard writer: `failNext` fails the next write, `armed` parks
 * one write so a newer mutation can land while it is still in flight.
 */
const writer = vi.hoisted(() => ({
  calls: 0,
  failures: 0,
  failNext: 0,
  armed: false,
  failHeld: false,
  hold: undefined as Promise<void> | undefined,
  holdStarted: undefined as (() => void) | undefined,
  /** Writes currently inside the atomic rename; observers read only at zero. */
  active: 0,
}))

vi.mock('../src/main/usage/scanCache', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/usage/scanCache')>()
  return {
    ...actual,
    async writeProviderScanCache(
      userData: string,
      cache: Parameters<typeof actual.writeProviderScanCache>[1],
      provider: Parameters<typeof actual.writeProviderScanCache>[2]
    ) {
      writer.calls++
      if (writer.armed) {
        writer.armed = false
        writer.holdStarted?.()
        await writer.hold
        if (writer.failHeld) {
          writer.failHeld = false
          writer.failures++
          throw new Error('transient shard failure')
        }
      }
      if (writer.failNext > 0) {
        writer.failNext--
        writer.failures++
        throw new Error('transient shard failure')
      }
      writer.active++
      try {
        return await actual.writeProviderScanCache(userData, cache, provider)
      } finally {
        writer.active--
      }
    },
  }
})

const cleanups: (() => Promise<void>)[] = []
const query = { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'UTC' }
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

const line = (id: string, minute: number): string => JSON.stringify({
  type: 'assistant', timestamp: `2026-11-22T11:0${minute}:00Z`, requestId: id, sessionId: 'sess',
  message: { id, model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: 10 } },
}) + '\n'

beforeEach(() => {
  resetModelsDevState()
  writer.calls = 0
  writer.failures = 0
  writer.failNext = 0
  writer.armed = false
  writer.failHeld = false
  writer.hold = undefined
  writer.holdStarted = undefined
  writer.active = 0
})

afterEach(async () => {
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

async function waitFor<T>(read: () => T | Promise<T | undefined>, label: string): Promise<T> {
  const deadline = Date.now() + 5_000
  for (;;) {
    // Never open the shard while a rename is in flight: Windows returns EPERM.
    if (writer.active === 0) {
      const value = await read()
      if (value !== undefined) return value
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(10)
  }
}

async function fixture(): Promise<{
  userData: string
  transcript: string
  firstLine: string
  service: ReturnType<typeof createUsageService>
}> {
  const home = await mkdtemp(join(tmpdir(), 'usage-write-recovery-'))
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
  return {
    userData, transcript, firstLine,
    service: createUsageService({
      home, env: {}, userData, now: () => Date.parse('2026-11-24T00:00:00Z'),
      bundledSnapshot: resolve('resources/models-dev-snapshot.json'), writeDebounceMs: 20,
    }),
  }
}

describe('usage shard write recovery', () => {
  it('revives a failed shard only for a fresh real change, not a no-change refresh', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    const { userData, transcript, firstLine, service } = await fixture()

    writer.failNext = 1
    await service.getSummary(query, true)
    await waitFor(() => writer.failures === 1 ? true : undefined, 'the failed write')
    expect(writer.calls).toBe(1)
    expect(await shardRecords(userData)).toHaveLength(0)

    // A zero-change refresh must not retry the parked shard on its own.
    await service.getSummary(query, true)
    await sleep(120)
    expect(writer.calls).toBe(1)

    // A new real change clears the failure marker and lands the latest data.
    await writeFile(transcript, firstLine + line('req-2', 1))
    const refreshed = await service.getSummary(query, true, 'claude')
    expect(refreshed.buckets.find(bucket => bucket.provider === 'claude')?.records).toBe(2)
    await waitFor(() => shardRecords(userData).then(records => records.length === 2 ? records : undefined), 'both rows')
    expect(writer.calls).toBe(2)
    expect(writer.failures).toBe(1)
  })

  it('does not park a newer change behind a write that was already in flight', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    const { userData, transcript, firstLine, service } = await fixture()

    let releaseHold!: () => void
    writer.hold = new Promise<void>((resolve) => { releaseHold = resolve })
    writer.armed = true
    const started = new Promise<void>((resolve) => { writer.holdStarted = resolve })
    await service.getSummary(query, true)
    await started

    // The older one-row snapshot is still being written when new usage arrives.
    await writeFile(transcript, firstLine + line('req-2', 1))
    await service.getSummary(query, true, 'claude')

    // The in-flight write fails after the newer change was accepted.
    writer.failHeld = true
    releaseHold()

    // The newer work is not marked failed: its scheduled window writes it.
    const records = await waitFor(
      () => shardRecords(userData).then(rows => rows.length === 2 ? rows : undefined),
      'the coalesced latest shard'
    )
    expect(records.map(record => record.dedupeKey).sort()).toEqual(['req-1:req-1', 'req-2:req-2'])
    expect(writer.failures).toBe(1)
    expect(writer.calls).toBe(2)
  })
})
