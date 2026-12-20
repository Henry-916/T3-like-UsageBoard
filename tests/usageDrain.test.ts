import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Worker } from 'node:worker_threads'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetModelsDevState, buildModelsDevSnapshot } from '../src/main/usage/modelsDev'
import { createUsageService } from '../src/main/usage/service'
import {
  createUsageClient, USAGE_BACKGROUND_IDLE_DRAIN_MS, USAGE_IDLE_DRAIN_MS
} from '../src/main/usage/client'
import type { UsageClientOptions } from '../src/main/usage/client'
import { readConfig, writeConfig } from '../src/main/configStore'
import type { ScanCacheEntry } from '../src/main/usage/scanCache'
import type { UsageProviderKind } from '../src/shared/types'
import { buildRateDocument } from './helpers/rateDocument'

vi.mock('electron', () => ({ net: { fetch: vi.fn() } }))
// The real `?nodeWorker` module needs a worker thread; client tests inject a fake.
vi.mock('../src/main/usage/worker?nodeWorker', () => ({ default: vi.fn() }))

/** Parks the real Claude reader so a summary can be held mid-scan. */
const claudeGate = vi.hoisted(() => ({
  armed: false,
  onReached: undefined as (() => void) | undefined,
  wait: undefined as (() => Promise<void>) | undefined,
}))

vi.mock('../src/main/usage/readers/claude', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/usage/readers/claude')>()
  return {
    ...actual,
    async readClaudeFile(file: string) {
      const records = await actual.readClaudeFile(file)
      if (!claudeGate.armed) return records
      claudeGate.armed = false
      claudeGate.onReached?.()
      await claudeGate.wait?.()
      return records
    },
    async readClaudeFileIncremental(file: string, checkpoint?: Parameters<typeof actual.readClaudeFileIncremental>[1]) {
      const result = await actual.readClaudeFileIncremental(file, checkpoint)
      if (!claudeGate.armed) return result
      claudeGate.armed = false
      claudeGate.onReached?.()
      await claudeGate.wait?.()
      return result
    },
  }
})

/** Hold or fail the shard writer to prove what a drain actually awaits. */
const cacheWrites = vi.hoisted(() => ({
  armed: false,
  started: undefined as (() => void) | undefined,
  wait: undefined as (() => Promise<void>) | undefined,
  failCount: 0,
  failures: 0,
  failProviders: [] as string[],
  records: new Map<string, number>(),
  waiters: new Map<string, Set<(count: number) => void>>(),
}))

const shardKey = (userData: string, provider: string): string => `${userData}\0${provider}`

vi.mock('../src/main/usage/scanCache', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/usage/scanCache')>()
  return {
    ...actual,
    async writeProviderScanCache(
      userData: string,
      cache: Map<string, ScanCacheEntry>,
      provider: UsageProviderKind
    ): Promise<void> {
      const failsThisProvider = !cacheWrites.failProviders.length ||
        cacheWrites.failProviders.includes(provider)
      if (cacheWrites.failCount > 0 && failsThisProvider) {
        cacheWrites.failCount--
        cacheWrites.failures++
        throw new Error('disk full')
      }
      if (cacheWrites.armed) {
        cacheWrites.armed = false
        cacheWrites.started?.()
        await cacheWrites.wait?.()
      }
      let records = 0
      for (const entry of cache.values()) {
        if (entry.provider === provider) records += entry.records.length
      }
      await actual.writeProviderScanCache(userData, cache, provider)
      const key = shardKey(userData, provider)
      cacheWrites.records.set(key, records)
      for (const waiter of cacheWrites.waiters.get(key) ?? []) waiter(records)
    },
  }
})

/** The worker module reads `workerData` and listens on `parentPort` at import time. */
const workerThreads = vi.hoisted(() => ({
  port: undefined as any,
  data: undefined as any,
}))

vi.mock('node:worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:worker_threads')>()
  const { EventEmitter } = await import('node:events')
  const port = new EventEmitter() as any
  port.postMessage = vi.fn()
  workerThreads.port = port
  return { ...actual, parentPort: port, workerData: workerThreads.data }
})

