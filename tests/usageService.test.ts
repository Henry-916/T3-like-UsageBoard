import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, beforeEach, test, vi } from 'vitest'
import { createModelInventoryCache, createUsageService } from '../src/main/usage/service'
import type { OpenCodeWindowReader } from '../src/main/usage/service'
import type { PricingResult } from '../src/main/usage/pricing'
import { OPENCODE_READER_VERSION } from '../src/main/usage/readerContract'
import { readConfig, writeConfig } from '../src/main/configStore'
import { discoverAccounts } from '../src/main/accounts/discovery'
import { EMPTY_TOTALS, type UsageProviderKind, type UsageRecord } from '../src/shared/types'

/**
 * Lets the stale-scan race test park the real Claude reader for the full scan
 * after it has captured the older transcript content.
 */
const claudeGate = vi.hoisted(() => ({
  armed: false,
  onReached: undefined as (() => void) | undefined,
  wait: undefined as (() => Promise<void>) | undefined,
  /** Lets cleanup release a parked scan when a test throws before doing it. */
  release: undefined as (() => void) | undefined,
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

const shardPath = (userData: string, provider: UsageProviderKind) =>
  join(userData, `scan-cache-${provider}.json`)

/**
 * Completed writes are observed in memory, keyed by (userData, provider). Tests
 * must never poll the destination shard while a writer may be renaming over it:
 * on Windows an open destination makes `rename` fail with EPERM. Disk JSON is
 * read only after the owning service has been drained.
 */
const shardWrites = vi.hoisted(() => ({
  sequences: new Map<string, number>(),
  files: new Map<string, Record<string, { records: unknown[] }>>(),
  waiters: [] as {
    key: string
    target: number
    timer?: ReturnType<typeof setTimeout>
    done: () => void
  }[],
}))

const observerKey = (userData: string, provider: UsageProviderKind): string =>
  `${userData}\u0000${provider}`

/** Counts the daily Antigravity whole-cache prune without touching real work. */
const antigravityWork = vi.hoisted(() => ({ compactions: 0 }))

vi.mock('../src/main/usage/readers/antigravity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/usage/readers/antigravity')>()
  return {
    ...actual,
    // Service-level prunes go through this import; the reader's own internal
    // call is a module-local binding and is not counted here.
    compactAntigravityRecords(...args: Parameters<typeof actual.compactAntigravityRecords>) {
      antigravityWork.compactions++
      return actual.compactAntigravityRecords(...args)
    },
  }
})

const cacheReads = vi.hoisted(() => ({ full: 0, providers: [] as UsageProviderKind[] }))

vi.mock('../src/main/usage/scanCache', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/usage/scanCache')>()
  return {
    ...actual,
    readScanCache(
      userData: string,
      options?: Parameters<typeof actual.readScanCache>[1]
    ) {
      cacheReads.full++
      return actual.readScanCache(userData, options)
    },
    readProviderScanCache(userData: string, provider: UsageProviderKind) {
      cacheReads.providers.push(provider)
      return actual.readProviderScanCache(userData, provider)
    },
    async writeProviderScanCache(
      userData: string,
      cache: Parameters<typeof actual.writeProviderScanCache>[1],
      provider: Parameters<typeof actual.writeProviderScanCache>[2]
    ) {
      await actual.writeProviderScanCache(userData, cache, provider)
      // Snapshot exactly the slice that was just serialized.
      const files: Record<string, { records: unknown[] }> = {}
      for (const [key, entry] of cache) {
        if (entry.provider === provider) files[key] = { records: entry.records }
      }
      const key = observerKey(userData, provider)
      const next = (shardWrites.sequences.get(key) ?? 0) + 1
      shardWrites.sequences.set(key, next)
      shardWrites.files.set(key, files)
      for (const waiter of [...shardWrites.waiters]) {
        if (waiter.key !== key || next < waiter.target) continue
        shardWrites.waiters.splice(shardWrites.waiters.indexOf(waiter), 1)
        waiter.done()
      }
    },
  }
})

function shardRecords(files: Record<string, { records: unknown[] }>): number {
  return Object.values(files).reduce((sum, entry) => sum + entry.records.length, 0)
}

/**
 * Wait for one more write on `key`. Uses exactly one timer per wait: it is
 * cleared when the write lands, and the waiter is removed when the deadline
 * expires, so no helper timer survives its wait.
 */
function waitForWriteAfter(key: string, after: number, timeoutMs: number): Promise<boolean> {
  if ((shardWrites.sequences.get(key) ?? 0) > after) return Promise.resolve(true)
  return new Promise((resolve) => {
    let settled = false
    const waiter = {
      key,
      target: after + 1,
      timer: undefined as ReturnType<typeof setTimeout> | undefined,
      done: () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(true)
      },
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      const index = shardWrites.waiters.indexOf(waiter)
      if (index >= 0) shardWrites.waiters.splice(index, 1)
      resolve(false)
    }, Math.max(0, timeoutMs))
    waiter.timer = timer
    shardWrites.waiters.push(waiter)
  })
}

/** Wait for a completed in-memory write snapshot; never touch the destination. */
async function waitForShard(
  userData: string,
  provider: UsageProviderKind,
  predicate: (files: Record<string, { records: unknown[] }>) => boolean = () => true
): Promise<Record<string, { records: unknown[] }>> {
  const key = observerKey(userData, provider)
  const deadline = Date.now() + 5_000
  for (;;) {
    const before = shardWrites.sequences.get(key) ?? 0
    const files = shardWrites.files.get(key)
    if (files && predicate(files)) return files
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error(`timed out waiting for ${provider} scan cache write`)
    await waitForWriteAfter(key, before, remaining)
  }
}

