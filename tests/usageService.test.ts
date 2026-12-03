import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test, vi } from 'vitest'
import { createUsageService } from '../src/main/usage/service'
import { readConfig, writeConfig } from '../src/main/configStore'
import { discoverAccounts } from '../src/main/accounts/discovery'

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
    const service = createUsageService({
      home, env: {}, userData, now: () => clock, bundledSnapshot: resolve('resources/models-dev-snapshot.json')
    })
    const query = { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'UTC' }
    const first = await service.getSummary(query)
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
    fetchMock.mockRestore()
    await rm(home, { recursive: true, force: true })
  }
})

test.skipIf(!process.env.USAGE_SMOKE_SUMMARY)('exports real local usage into an isolated smoke-test summary', async () => {
  const output = process.env.USAGE_SMOKE_SUMMARY!
  const userData = await mkdtemp(join(tmpdir(), 'usage-smoke-'))
  const now = new Date()
  const since = new Date(now.getTime() - 90 * 86_400_000)
  const isoDay = (date: Date) => date.toISOString().slice(0, 10)
  try {
    const summary = await createUsageService({ userData, bundledSnapshot: resolve('resources/models-dev-snapshot.json') })
      .getSummary({ timeZone: 'UTC', sinceDay: isoDay(since), untilDay: isoDay(now) })
    await writeFile(output, JSON.stringify(summary, null, 2))
    expect(summary.buckets.length).toBeGreaterThan(0)
    expect(summary.buckets.every(bucket => Number.isFinite(bucket.costUsd) && bucket.records > 0)).toBe(true)
  } finally {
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
    const service = createUsageService({
      home, env: { OPENCODE_DATA_DIR: openCode }, userData, bundledSnapshot: resolve('resources/models-dev-snapshot.json')
    })
    const query = { sinceDay: day, untilDay: day, timeZone: 'UTC' }
    const first = await service.getSummary(query)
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
    fetchMock.mockRestore()
    await rm(home, { recursive: true, force: true })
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
    const service = createUsageService({
      home, env: {}, userData, now: () => Date.parse('2026-11-24T00:00:00Z'),
      bundledSnapshot: resolve('resources/models-dev-snapshot.json')
    })
    const query = { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'UTC' }
    const first = await service.getSummary(query)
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
    fetchMock.mockRestore()
    await rm(home, { recursive: true, force: true })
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
    const first = await createUsageService(options).getSummary(query)
    expect(first.buckets.find(bucket => bucket.provider === 'antigravity')).toMatchObject({
      records: 1, totals: { uncachedInputTokens: 15 }
    })
    expect(first.buckets.find(bucket => bucket.provider === 'opencode')).toMatchObject({
      records: 1, sessions: 0, totals: { uncachedInputTokens: 25 }
    })
    expect(first.sources.find(source => source.provider === 'opencode')?.distinctSessions).toBe(0)
    const cached = await createUsageService(options).getSummary(query)
    expect(cached.sources.find(source => source.provider === 'opencode')).toMatchObject({
      scannedFiles: 0, skippedFiles: 1, distinctSessions: 0
    })
    expect(cached.buckets).toEqual(first.buckets)
    const withNative = await createUsageService({ ...options, env: { ...options.env, ANTIGRAVITY_DATA_DIR: profile } }).getSummary(query)
    expect(withNative.buckets.find(bucket => bucket.provider === 'antigravity')?.records).toBe(1)
  } finally {
    fetchMock.mockRestore()
    await rm(home, { recursive: true, force: true })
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
    const summary = await createUsageService(options).getSummary({ sinceDay: day, untilDay: day, timeZone: 'UTC' })
    expect(summary.sources.find(source => source.provider === 'antigravity')).toMatchObject({ scannedFiles: 1 })
    expect(summary.buckets).toHaveLength(1)
    expect(summary.buckets[0]).toMatchObject({
      provider: 'antigravity', records: 1, totals: { uncachedInputTokens: 15 }
    })
  } finally {
    fetchMock.mockRestore()
    await rm(home, { recursive: true, force: true })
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
      { timestamp: old, type: 'turn_context', payload: { model: 'gpt-5' } },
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
    const summary = await createUsageService(options).getSummary(query)
    // The request window only sees the recent turn, but the inventory reaches the retained 92 days.
    expect(summary.buckets).toMatchObject([{ model: 'claude-sonnet-4-6', records: 1 }])
    expect(summary.seenModels).toEqual(['claude-sonnet-4-6', 'cpa/gpt-5.6-sol', 'gpt-5', 'retired-model-x'])
    expect(summary.unpricedModels).toEqual(['cpa/gpt-5.6-sol', 'retired-model-x'])
    expect(summary.seenModelTokens).toEqual({
      'claude-sonnet-4-6': 125, 'cpa/gpt-5.6-sol': 100, 'gpt-5': 35, 'retired-model-x': 220,
    })

    config.priceOverrides = { 'retired-model-x': { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2 } }
    await writeConfig(userData, config)
    const partlyPriced = await createUsageService(options).getSummary(query)
    expect(partlyPriced.seenModels).toEqual(summary.seenModels)
    expect(partlyPriced.unpricedModels).toEqual(['cpa/gpt-5.6-sol'])

    config.priceOverrides = {
      ...config.priceOverrides,
      'cpa/gpt-5.6-sol': { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2 },
    }
    await writeConfig(userData, config)
    const fullyPriced = await createUsageService(options).getSummary(query)
    expect(fullyPriced.seenModels).toEqual(summary.seenModels)
    expect(fullyPriced.unpricedModels).toEqual([])
    expect(fullyPriced.seenModelTokens).toEqual(summary.seenModelTokens)
  } finally {
    fetchMock.mockRestore()
    await rm(home, { recursive: true, force: true })
  }
})