const bundledSnapshot = resolve('resources/models-dev-snapshot.json')
const query = { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'UTC' }
const now = () => Date.parse('2026-11-24T00:00:00Z')

async function fixture(): Promise<{ home: string; userData: string }> {
  const home = await mkdtemp(join(tmpdir(), 'usage-drain-'))
  const userData = join(home, 'app')
  const claudeHome = join(home, '.claude')
  const projects = join(claudeHome, 'projects')
  await mkdir(projects, { recursive: true })
  await writeFile(join(projects, 'session.jsonl'), JSON.stringify({
    type: 'assistant', timestamp: '2026-11-22T11:00:00Z', requestId: 'req', sessionId: 'sess',
    message: { id: 'msg', model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: 10 } }
  }) + '\n')
  const config = await readConfig(userData)
  config.accounts = [{ id: 'claude', provider: 'claude', displayName: 'Claude', dataDir: claudeHome }]
  await writeConfig(userData, config)
  return { home, userData }
}

/** Every record written to one provider shard. */
async function shardRecords(userData: string, provider: string): Promise<unknown[]> {
  const shard = JSON.parse(await readFile(join(userData, `scan-cache-${provider}.json`), 'utf8'))
  return Object.values(shard.files as Record<string, { records: unknown[] }>).flatMap(entry => entry.records)
}

/** Observe a successful write without opening the destination during a rename. */
function waitForShardCount(userData: string, provider: string, expected: number): Promise<void> {
  const key = shardKey(userData, provider)
  if (cacheWrites.records.get(key) === expected) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const waiters = cacheWrites.waiters.get(key) ?? new Set<(count: number) => void>()
    const cleanup = (): void => {
      clearTimeout(timer)
      waiters.delete(onWrite)
      if (!waiters.size) cacheWrites.waiters.delete(key)
    }
    const onWrite = (count: number): void => {
      if (count !== expected) return
      cleanup()
      resolve()
    }
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(`timed out waiting for ${provider} shard to reach ${expected} records`))
    }, 5_000)
    waiters.add(onWrite)
    cacheWrites.waiters.set(key, waiters)
  })
}

const codexSession = (minute: number, input: number): string => [
  { timestamp: '2026-11-22T10:00:00Z', type: 'session_meta', payload: { id: `codex-${minute}` } },
  { timestamp: '2026-11-22T10:00:00Z', type: 'turn_context', payload: { model: 'gpt-5' } },
  {
    timestamp: `2026-11-22T12:0${minute}:00Z`, type: 'event_msg',
    payload: { type: 'token_count', info: { last_token_usage: { input_tokens: input, output_tokens: 5 } } }
  },
].map((row) => JSON.stringify(row)).join('\n') + '\n'

async function waitFor<T>(read: () => T | undefined, label: string): Promise<T> {
  const deadline = Date.now() + 15_000
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((done) => setTimeout(done, 10))
  }
}

const cleanups: (() => Promise<void>)[] = []

beforeEach(() => {
  resetModelsDevState()
  claudeGate.armed = false
  claudeGate.onReached = undefined
  claudeGate.wait = undefined
  cacheWrites.armed = false
  cacheWrites.started = undefined
  cacheWrites.wait = undefined
  cacheWrites.failCount = 0
  cacheWrites.failures = 0
  cacheWrites.failProviders = []
  cacheWrites.records.clear()
  cacheWrites.waiters.clear()
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  resetModelsDevState()
  vi.unstubAllGlobals()
})