async function waitForRemoval(path: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path} removal`)
    await new Promise((done) => setTimeout(done, 10))
  }
}

/** Wait until the in-memory shard snapshot is stable at the expected count. */
async function waitForSettledShard(
  userData: string,
  provider: UsageProviderKind,
  expectedRecords: number
): Promise<void> {
  const key = observerKey(userData, provider)
  const deadline = Date.now() + 5_000
  for (;;) {
    const before = shardWrites.sequences.get(key) ?? 0
    const files = shardWrites.files.get(key)
    if (files && shardRecords(files) === expectedRecords) {
      // A quiet window longer than the write debounce proves no queued write
      // will replace the accepted snapshot. The same single timer is cleared
      // by a later write or fires once on timeout.
      const moved = await waitForWriteAfter(key, before, 300)
      if (!moved && (shardWrites.sequences.get(key) ?? 0) === before) return
      continue
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      throw new Error(`timed out waiting for ${provider} shard to settle at ${expectedRecords} records`)
    }
    await waitForWriteAfter(key, before, remaining)
  }
}

type TestService = ReturnType<typeof createUsageService>
const services: TestService[] = []

/** Track every service so its background writer is drained before the fixture goes. */
function testService(options: Parameters<typeof createUsageService>[0]): TestService {
  const service = createUsageService(options)
  services.push(service)
  return service
}

/** Drop abandoned waits and their single deadline timers. */
function clearShardWaiters(): void {
  for (const waiter of shardWrites.waiters.splice(0)) {
    if (waiter.timer) clearTimeout(waiter.timer)
  }
}

/**
 * Release a parked reader gate first (a thrown test must not leave a scan
 * waiting), then flush every service this test created.
 */
async function drainServices(): Promise<void> {
  clearShardWaiters()
  claudeGate.armed = false
  claudeGate.release?.()
  claudeGate.release = undefined
  for (const service of services.splice(0)) await service.drain().catch(() => undefined)
}

beforeEach(() => {
  shardWrites.sequences.clear()
  shardWrites.files.clear()
  cacheReads.full = 0
  cacheReads.providers = []
  antigravityWork.compactions = 0
  clearShardWaiters()
  claudeGate.armed = false
  claudeGate.onReached = undefined
  claudeGate.wait = undefined
  claudeGate.release = undefined
})

test('scans a shared root once, caches unchanged files, and retains auto-pruned history', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-service-'))
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
  try {
    const userData = join(home, 'app')
    const claudeHome = join(home, '.claude')
    const projects = join(claudeHome, 'projects')
    await mkdir(projects, { recursive: true })
    const transcript = join(projects, 'abc.jsonl')
    await writeFile(transcript, JSON.stringify({
      type: 'assistant', timestamp: '2026-11-22T11:00:00Z', requestId: 'req', sessionId: 'sess',
      message: { id: 'msg', model: 'claude-sonnet-4-6-high', usage: { input_tokens: 100, output_tokens: 10 } }
    }) + '\n')
    const config = await readConfig(userData)
    config.accounts = [{ id: 'shared', provider: 'claude', displayName: 'same', dataDir: claudeHome }]
    await writeConfig(userData, config)
    let clock = Date.parse('2026-11-24T00:00:00Z')
    const service = testService({
      home, env: {}, userData, now: () => clock, bundledSnapshot: resolve('resources/models-dev-snapshot.json')
    })
    const query = { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'UTC' }
    const first = await service.getSummary(query, true)
    expect(first.sources.find(s => s.provider === 'claude')).toMatchObject({ scannedFiles: 1, distinctSessions: 1 })
    expect(first.buckets).toHaveLength(1)
    expect(first.buckets[0]).toMatchObject({ model: 'claude-sonnet-4-6', records: 1, totals: { uncachedInputTokens: 100 } })
    await writeFile(join(userData, 'config.json'), JSON.stringify({
      ...config,
      modelAliases: { 'claude-sonnet-4-6': 'legacy-ignored' },
      priceOverrides: { 'claude-sonnet-4-6': { inputCostPerMillionTokens: 5, outputCostPerMillionTokens: 50 } }
    }))
    const repriced = await service.getSummary(query)
    expect(repriced.readAt).toBe(first.readAt)
    expect(repriced.buckets[0]).toMatchObject({ model: 'claude-sonnet-4-6', costUsd: 0.001 })
    expect(await readConfig(userData)).not.toHaveProperty('modelAliases')
    await writeConfig(userData, config)
    const cached = await service.getSummary(query, true)
    expect(cached.sources.find(s => s.provider === 'claude')).toMatchObject({ scannedFiles: 0, skippedFiles: 1 })
    expect(cached.buckets).toEqual(first.buckets)
    await rm(transcript)
    expect((await service.getSummary(query, true)).buckets).toEqual(first.buckets)
    clock += 93 * 86_400_000
    expect((await service.getSummary(query, true)).buckets).toEqual([])
  } finally {
    await drainServices()
    fetchMock.mockRestore()
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
  }
})

test.skipIf(!process.env.USAGE_SMOKE_SUMMARY)('exports real local usage into an isolated smoke-test summary', async () => {
  const output = process.env.USAGE_SMOKE_SUMMARY!
  const userData = await mkdtemp(join(tmpdir(), 'usage-smoke-'))
  const now = new Date()
  const since = new Date(now.getTime() - 90 * 86_400_000)
  const isoDay = (date: Date) => date.toISOString().slice(0, 10)
  try {
    const summary = await testService({ userData, bundledSnapshot: resolve('resources/models-dev-snapshot.json') })
      .getSummary({ timeZone: 'UTC', sinceDay: isoDay(since), untilDay: isoDay(now) }, true)
    await writeFile(output, JSON.stringify(summary, null, 2))
    expect(summary.buckets.length).toBeGreaterThan(0)
    expect(summary.buckets.every(bucket => Number.isFinite(bucket.costUsd) && bucket.records > 0)).toBe(true)
  } finally {
    await drainServices()
    await rm(userData, { recursive: true, force: true })
  }
}, 180_000)

test('reprices qualified OpenCode history from edited config without rescanning transcripts', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-live-pricing-'))
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
  try {
    const userData = join(home, 'app')
    const openCode = join(home, 'opencode')
    const messages = join(openCode, 'storage', 'message')
    const configDir = join(home, '.config', 'opencode')
    await mkdir(messages, { recursive: true })
    await mkdir(configDir, { recursive: true })
    const now = Date.now()
    const day = new Date(now).toISOString().slice(0, 10)
    for (const providerID of ['CPA', 'other']) {
      await writeFile(join(messages, `${providerID}.json`), JSON.stringify({
        role: 'assistant', providerID, modelID: 'gpt-5.6-sol',
        time: { created: now }, tokens: { input: 100 }, cost: 0.5
      }))
    }
    const service = testService({
      home, env: { OPENCODE_DATA_DIR: openCode }, userData, bundledSnapshot: resolve('resources/models-dev-snapshot.json')
    })
    const query = { sinceDay: day, untilDay: day, timeZone: 'UTC' }
    const first = await service.getSummary(query, true)
    expect(first.buckets).toMatchObject([
      { model: 'cpa/gpt-5.6-sol', costUsd: 0, costSource: 'unpriced' },
      { model: 'other/gpt-5.6-sol', costUsd: 0, costSource: 'unpriced' }
    ])
    const configPath = join(configDir, 'opencode.jsonc')
    const writeRates = (input: number) => writeFile(configPath, JSON.stringify({
      provider: { cpa: { models: { 'gpt-5.6-sol': { cost: { input, output: 4 } } } } }
    }))
    await writeRates(2)
    const priced = await service.getSummary(query)
    expect(priced.readAt).toBe(first.readAt)
    expect(priced.buckets).toMatchObject([
      { model: 'cpa/gpt-5.6-sol', costSource: 'modelPriced' },
      { model: 'other/gpt-5.6-sol', costUsd: 0, costSource: 'unpriced' }
    ])
    expect(priced.buckets[0].costUsd).toBeCloseTo(0.0002, 12)
    await writeRates(20)
    expect((await service.getSummary(query)).buckets[0].costUsd).toBeCloseTo(0.002, 12)
  } finally {
    await drainServices()
    fetchMock.mockRestore()
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
  }
})

test('keeps a provider fast refresh independent from a concurrent full refresh', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-concurrent-refresh-'))
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
  try {
    const userData = join(home, 'app')
    const claudeHome = join(home, '.claude')
    const projects = join(claudeHome, 'projects')
    const codexHome = join(home, '.codex')
    const sessions = join(codexHome, 'sessions')
    await mkdir(projects, { recursive: true })
    await mkdir(sessions, { recursive: true })
    const claudePath = join(projects, 'session.jsonl')
    const codexPath = join(sessions, 'rollout-fixture.jsonl')
    const claudeLine = (id: string, minute: number) => JSON.stringify({
      type: 'assistant', timestamp: `2026-11-22T11:0${minute}:00Z`, requestId: id,
      sessionId: 'claude-session',
      message: { id, model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: 10 } }
    })
    const codexJson = (minute: number, input: number) => [
      { timestamp: '2026-11-22T10:00:00Z', type: 'session_meta', payload: { id: 'codex-session' } },
      { timestamp: '2026-11-22T10:00:00Z', type: 'turn_context', payload: { model: 'gpt-5' } },
      {
        timestamp: `2026-11-22T12:0${minute}:00Z`, type: 'event_msg',
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: input, output_tokens: 5 } } }
      }
    ].map((row) => JSON.stringify(row)).join('\n') + '\n'
    await writeFile(claudePath, `${claudeLine('req-1', 1)}\n`)
    await writeFile(codexPath, codexJson(1, 50))
    const config = await readConfig(userData)
    config.accounts = [
      { id: 'claude', provider: 'claude', displayName: 'Claude', dataDir: claudeHome },
      { id: 'codex', provider: 'codex', displayName: 'Codex', dataDir: codexHome },
    ]
    await writeConfig(userData, config)
    const service = testService({
      home, env: {}, userData, now: () => Date.parse('2026-11-24T00:00:00Z'),
      bundledSnapshot: resolve('resources/models-dev-snapshot.json')
    })
    const query = { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'UTC' }
    const first = await service.getSummary(query, true)
    expect(first.buckets.find(bucket => bucket.provider === 'claude')?.records).toBe(1)
    expect(first.buckets.find(bucket => bucket.provider === 'codex')?.records).toBe(1)

    await writeFile(claudePath, `${claudeLine('req-1', 1)}\n${claudeLine('req-2', 2)}\n`)
    await writeFile(codexPath, codexJson(1, 50) + codexJson(2, 70).split('\n')[2] + '\n')

    // Stage 1 and the background full scan overlap deliberately.
    const [fast, full] = await Promise.all([
      service.getSummary(query, true, 'claude'),
      service.getSummary(query, true),
    ])
    expect(fast.buckets.find(bucket => bucket.provider === 'claude')?.records).toBe(2)
    expect(full.buckets.find(bucket => bucket.provider === 'claude')?.records).toBe(2)
    expect(full.buckets.find(bucket => bucket.provider === 'codex')?.records).toBe(2)
    const settled = await service.getSummary(query)
    expect(settled.buckets.find(bucket => bucket.provider === 'claude')?.records).toBe(2)
    expect(settled.buckets.find(bucket => bucket.provider === 'codex')?.records).toBe(2)
  } finally {
    await drainServices()
    fetchMock.mockRestore()
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
  }
})

test('scans a directly selected Antigravity conversations directory and keeps anonymous OpenCode usage cached', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-direct-'))
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
  try {
    const userData = join(home, 'app')
    const profile = join(home, '.gemini', 'antigravity')
    const conversations = join(profile, 'conversations')
    const openCode = join(home, 'opencode')
    const messages = join(openCode, 'storage', 'message', 'legacy')
    await mkdir(conversations, { recursive: true })
    await mkdir(messages, { recursive: true })
    const db = new DatabaseSync(join(conversations, 'trajectory.db'))
    try {
      db.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB)')
      // Generation: model ID 1071, 15 input tokens; timestamp falls back to DB mtime.
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, Buffer.from('0a0718af082202100f', 'hex'))
    } finally { db.close() }
    const now = Date.now()
    const day = new Date(now).toISOString().slice(0, 10)
    await writeFile(join(messages, 'msg.json'), JSON.stringify({
      role: 'assistant', modelID: 'gpt-5.4', time: { created: now }, tokens: { input: 25 }
    }))
    const config = await readConfig(userData)
    config.accounts = [{ id: 'direct', provider: 'antigravity', displayName: 'Direct', dataDir: conversations }]
    await writeConfig(userData, config)
    const options = { userData, bundledSnapshot: resolve('resources/models-dev-snapshot.json'), home,
      env: { ANTIGRAVITY_DATA_DIR: join(home, 'missing'), OPENCODE_DATA_DIR: openCode } }
    const query = { sinceDay: day, untilDay: day, timeZone: 'UTC' }
    const first = await testService(options).getSummary(query, true)
    expect(first.buckets.find(bucket => bucket.provider === 'antigravity')).toMatchObject({
      records: 1, totals: { uncachedInputTokens: 15 }
    })
    expect(first.buckets.find(bucket => bucket.provider === 'opencode')).toMatchObject({
      records: 1, sessions: 0, totals: { uncachedInputTokens: 25 }
    })
    expect(first.sources.find(source => source.provider === 'opencode')?.distinctSessions).toBe(0)
    await waitForShard(userData, 'opencode', (files) => shardRecords(files) === 1)
    const cached = await testService(options).getSummary(query)
    expect(cached.sources.find(source => source.provider === 'opencode')).toMatchObject({
      scannedFiles: 0, skippedFiles: 1, distinctSessions: 0
    })
    expect(cached.buckets).toEqual(first.buckets)
    const withNative = await testService({ ...options, env: { ...options.env, ANTIGRAVITY_DATA_DIR: profile } }).getSummary(query, true)
    expect(withNative.buckets.find(bucket => bucket.provider === 'antigravity')?.records).toBe(1)
  } finally {
    await drainServices()
    fetchMock.mockRestore()
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
  }
})

test('scans disabled native Antigravity history but skips disabled manual directories', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-disabled-'))
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
  try {
    const userData = join(home, 'app')
    const native = join(home, '.gemini', 'antigravity')
    const manual = join(home, 'manual')
    for (const dir of [native, manual]) {
      const conversations = join(dir, 'conversations')
      await mkdir(conversations, { recursive: true })
      const db = new DatabaseSync(join(conversations, `${dir === native ? 'native' : 'manual'}.db`))
      try {
        db.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB)')
        db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, Buffer.from(
          dir === native ? '0a0718af082202100f' : '0a0718af082202101e', 'hex'
        ))
      } finally { db.close() }
    }
    const config = await readConfig(userData)
    config.accounts = [{ id: 'manual', provider: 'antigravity', displayName: 'Manual', dataDir: manual }]
    const options = { home, env: {}, userData, bundledSnapshot: resolve('resources/models-dev-snapshot.json') }
    const discovered = await discoverAccounts(config, options)
    const nativeAccount = discovered.find(account => account.provider === 'antigravity' && account.origin === 'native')!
    config.accountPreferences = { [nativeAccount.id]: { enabled: false }, manual: { enabled: false } }
    await writeConfig(userData, config)
    const day = new Date().toISOString().slice(0, 10)
    const summary = await testService(options).getSummary({ sinceDay: day, untilDay: day, timeZone: 'UTC' }, true)
    expect(summary.sources.find(source => source.provider === 'antigravity')).toMatchObject({ scannedFiles: 1 })
    expect(summary.buckets).toHaveLength(1)
    expect(summary.buckets[0]).toMatchObject({
      provider: 'antigravity', records: 1, totals: { uncachedInputTokens: 15 }
    })
  } finally {
    await drainServices()
    fetchMock.mockRestore()
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
  }
})

test('inventories every retained model across providers and excludes priced ones from unpricedModels', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-inventory-'))
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
  try {
    const userData = join(home, 'app')
    const claudeHome = join(home, '.claude')
    const projects = join(claudeHome, 'projects')
    const openCode = join(home, 'opencode')
    const messages = join(openCode, 'storage', 'message', 'legacy')
    const codexHome = join(home, '.codex')
    const sessions = join(codexHome, 'sessions')
    const conversations = join(home, '.gemini', 'antigravity', 'conversations')
    await mkdir(projects, { recursive: true })
    await mkdir(messages, { recursive: true })
    await mkdir(sessions, { recursive: true })
    await mkdir(conversations, { recursive: true })
    const old = '2026-09-01T10:00:00Z'
    const dbPath = join(conversations, 'inventory.db')
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB)')
      // Generation model 1035 (Claude Sonnet 4.6), with 15 input tokens.
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, Buffer.from('0a07188b082202100f', 'hex'))
    } finally { db.close() }
    await utimes(dbPath, new Date(old), new Date(old))
    await writeFile(join(sessions, 'rollout-inventory.jsonl'), [
      { timestamp: old, type: 'session_meta', payload: { id: 'codex-session' } },
      // `openai/gpt-5` was retired upstream on 2026-12-20; a current first-party
      // model keeps this fixture's intent: priced bare, unpriced behind a prefix.
      { timestamp: old, type: 'turn_context', payload: { model: 'gpt-5.6-sol' } },
      { timestamp: old, type: 'event_msg', payload: {
        type: 'token_count', info: { last_token_usage: { input_tokens: 30, output_tokens: 5 } }
      } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n')
    const claudeLine = (timestamp: string, model: string, id: string, costUSD?: number) => JSON.stringify({
      type: 'assistant', timestamp, requestId: id, sessionId: 'claude-session',
      ...(costUSD === undefined ? {} : { costUSD }),
      message: { id, model, usage: { input_tokens: 100, output_tokens: 10 } },
    })
    await writeFile(join(projects, 'inventory.jsonl'), [
      claudeLine('2026-11-22T11:00:00Z', 'claude-sonnet-4-6', 'recent'),
      // The same unpriced model appears twice: an explicit $0 report first, then a copy
      // with no reported total, which must still mark the model as unpriced.
      claudeLine('2026-09-01T10:00:00Z', 'retired-model-x', 'old-zero', 0),
      claudeLine('2026-09-01T11:00:00Z', 'retired-model-x', 'old-unpriced'),
      claudeLine('2026-08-23T11:00:00Z', 'expired-model-x', 'expired'),
    ].join('\n') + '\n')
    await writeFile(join(messages, 'old.json'), JSON.stringify({
      role: 'assistant', providerID: 'CPA', modelID: 'gpt-5.6-sol',
      time: { created: Date.parse('2026-09-02T11:00:00Z') }, tokens: { input: 100 }, cost: 0.5,
    }))
    const config = await readConfig(userData)
    config.accounts = [
      { id: 'claude', provider: 'claude', displayName: 'Claude', dataDir: claudeHome },
      { id: 'codex', provider: 'codex', displayName: 'Codex', dataDir: codexHome },
    ]
    await writeConfig(userData, config)
    const options = {
      home, env: { OPENCODE_DATA_DIR: openCode }, userData, now: () => Date.parse('2026-11-24T00:00:00Z'),
      bundledSnapshot: resolve('resources/models-dev-snapshot.json'),
    }
    const query = { sinceDay: '2026-11-22', untilDay: '2026-11-24', timeZone: 'UTC' }
    const summary = await testService(options).getSummary(query, true)
    // The request window only sees the recent turn, but the inventory reaches the retained 92 days.
    expect(summary.buckets).toMatchObject([{ model: 'claude-sonnet-4-6', records: 1 }])
    expect(summary.seenModels).toEqual(['claude-sonnet-4-6', 'cpa/gpt-5.6-sol', 'gpt-5.6-sol', 'retired-model-x'])
    expect(summary.unpricedModels).toEqual(['cpa/gpt-5.6-sol', 'retired-model-x'])
    expect(summary.seenModelTokens).toEqual({
      'claude-sonnet-4-6': 125, 'cpa/gpt-5.6-sol': 100, 'gpt-5.6-sol': 35, 'retired-model-x': 220,
    })

    config.priceOverrides = { 'retired-model-x': { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2 } }
    await writeConfig(userData, config)
    const partlyPriced = await testService(options).getSummary(query, true)
    expect(partlyPriced.seenModels).toEqual(summary.seenModels)
    expect(partlyPriced.unpricedModels).toEqual(['cpa/gpt-5.6-sol'])

    config.priceOverrides = {
      ...config.priceOverrides,
      'cpa/gpt-5.6-sol': { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2 },
    }
    await writeConfig(userData, config)
    const fullyPriced = await testService(options).getSummary(query, true)
    expect(fullyPriced.seenModels).toEqual(summary.seenModels)
    expect(fullyPriced.unpricedModels).toEqual([])
    expect(fullyPriced.seenModelTokens).toEqual(summary.seenModelTokens)
  } finally {
    await drainServices()
    fetchMock.mockRestore()
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
  }
})

type Fixture = { home: string; userData: string; transcript: string; options: Parameters<typeof createUsageService>[0] }

const transcript = (lines: readonly [string, string][]): string => lines.map(([id, timestamp]) => JSON.stringify({
  type: 'assistant', timestamp, requestId: id, sessionId: 'claude-session',
  message: { id, model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: 10 } },
})).join('\n') + '\n'

async function claudeFixture(prefix: string): Promise<Fixture> {
  const home = await mkdtemp(join(tmpdir(), prefix))
  const userData = join(home, 'app')
  const projects = join(home, '.claude', 'projects')
  await mkdir(projects, { recursive: true })
  const transcriptPath = join(projects, 'session.jsonl')
  await writeFile(transcriptPath, transcript([['req-1', '2026-11-22T11:00:00Z']]))
  const config = await readConfig(userData)
  config.accounts = [{ id: 'claude', provider: 'claude', displayName: 'Claude', dataDir: join(home, '.claude') }]
  await writeConfig(userData, config)
  return {
    home, userData, transcript: transcriptPath,
    options: {
      home, env: {}, userData, now: () => Date.parse('2026-11-24T00:00:00Z'),
      bundledSnapshot: resolve('resources/models-dev-snapshot.json'),
    },
  }
}

test('warmup shares the first full scan with the first summary', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
  const fixture = await claudeFixture('usage-warmup-')
  try {
    const clock = Date.parse('2026-11-24T00:00:00Z')
    let scans = 0
    // Upgrade fixture: the legacy monolith must be split after the summary,
    // not while the cold summary is being computed.
    const monolith = join(fixture.userData, 'scan-cache.json')
    await writeFile(monolith, JSON.stringify({ version: 4, files: {} }))
    const service = testService({ ...fixture.options, now: () => { scans++; return clock } })
    const query = { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'UTC' }
    const warm = service.warmup()
    const summary = await service.getSummary(query, true)
    expect(existsSync(monolith)).toBe(true)
    await warm
    // One scan served the prewarm and the first UI request.
    expect(scans).toBe(1)
    expect(summary.sources.find(source => source.provider === 'claude')).toMatchObject({ scannedFiles: 1 })
    expect(summary.buckets).toHaveLength(1)
    await service.getSummary(query)
    expect(scans).toBe(1)
    await waitForShard(fixture.userData, 'claude', (files) => shardRecords(files) === 1)
    // The deferred legacy split retires the monolith only after the shard write.
    await waitForRemoval(monolith)
  } finally {
    await drainServices()
    fetchMock.mockRestore()
    await rm(fixture.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
  }
})

test('returns before the background shard write and then persists only dirty providers', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
  const fixture = await claudeFixture('usage-shards-')
  try {
    const service = testService(fixture.options)
    const query = { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'UTC' }
    const first = await service.getSummary(query, true)
    expect(first.buckets).toHaveLength(1)
    // The write is deferred behind a short quiet window so the worker can post
    // the summary first. A synchronous stat cannot observe it yet.
    expect(() => statSync(shardPath(fixture.userData, 'claude'))).toThrow()
    await waitForShard(fixture.userData, 'claude', (files) => shardRecords(files) === 1)
    // The background write must have completed before disk JSON is inspected.
    await service.drain()
    const shard = JSON.parse(await readFile(shardPath(fixture.userData, 'claude'), 'utf8'))
    expect(shard.version).toBe(4)
    expect(Object.keys(shard.files)).toHaveLength(1)

    // An unchanged refresh writes nothing and is served from memory.
    const firstStat = await stat(shardPath(fixture.userData, 'claude'))
    await service.getSummary(query, true)
    expect((await stat(shardPath(fixture.userData, 'claude'))).mtimeMs).toBe(firstStat.mtimeMs)

    await writeFile(fixture.transcript, transcript([
      ['req-1', '2026-11-22T11:00:00Z'], ['req-2', '2026-11-22T11:01:00Z'],
    ]))
    const refreshed = await service.getSummary(query, true, 'claude')
    expect(refreshed.buckets.find(bucket => bucket.provider === 'claude')?.records).toBe(2)
    await waitForShard(fixture.userData, 'claude', (files) => shardRecords(files) === 2)

    // A fresh worker reads the dirty shard and skips untouched files.
    const fresh = await testService(fixture.options).getSummary(query)
    expect(fresh.sources.find(source => source.provider === 'claude')).toMatchObject({
      scannedFiles: 0, skippedFiles: 1,
    })
    expect(fresh.buckets.find(bucket => bucket.provider === 'claude')?.records).toBe(2)

    // Shard files disappearing does not force this worker to re-read disk.
    await rm(shardPath(fixture.userData, 'claude'), { force: true })
    const memory = await service.getSummary(query, true)
    expect(memory.sources.find(source => source.provider === 'claude')).toMatchObject({
      scannedFiles: 0, skippedFiles: 1,
    })
    expect(memory.buckets.find(bucket => bucket.provider === 'claude')?.records).toBe(2)
  } finally {
    await drainServices()
    fetchMock.mockRestore()
    await rm(fixture.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
  }
})

test('coalesces overlapping provider refreshes into one newest shard write', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
  const fixture = await claudeFixture('usage-coalesce-')
  try {
    const service = testService(fixture.options)
    const query = { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'UTC' }
    await service.getSummary(query, true)
    await waitForShard(fixture.userData, 'claude', (files) => shardRecords(files) === 1)

    await writeFile(fixture.transcript, transcript([
      ['req-1', '2026-11-22T11:00:00Z'], ['req-2', '2026-11-22T11:01:00Z'],
    ]))
    await Promise.all([
      service.getSummary(query, true, 'claude'),
      service.getSummary(query, true, 'claude'),
    ])
    const merged = await waitForShard(fixture.userData, 'claude', (files) => shardRecords(files) === 2)
    // The coalesced metadata assertion uses the completed in-memory snapshot,
    // so no disk read can race a rename.
    expect(Object.keys(merged)).toHaveLength(1)

    await writeFile(fixture.transcript, transcript([
      ['req-1', '2026-11-22T11:00:00Z'], ['req-2', '2026-11-22T11:01:00Z'], ['req-3', '2026-11-22T11:02:00Z'],
    ]))
    await service.getSummary(query, true, 'claude')
    await waitForShard(fixture.userData, 'claude', (files) => shardRecords(files) === 3)
  } finally {
    await drainServices()
    fetchMock.mockRestore()
    await rm(fixture.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
  }
})

test('keeps the snapshot and disk shard coherent when a stale full scan overlaps a provider refresh', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
  const fixture = await claudeFixture('usage-race-')
  try {
    const query = { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'UTC' }
    await writeFile(fixture.transcript, transcript([
      ['req-1', '2026-11-22T11:00:00Z'], ['req-2', '2026-11-22T11:01:00Z'],
    ]))
    const service = testService(fixture.options)
    expect((await service.getSummary(query, true)).buckets.find(bucket => bucket.provider === 'claude')?.records).toBe(2)
    await waitForShard(fixture.userData, 'claude', (files) => shardRecords(files) === 2)

    // Touch only the timestamp so the next full scan must re-read the same bytes.
    await utimes(fixture.transcript, new Date(), new Date())

    let onReached!: () => void
    let release!: () => void
    const reached = new Promise<void>((done) => { onReached = done; })
    const released = new Promise<void>((done) => { release = done; })
    claudeGate.onReached = onReached
    claudeGate.wait = () => released
    claudeGate.release = release
    claudeGate.armed = true

    // The full scan starts first and parks after capturing the older two records.
    const full = service.getSummary(query, true)
    await reached

    // The transcript moves to three records while the full scan is parked.
    await writeFile(fixture.transcript, transcript([
      ['req-1', '2026-11-22T11:00:00Z'], ['req-2', '2026-11-22T11:01:00Z'],
      ['req-3', '2026-11-22T11:02:00Z'],
    ]))
    const local = await service.getSummary(query, true, 'claude')
    expect(local.buckets.find(bucket => bucket.provider === 'claude')?.records).toBe(3)

    // Release the stale full scan: it must not overwrite the accepted 3-record map.
    release()
    const stale = await full
    expect(stale.buckets.find(bucket => bucket.provider === 'claude')?.records).toBe(3)
    const settled = await service.getSummary(query)
    expect(settled.buckets.find(bucket => bucket.provider === 'claude')?.records).toBe(3)

    await waitForSettledShard(fixture.userData, 'claude', 3)
    // A fresh worker sees the same snapshot from disk, so memory and shards agree.
    const fresh = await testService(fixture.options).getSummary(query)
    expect(fresh.buckets.find(bucket => bucket.provider === 'claude')?.records).toBe(3)
    expect(fresh.sources.find(source => source.provider === 'claude')).toMatchObject({ scannedFiles: 0, skippedFiles: 1 })
  } finally {
    await drainServices()
    fetchMock.mockRestore()
    await rm(fixture.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
  }
})

test('assembles concurrently scanned providers in canonical order', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
  const home = await mkdtemp(join(tmpdir(), 'usage-order-'))
  try {
    const userData = join(home, 'app')
    const claudeHome = join(home, '.claude')
    const projects = join(claudeHome, 'projects')
    const codexHome = join(home, '.codex')
    const sessions = join(codexHome, 'sessions')
    await mkdir(projects, { recursive: true })
    await mkdir(sessions, { recursive: true })
    await writeFile(join(projects, 'session.jsonl'), transcript([['req-1', '2026-11-22T11:00:00Z']]))
    await writeFile(join(sessions, 'rollout-order.jsonl'), [
      { timestamp: '2026-11-22T10:00:00Z', type: 'session_meta', payload: { id: 'codex-session' } },
      { timestamp: '2026-11-22T10:00:00Z', type: 'turn_context', payload: { model: 'gpt-5' } },
      { timestamp: '2026-11-22T12:00:00Z', type: 'event_msg', payload: {
        type: 'token_count', info: { last_token_usage: { input_tokens: 50, output_tokens: 5 } },
      } },
    ].map((row) => JSON.stringify(row)).join('\n') + '\n')
    const config = await readConfig(userData)
    // Reverse configuration order must not leak into the output order.
    config.accounts = [
      { id: 'codex', provider: 'codex', displayName: 'Codex', dataDir: codexHome },
      { id: 'claude', provider: 'claude', displayName: 'Claude', dataDir: claudeHome },
    ]
    await writeConfig(userData, config)
    const summary = await testService({
      home, env: {}, userData, now: () => Date.parse('2026-11-24T00:00:00Z'),
      bundledSnapshot: resolve('resources/models-dev-snapshot.json'),
    }).getSummary({ sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'UTC' }, true)
    expect(summary.sources.map(source => source.provider)).toEqual([
      'antigravity', 'opencode', 'codex', 'claude',
    ])
    expect(summary.buckets.map(bucket => bucket.provider)).toEqual(['claude', 'codex'])
    await waitForShard(userData, 'claude', (files) => shardRecords(files) >= 1)
    await waitForShard(userData, 'codex', (files) => shardRecords(files) >= 1)
  } finally {
    await drainServices()
    fetchMock.mockRestore()
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
  }
})

test('cold OpenCode provider refresh keeps the following window read on OpenCode only', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
  const home = await mkdtemp(join(tmpdir(), 'usage-provider-only-'))
  try {
    const userData = join(home, 'app')
    const opencodeDir = join(home, 'opencode-data')
    const claudeHome = join(home, '.claude')
    const projects = join(claudeHome, 'projects')
    await mkdir(opencodeDir, { recursive: true })
    await mkdir(projects, { recursive: true })
    await writeFile(join(opencodeDir, 'opencode.db'), 'sqlite-placeholder')
    await writeFile(join(projects, 'session.jsonl'), transcript([['req-1', '2026-11-22T11:00:00Z']]))
    const config = await readConfig(userData)
    config.accounts = [
      { id: 'opencode', provider: 'opencode', displayName: 'OpenCode', dataDir: opencodeDir },
      { id: 'claude', provider: 'claude', displayName: 'Claude', dataDir: claudeHome },
    ]
    await writeConfig(userData, config)
    const record: UsageRecord = {
      provider: 'opencode', model: 'opencode/gpt-5.6-sol', timestampMs: Date.parse('2026-11-22T11:00:00Z'),
      sessionId: 'session', speed: 'standard', reportedCostUsd: null, dedupeKey: 'opencode:a',
      totals: { ...EMPTY_TOTALS, uncachedInputTokens: 100 },
    }
    const reader: OpenCodeWindowReader = {
      async read(_file, _cutoffMs, windowStartMs) {
        return {
          mode: 'replace', records: [record], cursors: {}, readerVersion: OPENCODE_READER_VERSION,
          complete: windowStartMs === undefined,
        }
      },
      async terminate() { /* no child in tests */ },
    }
    const service = testService({
      home, env: {}, userData, now: () => Date.parse('2026-11-24T00:00:00Z'),
      bundledSnapshot: resolve('resources/models-dev-snapshot.json'),
      openCodeReader: reader,
    })
    const providerQuery = { sinceDay: '2026-10-25', untilDay: '2026-11-24', timeZone: 'UTC' }
    const refreshed = await service.getSummary(providerQuery, true, 'opencode')
    expect(refreshed.sources.map(source => source.provider)).toEqual(['opencode'])
    expect(refreshed.buckets.find(bucket => bucket.provider === 'opencode')?.records).toBe(1)

    const windowQuery = {
      ...providerQuery, resolution: 'hour' as const,
      sinceTime: '2026-11-22T00:00:00.000Z', untilTime: '2026-11-22T12:00:00.000Z',
    }
    const windowed = await service.getSummary(windowQuery, false, 'opencode')
    expect(windowed.sources.map(source => source.provider)).toEqual(['opencode'])
    expect(windowed.buckets.find(bucket => bucket.provider === 'opencode')?.records).toBe(1)

    expect(cacheReads.full).toBe(0)
    expect(cacheReads.providers.length).toBeGreaterThan(0)
    expect(cacheReads.providers.every(provider => provider === 'opencode')).toBe(true)
  } finally {
    await drainServices()
    fetchMock.mockRestore()
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
  }
})

test('cold narrow OpenCode provider refresh reads only its shard, writes nothing, and answers the next window read', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
  const home = await mkdtemp(join(tmpdir(), 'usage-provider-narrow-'))
  try {
    const userData = join(home, 'app')
    const opencodeDir = join(home, 'opencode-data')
    await mkdir(opencodeDir, { recursive: true })
    await writeFile(join(opencodeDir, 'opencode.db'), 'sqlite-placeholder')
    const config = await readConfig(userData)
    config.accounts = [{ id: 'opencode', provider: 'opencode', displayName: 'OpenCode', dataDir: opencodeDir }]
    await writeConfig(userData, config)
    const record: UsageRecord = {
      provider: 'opencode', model: 'opencode/gpt-5.6-sol', timestampMs: Date.parse('2026-11-20T11:00:00Z'),
      sessionId: 'session', speed: 'standard', reportedCostUsd: null, dedupeKey: 'opencode:a',
      totals: { ...EMPTY_TOTALS, uncachedInputTokens: 100 },
    }
    const reads: (number | undefined)[] = []
    const reader: OpenCodeWindowReader = {
      async read(_file, _cutoffMs, windowStartMs) {
        reads.push(windowStartMs)
        return {
          mode: 'replace', records: [record], cursors: {}, readerVersion: OPENCODE_READER_VERSION,
          complete: windowStartMs === undefined,
        }
      },
      async terminate() { /* no child in tests */ },
    }
    const service = testService({
      home, env: {}, userData, now: () => Date.parse('2026-11-24T00:00:00Z'),
      bundledSnapshot: resolve('resources/models-dev-snapshot.json'),
      openCodeReader: reader,
    })
    // A 30-day panel request is still a narrow two-phase window.
    const narrowQuery = { sinceDay: '2026-10-26', untilDay: '2026-11-24', timeZone: 'UTC' }
    const panel = await service.getSummaryPanel(narrowQuery, {
      refresh: true, refreshProvider: 'opencode', twoPhase: true,
    })
    expect(reads).toEqual([Date.parse('2026-10-26T00:00:00Z')])
    expect(panel.summary.buckets.find(bucket => bucket.provider === 'opencode')?.records).toBe(1)
    // Only the OpenCode shard was loaded, never the four-shard cold read.
    expect(cacheReads.full).toBe(0)
    expect(cacheReads.providers.length).toBeGreaterThan(0)
    expect(cacheReads.providers.every(provider => provider === 'opencode')).toBe(true)
    // A real window read is memory-only: the OpenCode shard is never written.
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(existsSync(join(userData, 'scan-cache-opencode.json'))).toBe(false)

    // The immediately following exact-hour read reuses the narrow result.
    const hourly = {
      sinceDay: '2026-11-20', untilDay: '2026-11-24', timeZone: 'UTC', resolution: 'hour' as const,
      sinceTime: '2026-11-20T00:00:00.000Z', untilTime: '2026-11-22T00:00:00.000Z',
    }
    const windowed = await service.getSummary(hourly, false, 'opencode')
    expect(windowed.buckets.find(bucket => bucket.provider === 'opencode')?.records).toBe(1)
    expect(reads).toHaveLength(1)

    await service.drain()
    expect(existsSync(join(userData, 'scan-cache-opencode.json'))).toBe(false)
  } finally {
    await drainServices()
    fetchMock.mockRestore()
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
  }
})

test('a same-day Antigravity file change does not rerun the whole-cache prune', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
  const home = await mkdtemp(join(tmpdir(), 'usage-ag-daily-'))
  try {
    const userData = join(home, 'app')
    const agDir = join(home, 'antigravity')
    const convDir = join(agDir, 'conversations')
    await mkdir(convDir, { recursive: true })
    const write = (file: string, hex: string, append = false) => {
      const db = new DatabaseSync(file)
      try {
        if (append) {
          db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(2, Buffer.from(hex, 'hex'))
        } else {
          db.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB)')
          db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, Buffer.from(hex, 'hex'))
        }
      } finally { db.close() }
    }
    const first = join(convDir, 'first.db')
    const second = join(convDir, 'second.db')
    write(first, '0a0718af082202100f')
    write(second, '0a0718bb082202100f')
    const config = await readConfig(userData)
    config.accounts = [{ id: 'ag', provider: 'antigravity', displayName: 'Antigravity', dataDir: agDir }]
    await writeConfig(userData, config)
    let clock = Date.parse('2026-12-20T12:00:00Z')
    const service = testService({
      home, env: {}, userData, now: () => clock,
      bundledSnapshot: resolve('resources/models-dev-snapshot.json'),
    })
    const query = { sinceDay: '2026-12-01', untilDay: '2026-12-20', timeZone: 'UTC' }
    await service.getSummary(query, true)
    // The day's first pass prunes the whole cache once per cached database.
    expect(antigravityWork.compactions).toBe(2)

    // Same day, one database changes: it is re-read (and compacted by the
    // reader), but the whole-cache prune must not run again.
    clock += 60 * 60 * 1000
    write(first, '0a0718c7082202100f', true)
    const refreshed = await service.getSummary(query, true)
    expect(refreshed.buckets.some(bucket => bucket.provider === 'antigravity')).toBe(true)
    expect(antigravityWork.compactions).toBe(2)
  } finally {
    await drainServices()
    fetchMock.mockRestore()
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
  }
})

test('stale cold single-provider scan does not overwrite a newer full refresh', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
  const home = await mkdtemp(join(tmpdir(), 'usage-provider-race-'))
  try {
    const userData = join(home, 'app')
    const opencodeDir = join(home, 'opencode-data')
    await mkdir(opencodeDir, { recursive: true })
    await writeFile(join(opencodeDir, 'opencode.db'), 'sqlite-placeholder')
    const config = await readConfig(userData)
    config.accounts = [
      { id: 'opencode', provider: 'opencode', displayName: 'OpenCode', dataDir: opencodeDir },
    ]
    await writeConfig(userData, config)

    let releaseFirst!: () => void
    let firstStarted!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    const firstEntered = new Promise<void>((resolve) => { firstStarted = resolve })
    let calls = 0
    const staleRecord: UsageRecord = {
      provider: 'opencode', model: 'opencode/gpt-5.6-sol', timestampMs: Date.parse('2026-11-22T11:00:00Z'),
      sessionId: 'stale', speed: 'standard', reportedCostUsd: null, dedupeKey: 'opencode:stale',
      totals: { ...EMPTY_TOTALS, uncachedInputTokens: 10 },
    }
    const freshRecord: UsageRecord = {
      provider: 'opencode', model: 'opencode/gpt-5.6-sol', timestampMs: Date.parse('2026-11-22T11:00:00Z'),
      sessionId: 'fresh', speed: 'standard', reportedCostUsd: null, dedupeKey: 'opencode:fresh',
      totals: { ...EMPTY_TOTALS, uncachedInputTokens: 999 },
    }
    const reader: OpenCodeWindowReader = {
      async read(_file, _cutoffMs, windowStartMs) {
        const call = ++calls
        if (call === 1) {
          firstStarted()
          await firstGate
          return {
            mode: 'replace', records: [staleRecord], cursors: {},
            readerVersion: OPENCODE_READER_VERSION, complete: windowStartMs === undefined,
          }
        }
        return {
          mode: 'replace', records: [freshRecord], cursors: {},
          readerVersion: OPENCODE_READER_VERSION, complete: windowStartMs === undefined,
        }
      },
      async terminate() { /* no child in tests */ },
    }
    const service = testService({
      home, env: {}, userData, now: () => Date.parse('2026-11-24T00:00:00Z'),
      bundledSnapshot: resolve('resources/models-dev-snapshot.json'),
      openCodeReader: reader,
    })
    const query = { sinceDay: '2026-10-25', untilDay: '2026-11-24', timeZone: 'UTC' }
    const slowSingle = service.getSummary(query, true, 'opencode')
    await firstEntered
    const full = await service.getSummary(query, true)
    expect(full.buckets.find(bucket => bucket.provider === 'opencode')?.totals.uncachedInputTokens).toBe(999)
    releaseFirst()
    await slowSingle

    const after = await service.getSummary(query, false)
    expect(after.buckets.find(bucket => bucket.provider === 'opencode')?.totals.uncachedInputTokens).toBe(999)
  } finally {
    await drainServices()
    fetchMock.mockRestore()
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
  }
})

test('prunes expired Antigravity components while preserving transitive bridges and model catalog', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
  const home = await mkdtemp(join(tmpdir(), 'usage-ag-prune-'))
  try {
    const userData = join(home, 'app')
    const agDir = join(home, 'antigravity')
    const convDir = join(agDir, 'conversations')
    await mkdir(convDir, { recursive: true })
    const oldDb = join(convDir, 'old.db')
    const bridgeDb = join(convDir, 'bridge.db')
    const recentDb = join(convDir, 'recent.db')
    const createDb = (file: string) => {
      const db = new DatabaseSync(file)
      try { db.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB)') } finally { db.close() }
    }
    createDb(oldDb)
    createDb(bridgeDb)
    createDb(recentDb)

    const nowMs = Date.parse('2026-12-20T12:00:00Z')
    const oldTs = Date.parse('2026-07-01T12:00:00Z')
    const recentTs = Date.parse('2026-12-19T12:00:00Z')
    const config = await readConfig(userData)
    config.accounts = [{ id: 'ag', provider: 'antigravity', displayName: 'Antigravity', dataDir: agDir }]
    await writeConfig(userData, config)

    // Pre-populate shard with matching fingerprints so scan exercises pruning
    // of existing cached entries without re-reading the empty placeholder DBs.
    const { realpath } = await import('node:fs/promises')
    const { fileFingerprint } = await import('../src/main/usage/scanCache')
    const norm = (file: string) => process.platform === 'win32' ? file.toLowerCase() : file
    const rootKey = norm(await realpath(agDir))
    const fpOld = await fileFingerprint(oldDb, true)
    const fpBridge = await fileFingerprint(bridgeDb, true)
    const fpRecent = await fileFingerprint(recentDb, true)
    const keyOf = async (file: string) => `antigravity:${norm(await realpath(file))}`
    const oldKey = await keyOf(oldDb)
    const bridgeKey = await keyOf(bridgeDb)
    const recentKey = await keyOf(recentDb)
    await writeFile(join(userData, 'scan-cache-antigravity.json'), JSON.stringify({
      version: 4,
      files: {
        [oldKey]: {
          provider: 'antigravity', root: rootKey, fingerprint: fpOld,
          models: [[5001, 'gemini-4-neon']],
          records: [{
            provider: 'antigravity', model: 'gemini-4-neon', timestampMs: oldTs,
            sessionId: 'old', speed: 'standard', reportedCostUsd: null, dedupeKey: 'antigravity:11:dead',
            totals: { ...EMPTY_TOTALS, uncachedInputTokens: 500 },
            antigravity: { modelId: 5001, modelQuality: 4, timestampQuality: 2, keys: ['antigravity:11:dead'] },
          }],
        },
        [bridgeKey]: {
          provider: 'antigravity', root: rootKey, fingerprint: fpBridge,
          records: [{
            provider: 'antigravity', model: 'antigravity-model-5001', timestampMs: oldTs,
            sessionId: 'bridge', speed: 'standard', reportedCostUsd: null, dedupeKey: 'antigravity:11:live-a',
            totals: { ...EMPTY_TOTALS, uncachedInputTokens: 700 },
            antigravity: { modelId: 5001, modelQuality: 0, timestampQuality: 0, keys: ['antigravity:11:live-a'] },
          }],
        },
        [recentKey]: {
          provider: 'antigravity', root: rootKey, fingerprint: fpRecent,
          records: [
            {
              provider: 'antigravity', model: 'antigravity-model-5001', timestampMs: recentTs,
              sessionId: 'recent', speed: 'standard', reportedCostUsd: null, dedupeKey: 'antigravity:11:live-a',
              totals: { ...EMPTY_TOTALS, outputTokens: 20 },
              antigravity: { modelId: 5001, modelQuality: 0, timestampQuality: 2, keys: ['antigravity:11:live-a'] },
            },
            {
              provider: 'antigravity', model: 'antigravity-model-5001', timestampMs: recentTs,
              sessionId: 'recent', speed: 'standard', reportedCostUsd: null, dedupeKey: 'antigravity:11:live-a',
              totals: { ...EMPTY_TOTALS, outputTokens: 25 },
              antigravity: { modelId: 5001, modelQuality: 0, timestampQuality: 2, keys: ['antigravity:11:live-a'] },
            },
          ],
        },
      },
    }), 'utf8')

    const service = testService({
      home, env: {}, userData, now: () => nowMs,
      bundledSnapshot: resolve('resources/models-dev-snapshot.json'),
    })
    const summary = await service.getSummary({ sinceDay: '2026-12-01', untilDay: '2026-12-20', timeZone: 'UTC' }, true)
    // Bridge record supplies uncachedInputTokens=700, old DB supplies model catalog 5001 -> gemini-4-neon.
    const bucket = summary.buckets.find(item => item.provider === 'antigravity')
    expect(bucket?.model).toBe('gemini-4-neon')
    expect(bucket?.totals.uncachedInputTokens).toBe(700)
    expect(bucket?.totals.outputTokens).toBe(25)

    await waitForShard(userData, 'antigravity', (files) => files[oldKey]?.records.length === 0)
    const shard = JSON.parse(await readFile(join(userData, 'scan-cache-antigravity.json'), 'utf8'))
    // Expired DB keeps its fingerprint and model catalog, but drops its dead record.
    expect(shard.files[oldKey].records).toEqual([])
    expect(shard.files[oldKey].models).toEqual([[5001, 'gemini-4-neon']])
    // Transitive bridge stays alive; duplicate rows in recentDb collapse to 1.
    expect(shard.files[bridgeKey].records).toHaveLength(1)
    expect(shard.files[recentKey].records).toHaveLength(1)
  } finally {
    await drainServices()
    fetchMock.mockRestore()
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
  }
})

test('memoizes modelInventory by data revision and price object identities', () => {
  const records: UsageRecord[] = [{
    provider: 'claude', model: 'fixture-model', timestampMs: Date.parse('2026-11-22T11:00:00Z'),
    sessionId: 'fixture', speed: 'standard', dedupeKey: null, reportedCostUsd: null,
    totals: { ...EMPTY_TOTALS, uncachedInputTokens: 7 },
  }]
  const byProvider = new Map<UsageProviderKind, UsageRecord[]>([['claude', records]])
  const pricing: PricingResult = {
    rates: new Map(), status: { status: 'cached', source: 'fixture', fetchedAt: null, knownModels: 0 },
  }
  const opencodePricing = { userRates: new Map() }
  const memo = createModelInventoryCache()
  const revisions = 'antigravity:0,opencode:0,codex:0,claude:1'
  const overridesEmpty = {}

  const first = memo.get(byProvider, pricing, overridesEmpty, opencodePricing, revisions)
  expect(first.unpricedModels).toEqual(['fixture-model'])
  // A refreshed Map instance is not a different input: only the revision counts.
  expect(memo.get(new Map(byProvider), pricing, overridesEmpty, opencodePricing, revisions)).toBe(first)

  const overrides = { 'fixture-model': { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 1 } }
  const repriced = memo.get(byProvider, pricing, overrides, opencodePricing, revisions)
  expect(repriced).not.toBe(first)
  expect(repriced.unpricedModels).toEqual([])

  // Overrides are keyed by object identity, so a same-content new object misses.
  expect(memo.get(byProvider, pricing, { ...overrides }, opencodePricing, revisions)).not.toBe(repriced)

  // An official rate table swap reprices even with identical provider data.
  const rateChanged = memo.get(byProvider, { ...pricing, rates: new Map() }, overridesEmpty, opencodePricing, revisions)
  expect(rateChanged).not.toBe(repriced)
  expect(rateChanged.unpricedModels).toEqual(['fixture-model'])

  // A user-channel rate table swap also misses.
  expect(memo.get(byProvider, pricing, overridesEmpty, { userRates: new Map() }, revisions)).not.toBe(rateChanged)

  // A new provider data revision is a different snapshot.
  expect(memo.get(byProvider, pricing, overridesEmpty, opencodePricing, 'antigravity:0,opencode:0,codex:0,claude:2'))
    .not.toBe(first)
})