describe('usage service drain', () => {
  it('persists the in-flight summary and its deferred shard write before resolving', async () => {
    const { home, userData } = await fixture()
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }))
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
    cleanups.push(async () => { fetchMock.mockRestore() })
    const service = createUsageService({ home, env: {}, userData, now, bundledSnapshot })

    // Deliberately not awaiting the summary: the drain must cover it and the
    // shard write it only schedules from a macrotask.
    const summary = service.getSummary(query, true)
    await service.drain()
    expect(await shardRecords(userData, 'claude')).toHaveLength(1)

    await summary
    // A second drain with nothing left is a fast no-op.
    await service.drain()
    expect(await shardRecords(userData, 'claude')).toHaveLength(1)
  })

  it('waits for a summary that is still scanning', async () => {
    const { home, userData } = await fixture()
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }))
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
    cleanups.push(async () => { fetchMock.mockRestore() })
    const service = createUsageService({ home, env: {}, userData, now, bundledSnapshot })

    let release!: () => void
    const blocked = new Promise<void>((resolve) => { release = resolve })
    const reached = new Promise<void>((resolve) => { claudeGate.onReached = resolve })
    claudeGate.armed = true
    claudeGate.wait = () => blocked

    const summary = service.getSummary(query, true)
    await reached
    let drained = false
    const draining = service.drain().then(() => { drained = true })
    await new Promise((done) => setTimeout(done, 20))
    expect(drained).toBe(false)

    release()
    await draining
    expect(drained).toBe(true)
    await summary
  })

  it('waits for a shard write that already consumed its dirty flag', async () => {
    const { home, userData } = await fixture()
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }))
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
    cleanups.push(async () => { fetchMock.mockRestore() })
    const service = createUsageService({ home, env: {}, userData, now, bundledSnapshot })

    await service.getSummary(query, true)
    // The writer starts from a macrotask; arm before it consumes `dirty`.
    let releaseWrite!: () => void
    const blocked = new Promise<void>((resolve) => { releaseWrite = resolve })
    const started = new Promise<void>((resolve) => { cacheWrites.started = resolve })
    cacheWrites.wait = () => blocked
    cacheWrites.armed = true
    await started
    expect(existsSync(join(userData, 'scan-cache-claude.json'))).toBe(false)

    let drained = false
    const draining = service.drain().then(() => { drained = true })
    await new Promise((done) => setTimeout(done, 20))
    // `dirty` is already consumed here, so only the chain can prove completion.
    expect(drained).toBe(false)

    releaseWrite()
    await draining
    expect(drained).toBe(true)
    expect(await shardRecords(userData, 'claude')).toHaveLength(1)
  })

  it('waits for a legacy migration that already started before the drain', async () => {
    const { home, userData } = await fixture()
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }))
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
    cleanups.push(async () => { fetchMock.mockRestore() })
    await mkdir(userData, { recursive: true })
    await writeFile(join(userData, 'scan-cache.json'), JSON.stringify({
      version: 4,
      files: { 'claude:legacy': { provider: 'claude', root: '/legacy', fingerprint: 'legacy', records: [] } },
    }))
    const service = createUsageService({ home, env: {}, userData, now, bundledSnapshot })

    await service.getSummary(query, true)
    let releaseWrite!: () => void
    const blocked = new Promise<void>((resolve) => { releaseWrite = resolve })
    const started = new Promise<void>((resolve) => { cacheWrites.started = resolve })
    cacheWrites.wait = () => blocked
    cacheWrites.armed = true
    await started

    let drained = false
    const draining = service.drain().then(() => { drained = true })
    await new Promise((done) => setTimeout(done, 20))
    // The migration handle is cleared before its writes finish.
    expect(drained).toBe(false)

    releaseWrite()
    await draining
    expect(drained).toBe(true)
    // The monolith is retired only after every shard landed.
    expect(existsSync(join(userData, 'scan-cache.json'))).toBe(false)
    expect(existsSync(join(userData, 'scan-cache-claude.json'))).toBe(true)
  })

  it('retries a failed shard write once and persists it before resolving', async () => {
    const { home, userData } = await fixture()
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }))
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
    cleanups.push(async () => { fetchMock.mockRestore() })
    const service = createUsageService({ home, env: {}, userData, now, bundledSnapshot })

    cacheWrites.failCount = 1
    await service.getSummary(query, true)
    await service.drain()
    expect(await shardRecords(userData, 'claude')).toHaveLength(1)
  })

  it('keeps persisting other providers after one shard write failed', async () => {
    const { home, userData } = await fixture()
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }))
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
    cleanups.push(async () => { fetchMock.mockRestore() })
    const codexHome = join(home, '.codex')
    const sessions = join(codexHome, 'sessions')
    await mkdir(sessions, { recursive: true })
    await writeFile(join(sessions, 'rollout-1.jsonl'), codexSession(1, 50))
    const config = await readConfig(userData)
    config.accounts.push({ id: 'codex', provider: 'codex', displayName: 'Codex', dataDir: codexHome })
    await writeConfig(userData, config)
    const service = createUsageService({ home, env: {}, userData, now, bundledSnapshot })

    // Claude's shard fails once; codex still lands on the same writer pass.
    cacheWrites.failProviders = ['claude']
    cacheWrites.failCount = 1
    await service.getSummary(query, true)
    await waitForShardCount(userData, 'codex', 1)
    expect(existsSync(join(userData, 'scan-cache-claude.json'))).toBe(false)

    // New codex usage: a failed claude shard must not block the rest of the queue.
    await writeFile(join(sessions, 'rollout-2.jsonl'), codexSession(2, 70))
    await service.getSummary(query, true)
    await waitForShardCount(userData, 'codex', 2)
    // The failed shard itself waits for an explicit drain, not an automatic retry.
    expect(existsSync(join(userData, 'scan-cache-claude.json'))).toBe(false)
    await service.drain()
  })

  it('reports a lost shard write instead of acking it, with a bounded retry', async () => {
    const { home, userData } = await fixture()
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }))
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
    cleanups.push(async () => { fetchMock.mockRestore() })
    const service = createUsageService({ home, env: {}, userData, now, bundledSnapshot })

    cacheWrites.failCount = 99
    await service.getSummary(query, true)
    await expect(service.drain()).rejects.toThrow('could not save its cache')
    // One bounded retry inside the drain: a failing disk never spins a loop.
    expect(cacheWrites.failures).toBeGreaterThanOrEqual(2)
    expect(cacheWrites.failures).toBeLessThanOrEqual(3)
  })

  it('keeps a refreshed catalog snapshot whose write failed and flushes it on a later drain', async () => {
    const { home, userData } = await fixture()
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }))
    await mkdir(userData, { recursive: true })
    // A directory at the cache path makes the atomic rename fail deterministically.
    await mkdir(join(userData, 'models-dev-cache.json'), { recursive: true })
    const catalogFetch = vi.fn(async () => Response.json(
      buildRateDocument({ 'claude-sonnet-4-6': { input: 4, output: 16 } }),
      { headers: { etag: '"recovered"' } }
    ))
    vi.stubGlobal('fetch', catalogFetch)
    const service = createUsageService({ home, env: {}, userData, now, bundledSnapshot })

    await service.getSummary(query, true)
    await expect(service.drain()).rejects.toThrow('could not save its cache')

    await rm(join(userData, 'models-dev-cache.json'), { recursive: true, force: true })
    // The snapshot survived in memory, so the next drain persists it without refetching.
    await service.drain()
    const cache = JSON.parse(await readFile(join(userData, 'models-dev-cache.json'), 'utf8'))
    expect(cache.etag).toBe('"recovered"')
    expect(catalogFetch).toHaveBeenCalledTimes(1)
  })

  it('waits for a models.dev refresh and its write-back before resolving', async () => {
    const { home, userData } = await fixture()
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }))
    const stale = buildModelsDevSnapshot(buildRateDocument({ 'claude-sonnet-4-6': { input: 3, output: 15 } }), {
      source: 'cache', fetchedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
    })!
    await writeFile(join(userData, 'models-dev-cache.json'), JSON.stringify(stale))

    let release!: (response: Response) => void
    let calls = 0
    const fetchMock = vi.fn(() => {
      calls++
      return new Promise<Response>((resolve) => { release = resolve })
    })
    vi.stubGlobal('fetch', fetchMock)
    const service = createUsageService({ home, env: {}, userData, now, bundledSnapshot })

    // The stale cache answers this frame; the catalog refresh keeps running.
    await service.getSummary(query, true)
    expect(calls).toBe(1)

    let drained = false
    const draining = service.drain().then(() => { drained = true })
    await new Promise((done) => setTimeout(done, 20))
    expect(drained).toBe(false)

    release(Response.json(buildRateDocument({ 'claude-sonnet-4-6': { input: 4, output: 16 } }), {
      headers: { etag: '"refresh"' }
    }))
    await draining
    expect(drained).toBe(true)
    const cache = JSON.parse(await readFile(join(userData, 'models-dev-cache.json'), 'utf8'))
    expect(cache.etag).toBe('"refresh"')
  })
})

describe('usage worker drain message', () => {
  it('acks only after the in-flight summary and its shard write-back are done', async () => {
    const { home, userData } = await fixture()
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }))
    // A fresh catalog cache keeps the worker off the main-process fetch bridge.
    await writeFile(join(userData, 'models-dev-cache.json'), JSON.stringify(
      buildModelsDevSnapshot(buildRateDocument({ 'claude-sonnet-4-6': { input: 3, output: 15 } }), {
        source: 'cache', fetchedAt: new Date().toISOString(),
      })
    ))
    workerThreads.data = { userData, bundledSnapshot, home, env: {} }
    await import('../src/main/usage/worker')
    const port = workerThreads.port
    port.postMessage.mockClear()

    port.emit('message', { id: 1, type: 'summary', query, refresh: true })
    port.emit('message', { id: 2, type: 'drain', generation: 3 })

    const drained = await waitFor(
      () => port.postMessage.mock.calls.find((call: any[]) => call[0]?.drained)?.[0],
      'the drained ack'
    )
    expect(drained).toEqual({ id: 2, drained: true, generation: 3 })
    const messages = port.postMessage.mock.calls.map((call: any[]) => call[0])
    expect(messages.findIndex((message: any) => message.summary)).toBeLessThan(
      messages.findIndex((message: any) => message.drained)
    )
    // The ack is the persistence point: the shard is on disk by then.
    expect(await shardRecords(userData, 'claude')).toHaveLength(1)
  })
})

describe('usage client background drain', () => {
  class FakeWorker extends EventEmitter {
    readonly messages: any[] = []
    terminated = false

    postMessage(message: unknown): void {
      this.messages.push(message)
    }

    unref(): void {}

    async terminate(): Promise<number> {
      this.terminated = true
      this.emit('exit', 0)
      return 0
    }

    get drains(): any[] {
      return this.messages.filter(message => message.type === 'drain')
    }
  }

  function createClient(overrides: Partial<UsageClientOptions> = {}) {
    const workers: FakeWorker[] = []
    const startWorker = vi.fn(() => {
      const worker = new FakeWorker()
      workers.push(worker)
      return worker as unknown as Worker
    })
    const client = createUsageClient('user-data', 'bundled.json', { startWorker, ...overrides })
    return { client, workers, startWorker }
  }

  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('drains a worker woken only by a hidden background request after backgroundIdleDrainMs', async () => {
    const { client, workers } = createClient()
    expect(USAGE_BACKGROUND_IDLE_DRAIN_MS).toBe(45_000)
    const pending = client.getSummary(query)
    await vi.advanceTimersByTimeAsync(0)
    const worker = workers[0]
    expect(worker).toBeDefined()
    const request = worker.messages.find(message => message.type === 'summary')
    worker.emit('message', { id: request.id, summary: { readAt: '2026-11-24T00:00:00.000Z', buckets: [], sources: [] } })
    await pending

    await vi.advanceTimersByTimeAsync(USAGE_BACKGROUND_IDLE_DRAIN_MS - 1)
    expect(worker.drains).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(worker.drains).toHaveLength(1)
    const drain = worker.drains[0]
    worker.emit('message', { id: drain.id, drained: true, generation: drain.generation })
    await vi.advanceTimersByTimeAsync(0)
    expect(worker.terminated).toBe(true)
    client.stop()
  })

  it('keeps idleDrainMs after a visible main panel is hidden to tray', async () => {
    const { client, workers } = createClient()
    client.setMainVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    const worker = workers[0]
    const warmup = worker.messages.find(message => message.type === 'warmup')
    worker.emit('message', { id: warmup.id, warmed: true })
    await vi.advanceTimersByTimeAsync(0)
    client.setMainVisible(false)

    await vi.advanceTimersByTimeAsync(USAGE_BACKGROUND_IDLE_DRAIN_MS)
    expect(worker.drains).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(USAGE_IDLE_DRAIN_MS - USAGE_BACKGROUND_IDLE_DRAIN_MS - 1)
    expect(worker.drains).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(worker.drains).toHaveLength(1)
    client.stop()
  })
})
