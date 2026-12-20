import { expect, test } from 'vitest'
import { calculateLocalLedger, createLocalUsageSummaryReader } from '../src/main/channels/localLedger'
import type { LocalUsageSummaryGetter } from '../src/main/channels/localLedger'
import { localUsageLedgerDefinitionSchema } from '../src/shared/channelTypes'
import type { LocalLedgerInstanceConfig, LocalLedgerTimeRule, LocalUsageLedgerDefinition } from '../src/shared/channelTypes'
import type {
  UsageBucket,
  UsageProviderKind,
  UsageSourceStatus,
  UsageSummary,
  UsageSummaryInput,
  UsageSummaryPanelOptions,
  UsageSummaryPanelResult
} from '../src/shared/types'
import { usageSummaryInputSchema } from '../src/shared/types'
import { createUsageWindowFilter } from '../src/main/usage/aggregation'

const DAY_MS = 24 * 60 * 60 * 1000
const START = '2026-05-01T08:00:00.000Z'
const NOW = '2026-05-02T08:00:00.000Z'
const NOW_MS = Date.parse(NOW)

/* ---------------------------------------- fixtures ---------------------------------------- */

interface BucketSpec {
  model: string
  hourStart?: string
  provider?: UsageProviderKind
  uncachedInputTokens?: number
  cachedInputTokens?: number
  cacheCreationTokens?: number
  outputTokens?: number
  reasoningTokens?: number
}

function bucket(spec: BucketSpec): UsageBucket {
  return {
    day: (spec.hourStart ?? START).slice(0, 10),
    ...(spec.hourStart === undefined ? {} : { hourStart: spec.hourStart }),
    provider: spec.provider ?? 'opencode',
    model: spec.model,
    totals: {
      uncachedInputTokens: spec.uncachedInputTokens ?? 0,
      cachedInputTokens: spec.cachedInputTokens ?? 0,
      cacheCreationTokens: spec.cacheCreationTokens ?? 0,
      outputTokens: spec.outputTokens ?? 0,
      reasoningTokens: spec.reasoningTokens ?? 0
    },
    costUsd: 0,
    cacheSavingsUsd: 0,
    costSource: 'unpriced',
    records: 1,
    unpricedRecords: 0,
    sessions: 1
  }
}

function summary(
  buckets: UsageBucket[],
  status: UsageSourceStatus | 'absent' = 'ok'
): UsageSummary {
  return {
    readAt: NOW,
    timeZone: 'UTC',
    sinceDay: '2026-05-01',
    untilDay: '2026-05-02',
    buckets,
    sources: status === 'absent'
      ? []
      : [{ provider: 'opencode', status, scannedFiles: 1, skippedFiles: 0, distinctSessions: 1 }],
    pricing: { status: 'fresh', source: 'test', fetchedAt: NOW, knownModels: 0 },
    scanDurationMs: 1,
    modelPrices: {}
  } as UsageSummary
}

interface RateSpec {
  inputPerMillion: string
  outputPerMillion: string
  cacheReadPerMillion?: string
  cacheWritePerMillion?: string
  timeRules?: LocalLedgerTimeRule[]
}

function definition(
  rates: Record<string, RateSpec>,
  overrides: { modelPrefix?: string; currency?: 'CNY' | 'USD' } = {}
): LocalUsageLedgerDefinition {
  return {
    schemaVersion: 1,
    kind: 'local_usage_ledger',
    id: 'local-opencsg',
    version: '1.0.0',
    name: 'OpenCSG',
    color: '#123456',
    iconKey: 'generic',
    refreshIntervalSec: 3600,
    currency: overrides.currency ?? 'CNY',
    ledger: {
      sourceProvider: 'opencode',
      modelPrefix: overrides.modelPrefix ?? 'opencsg/',
      rates
    }
  } as unknown as LocalUsageLedgerDefinition
}

function config(overrides: Partial<{ startedAt: string; initialBalanceCents: string }> = {}): LocalLedgerInstanceConfig {
  return {
    startedAt: overrides.startedAt ?? START,
    initialBalanceCents: overrides.initialBalanceCents ?? '10000'
  } as unknown as LocalLedgerInstanceConfig
}

/** Two-model fixture whose exact spend is ¥12.34 from a ¥100.00 baseline. */
function twelveThirtyFourDefinition(): LocalUsageLedgerDefinition {
  return definition({
    // Mixed case plus an effort suffix prove the lookup normalizes like aggregation.
    'DeepSeek-V3.2': {
      inputPerMillion: '2.0000',
      outputPerMillion: '8.0000',
      cacheReadPerMillion: '0.5000',
      cacheWritePerMillion: '2.5000'
    },
    'qwen3-32b': {
      inputPerMillion: '1.5',
      outputPerMillion: '6',
      cacheWritePerMillion: '2'
    }
  })
}

function twelveThirtyFourSummary(): UsageSummary {
  return summary([
    bucket({
      model: 'opencsg/deepseek-v3.2-thinking',
      hourStart: '2026-05-01T09:00:00.000Z',
      uncachedInputTokens: 1_000_000,
      cachedInputTokens: 2_000_000,
      cacheCreationTokens: 400_000,
      outputTokens: 500_000
    }),
    bucket({
      model: 'opencsg/Qwen3-32B',
      hourStart: '2026-05-01T10:00:00.000Z',
      uncachedInputTokens: 1_000_000,
      cachedInputTokens: 1_000_000,
      cacheCreationTokens: 400_000,
      outputTokens: 90_000
    })
  ])
}

/* -------------------------------------- fixed-point math ----------------------------------- */

test('sums multi-model OpenCode usage with cache rates, BigInt scaling and -thinking normalization', () => {
  const metric = calculateLocalLedger(
    twelveThirtyFourDefinition(),
    config({ initialBalanceCents: '10000' }),
    twelveThirtyFourSummary(),
    NOW
  )
  expect(metric).toEqual({
    kind: 'wallet_balance',
    balances: [{ currency: 'CNY', totalCents: '8766' }],
    estimated: true
  })
})

test('outputTokens already include reasoningTokens and zero matching usage returns the starting balance', () => {
  const definitionWithReasoning = definition({ 'reasoner': { inputPerMillion: '0', outputPerMillion: '10' } })
  const reasoningMetric = calculateLocalLedger(
    definitionWithReasoning,
    config({ initialBalanceCents: '5000' }),
    summary([
      bucket({
        model: 'opencsg/reasoner',
        hourStart: '2026-05-01T09:00:00.000Z',
        outputTokens: 1_000,
        reasoningTokens: 800
      })
    ]),
    NOW
  )
  // 1,000 x ¥10/1M = ¥0.01. Adding reasoning again would round to 2 cents.
  expect(reasoningMetric).toEqual({
    kind: 'wallet_balance',
    balances: [{ currency: 'CNY', totalCents: '4999' }],
    estimated: true
  })

  const idleMetric = calculateLocalLedger(
    definitionWithReasoning,
    config({ initialBalanceCents: '5000' }),
    summary([
      bucket({ model: 'opencsg/reasoner', hourStart: '2026-05-01T09:00:00.000Z' }),
      bucket({ model: 'other/elsewhere', provider: 'codex', hourStart: '2026-05-01T09:00:00.000Z', outputTokens: 9_999 })
    ]),
    NOW
  )
  expect(idleMetric).toMatchObject({ kind: 'wallet_balance', balances: [{ totalCents: '5000' }] })
})

test('returns insufficient (null) for a missing price, a non-ok source or a start before the 92-day window', () => {
  const unmatched = calculateLocalLedger(
    twelveThirtyFourDefinition(),
    config(),
    summary([
      bucket({ model: 'opencsg/unpriced-model', hourStart: '2026-05-01T09:00:00.000Z', outputTokens: 10 })
    ]),
    NOW
  )
  expect(unmatched).toBeNull()

  for (const status of ['partial', 'missing', 'failed', 'absent'] as const) {
    expect(calculateLocalLedger(twelveThirtyFourDefinition(), config(), twelveThirtyFourSummary(), NOW))
      .not.toBeNull()
    expect(calculateLocalLedger(
      twelveThirtyFourDefinition(),
      config(),
      summary([], status),
      NOW
    )).toBeNull()
  }

  const boundary = new Date(NOW_MS - 92 * DAY_MS).toISOString()
  const tooOld = new Date(NOW_MS - 92 * DAY_MS - 1).toISOString()
  expect(calculateLocalLedger(twelveThirtyFourDefinition(), config({ startedAt: boundary }), summary([]), NOW))
    .not.toBeNull()
  expect(calculateLocalLedger(twelveThirtyFourDefinition(), config({ startedAt: tooOld }), summary([]), NOW))
    .toBeNull()
})

/* ------------------------------------ shared refresh -------------------------------------- */

interface SummaryCall {
  input: UsageSummaryInput
  refresh: boolean
  refreshProvider?: UsageProviderKind
}

interface FakeUsage {
  calls: SummaryCall[]
  outputTokens: number
  failRefresh: boolean
  gate: Promise<void> | null
  /** Status the active (refresh) scan reports for OpenCode; null means healthy. */
  refreshStatus: UsageSourceStatus | 'absent' | null
  getSummary: LocalUsageSummaryGetter
}

function createFakeUsage(): FakeUsage {
  const usage: FakeUsage = {
    calls: [],
    outputTokens: 0,
    failRefresh: false,
    gate: null,
    refreshStatus: null,
    getSummary: async () => summary([])
  }
  usage.getSummary = async (input, refresh = false, refreshProvider) => {
    usage.calls.push({ input, refresh, refreshProvider })
    // Every caller window goes through the real IPC schema, so a 92-day hourly
    // window (or a malformed offset) fails here exactly as it would in the app.
    usageSummaryInputSchema.parse(input)
    if (refresh && usage.gate) await usage.gate
    if (refresh && usage.failRefresh) throw new Error('scan failed')
    return summary([
      bucket({ model: 'opencsg/model-a', hourStart: '2026-05-01T09:00:00.000Z', outputTokens: usage.outputTokens })
    ], refresh ? (usage.refreshStatus ?? 'ok') : 'ok')
  }
  return usage
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

function refreshCalls(usage: FakeUsage): SummaryCall[] {
  return usage.calls.filter((call) => call.refresh)
}

function readCalls(usage: FakeUsage): SummaryCall[] {
  return usage.calls.filter((call) => !call.refresh)
}

function ledgerDefinitionForReader(): LocalUsageLedgerDefinition {
  return definition({ 'model-a': { inputPerMillion: '0', outputPerMillion: '10' } })
}

test('each read forces one active OpenCode rescan and reflects usage produced after the last one', async () => {
  const usage = createFakeUsage()
  const reader = createLocalUsageSummaryReader({ getSummary: usage.getSummary })

  const first = calculateLocalLedger(ledgerDefinitionForReader(), config(), await reader(START, NOW), NOW)
  expect(first).toMatchObject({ balances: [{ totalCents: '10000' }] })

  // A tray/background turn writes new OpenCode usage after the first reading.
  usage.outputTokens = 500_000
  const second = calculateLocalLedger(ledgerDefinitionForReader(), config(), await reader(START, NOW), NOW)
  expect(second).toMatchObject({ balances: [{ totalCents: '9500' }] })

  expect(refreshCalls(usage)).toHaveLength(2)
  expect(refreshCalls(usage).every((call) => call.refreshProvider === 'opencode')).toBe(true)
  expect(readCalls(usage)).toHaveLength(2)
})

test('overlapping refreshes with different start times share exactly one scan', async () => {
  const usage = createFakeUsage()
  const gate = deferred()
  usage.gate = gate.promise
  const reader = createLocalUsageSummaryReader({ getSummary: usage.getSummary })

  const first = reader(START, NOW)
  const second = reader('2026-05-01T09:30:00.000Z', NOW)
  // The first caller claimed the slot synchronously; the scan body runs on the
  // next microtask and the second caller joined that same flight.
  await Promise.resolve()
  expect(refreshCalls(usage)).toHaveLength(1)

  gate.resolve()
  const [a, b] = await Promise.all([first, second])
  expect(a.sources[0]?.status).toBe('ok')
  expect(b.sources[0]?.status).toBe('ok')
  expect(refreshCalls(usage)).toHaveLength(1)
  // First caller starts on the hour (1 read); second starts at 09:30 and splits
  // into [09:30, 10:00) + [10:00, NOW) so no bucket straddles an hour boundary.
  expect(readCalls(usage)).toHaveLength(3)
  const starts = readCalls(usage).map((call) => call.input.sinceTime)
  expect(starts).toContain(START)
  expect(starts).toContain('2026-05-01T09:30:00.000Z')
  expect(starts).toContain('2026-05-01T10:00:00.000Z')
})

test('a basis inside 30 days refreshes through one narrow two-phase OpenCode panel scan', async () => {
  const usage = createFakeUsage()
  const panelCalls: { input: UsageSummaryInput; options?: UsageSummaryPanelOptions }[] = []
  const getSummaryPanel = async (
    input: UsageSummaryInput,
    options?: UsageSummaryPanelOptions
  ): Promise<UsageSummaryPanelResult> => {
    // Every panel request goes through the real IPC schema.
    usageSummaryInputSchema.parse(input)
    panelCalls.push({ input, options })
    return { summary: summary([bucket({ model: 'opencsg/model-a', hourStart: '2026-05-01T09:00:00.000Z' })]) }
  }
  const reader = createLocalUsageSummaryReader({ getSummary: usage.getSummary, getSummaryPanel })

  await reader('2026-05-01T08:00:00.000Z', NOW)
  expect(panelCalls).toHaveLength(1)
  expect(panelCalls[0]!.options).toEqual({ refresh: true, refreshProvider: 'opencode', twoPhase: true })
  // The refresh covers the basis day through today, UTC day bounds.
  expect(panelCalls[0]!.input).toMatchObject({
    sinceDay: '2026-05-01', untilDay: '2026-05-02', timeZone: 'UTC'
  })
  // The full 92-day refresh never ran, while the exact window read did.
  expect(refreshCalls(usage)).toHaveLength(0)
  expect(readCalls(usage)).toHaveLength(1)
  expect(readCalls(usage)[0]!.input.sinceTime).toBe('2026-05-01T08:00:00.000Z')

  // A basis older than 30 days keeps the full retained-window refresh.
  const older = createFakeUsage()
  const olderReader = createLocalUsageSummaryReader({ getSummary: older.getSummary, getSummaryPanel })
  await olderReader(new Date(NOW_MS - 30 * DAY_MS - 1).toISOString(), NOW)
  expect(panelCalls).toHaveLength(1)
  expect(refreshCalls(older)).toHaveLength(1)
  expect(refreshCalls(older)[0]).toMatchObject({ refresh: true, refreshProvider: 'opencode' })
  // The full refresh keeps the 92-day retained window.
  expect(refreshCalls(older)[0]!.input.sinceDay).toBe('2026-01-30')
})

test('a wider request never borrows a narrower in-flight narrow refresh', async () => {
  const usage = createFakeUsage()
  const gate = deferred()
  const panelCalls: UsageSummaryInput[] = []
  let gateFirst = true
  const getSummaryPanel = async (input: UsageSummaryInput): Promise<UsageSummaryPanelResult> => {
    panelCalls.push(input)
    if (gateFirst) {
      gateFirst = false
      await gate.promise
    }
    return { summary: summary([]) }
  }
  const reader = createLocalUsageSummaryReader({ getSummary: usage.getSummary, getSummaryPanel })

  // The first flight only covers today; the second needs the previous day too.
  const narrow = reader('2026-05-02T00:00:00.000Z', NOW)
  const wider = reader(START, NOW)
  await Promise.resolve()
  expect(panelCalls).toHaveLength(2)
  expect(panelCalls[0]!.sinceDay).toBe('2026-05-02')
  expect(panelCalls[1]!.sinceDay).toBe('2026-05-01')

  gate.resolve()
  await Promise.all([narrow, wider])
  expect(panelCalls).toHaveLength(2)
  // Both flights settled; each caller still read its own exact window.
  expect(readCalls(usage).map((call) => call.input.sinceTime).sort())
    .toEqual(['2026-05-01T08:00:00.000Z', '2026-05-02T00:00:00.000Z'])

  // A later request at or after the last finished flight starts a fresh scan.
  await reader('2026-05-02T00:00:00.000Z', NOW)
  expect(panelCalls).toHaveLength(3)
})

test('a failed scan rejects every caller and never falls back to a stale summary marked ok', async () => {
  const usage = createFakeUsage()
  const reader = createLocalUsageSummaryReader({ getSummary: usage.getSummary })

  expect(calculateLocalLedger(ledgerDefinitionForReader(), config(), await reader(START, NOW), NOW))
    .not.toBeNull()

  usage.outputTokens = 900_000
  usage.failRefresh = true
  await expect(reader(START, NOW)).rejects.toThrow('scan failed')
  // No non-refresh read happened: the old snapshot was not re-served as fresh.
  expect(readCalls(usage)).toHaveLength(1)

  usage.failRefresh = false
  const recovered = calculateLocalLedger(ledgerDefinitionForReader(), config(), await reader(START, NOW), NOW)
  expect(recovered).toMatchObject({ balances: [{ totalCents: '9100' }] })
  expect(refreshCalls(usage)).toHaveLength(3)
})

test('a non-ok active scan is returned as-is instead of re-reading a stale ok snapshot', async () => {
  for (const status of ['partial', 'missing', 'failed', 'absent'] as const) {
    const usage = createFakeUsage()
    usage.refreshStatus = status
    const reader = createLocalUsageSummaryReader({ getSummary: usage.getSummary })

    const result = await reader(START, NOW)
    // The non-refresh read would hand back the fake's healthy (stale) snapshot;
    // it must not run at all.
    expect(readCalls(usage)).toHaveLength(0)
    expect(result.sources.some((source) => source.provider === 'opencode' && source.status === 'ok')).toBe(false)
    expect(calculateLocalLedger(ledgerDefinitionForReader(), config(), result, NOW)).toBeNull()
  }
})

test('the real usageSummaryInputSchema and aggregation accept the 92-day hourly window', async () => {
  const usage = createFakeUsage()
  const reader = createLocalUsageSummaryReader({ getSummary: usage.getSummary })
  const startedAt = new Date(NOW_MS - 92 * DAY_MS).toISOString()

  const result = await reader(startedAt, NOW)
  expect(result.sources[0]?.status).toBe('ok')

  const window = readCalls(usage)[0]!.input
  // The fake parses every window with the production schema; these assertions
  // pin the shape the aggregation layer receives.
  expect(window.resolution).toBe('hour')
  expect(window.sinceTime).toBe(startedAt)
  expect(window.untilTime).toBe(NOW)
  expect(usageSummaryInputSchema.safeParse(window).success).toBe(true)

  const includes = createUsageWindowFilter(window)
  expect(includes(Date.parse(startedAt))).toBe(true)
  expect(includes(Date.parse(startedAt) - 1)).toBe(false)
  expect(includes(NOW_MS - 1)).toBe(true)
  expect(includes(NOW_MS)).toBe(false)

  const refresh = refreshCalls(usage)[0]!.input
  expect(usageSummaryInputSchema.safeParse(refresh).success).toBe(true)
})

test('a synchronously throwing scan rejects and does not wedge the shared refresh slot', async () => {
  let throwNow = true
  let refreshes = 0
  const getSummary = ((input: UsageSummaryInput, refresh = false): Promise<UsageSummary> => {
    usageSummaryInputSchema.parse(input)
    if (refresh) {
      refreshes += 1
      if (throwNow) throw new Error('sync scan failure')
    }
    return Promise.resolve(summary([
      bucket({ model: 'opencsg/model-a', hourStart: '2026-05-01T09:00:00.000Z' })
    ]))
  }) as LocalUsageSummaryGetter
  const reader = createLocalUsageSummaryReader({ getSummary })

  await expect(reader(START, NOW)).rejects.toThrow('sync scan failure')
  throwNow = false
  // A retry must start a new flight instead of awaiting a permanently rejected one.
  const result = await reader(START, NOW)
  expect(result.sources[0]?.status).toBe('ok')
  expect(refreshes).toBe(2)
})

test('recalibration invalidates the old basis and recomputes the whole window', () => {
  const definitionWithRates = twelveThirtyFourDefinition()

  const original = calculateLocalLedger(definitionWithRates, config(), twelveThirtyFourSummary(), NOW)
  expect(original).toMatchObject({ balances: [{ totalCents: '8766' }] })

  // New start (10:00) drops the 09:00 bucket; the new ¥200.00 baseline is not an increment.
  const recalibrated = calculateLocalLedger(
    definitionWithRates,
    config({ startedAt: '2026-05-01T10:00:00.000Z', initialBalanceCents: '20000' }),
    twelveThirtyFourSummary(),
    NOW
  )
  expect(recalibrated).toMatchObject({ balances: [{ totalCents: '19566' }] })

  // The calculator is pure: the same inputs never return a memoized reading.
  expect(calculateLocalLedger(definitionWithRates, config(), twelveThirtyFourSummary(), NOW))
    .toEqual(original)
})

test('sequential identical reads still trigger a fresh scan (no stale in-memory summary)', async () => {
  const usage = createFakeUsage()
  const reader = createLocalUsageSummaryReader({ getSummary: usage.getSummary })
  await reader(START, NOW)
  await reader(START, NOW)
  expect(refreshCalls(usage)).toHaveLength(2)
})

test('applies overnight peak/off-peak timeRules in the configured IANA time zone', () => {
  const peakOffPeakDef = definition({
    'deepseek-v4.1-flash-1017': {
      // 忙时（08:00–22:00 Asia/Shanghai）
      inputPerMillion: '2.2',
      outputPerMillion: '8.8',
      cacheReadPerMillion: '0.04',
      cacheWritePerMillion: '2.2',
      timeRules: [{
        // 闲时（22:00–08:00 Asia/Shanghai）
        timeZone: 'Asia/Shanghai',
        startHour: 22,
        endHour: 8,
        inputPerMillion: '1.1',
        outputPerMillion: '4.4',
        cacheReadPerMillion: '0.02',
        cacheWritePerMillion: '1.1'
      }]
    }
  })

  // 2026-12-14 21:00 CST = 13:00 UTC (peak): 1M input (¥2.20) + 1M output (¥8.80) = ¥11.00
  // 2026-12-14 22:00 CST = 14:00 UTC (off-peak): 1M input (¥1.10) + 1M output (¥4.40) = ¥5.50
  // 2026-12-15 00:00 CST = 16:00 UTC (off-peak midnight wrap): 1M cacheRead (¥0.02) = ¥0.02
  // 2026-12-15 07:00 CST = 23:00 UTC (off-peak): 1M output (¥4.40) = ¥4.40
  // 2026-12-15 08:00 CST = 00:00 UTC (peak): 1M input (¥2.20) = ¥2.20
  // Total spent = ¥23.12 -> ¥199.00 - ¥23.12 = ¥175.88
  const data = summary([
    bucket({ model: 'opencsg/deepseek-v4.1-flash-1017', hourStart: '2026-12-14T13:00:00.000Z', uncachedInputTokens: 1_000_000, outputTokens: 1_000_000 }),
    bucket({ model: 'opencsg/deepseek-v4.1-flash-1017', hourStart: '2026-12-14T14:00:00.000Z', uncachedInputTokens: 1_000_000, outputTokens: 1_000_000 }),
    bucket({ model: 'opencsg/deepseek-v4.1-flash-1017', hourStart: '2026-12-14T16:00:00.000Z', cachedInputTokens: 1_000_000 }),
    bucket({ model: 'opencsg/deepseek-v4.1-flash-1017', hourStart: '2026-12-14T23:00:00.000Z', outputTokens: 1_000_000 }),
    bucket({ model: 'opencsg/deepseek-v4.1-flash-1017', hourStart: '2026-12-15T00:00:00.000Z', uncachedInputTokens: 1_000_000 })
  ])

  const metric = calculateLocalLedger(
    peakOffPeakDef,
    config({ startedAt: '2026-12-14T05:00:00.000Z', initialBalanceCents: '19900' }),
    data,
    '2026-12-15T02:00:00.000Z'
  )
  expect(metric).toEqual({
    kind: 'wallet_balance',
    balances: [{ currency: 'CNY', totalCents: '17588' }],
    estimated: true
  })
})

test('supports weekday-filtered timeRules and exact non-half off-peak rates', () => {
  const weekendDef = definition({
    'deepseek-v4-pro': {
      inputPerMillion: '9.9',
      outputPerMillion: '29.7',
      cacheReadPerMillion: '0.99',
      timeRules: [{
        timeZone: 'Asia/Shanghai',
        weekdays: [0, 6],
        startHour: 22,
        endHour: 8,
        inputPerMillion: '4.95',
        outputPerMillion: '14.85',
        cacheReadPerMillion: '0.49'
      }]
    }
  })

  // 2026-12-13 is Sunday (0) in Asia/Shanghai; 2026-12-14 is Monday (1).
  // Sunday 22:00 CST (14:00 UTC) matches -> 1M cacheRead = ¥0.49
  // Monday 22:00 CST (14:00 UTC) does not match weekdays [0, 6] -> base rate ¥0.99
  const data = summary([
    bucket({ model: 'opencsg/deepseek-v4-pro', hourStart: '2026-12-13T14:00:00.000Z', cachedInputTokens: 1_000_000 }),
    bucket({ model: 'opencsg/deepseek-v4-pro', hourStart: '2026-12-14T14:00:00.000Z', cachedInputTokens: 1_000_000 })
  ])

  const metric = calculateLocalLedger(
    weekendDef,
    config({ startedAt: '2026-12-13T00:00:00.000Z', initialBalanceCents: '10000' }),
    data,
    '2026-12-15T00:00:00.000Z'
  )
  expect(metric).toMatchObject({ balances: [{ totalCents: '9852' }] })
})

test('aligns mid-hour startedAt to whole UTC hours and returns zero spent when startedAt >= now', async () => {
  const usage = createFakeUsage()
  const reader = createLocalUsageSummaryReader({ getSummary: usage.getSummary })

  // Mid-hour start 05:33 UTC (13:33 CST) splits cleanly into [05:33, 06:00) + [06:00, 15:00).
  await reader('2026-12-14T05:33:00.000Z', '2026-12-14T15:00:00.000Z')
  expect(refreshCalls(usage)).toHaveLength(1)
  const reads = readCalls(usage)
  expect(reads).toHaveLength(2)
  expect(reads[0]!.input.sinceTime).toBe('2026-12-14T05:33:00.000Z')
  expect(reads[0]!.input.untilTime).toBe('2026-12-14T06:00:00.000Z')
  expect(reads[1]!.input.sinceTime).toBe('2026-12-14T06:00:00.000Z')
  expect(reads[1]!.input.untilTime).toBe('2026-12-14T15:00:00.000Z')

  // Future startedAt yields empty buckets without invoking windowInput(sinceTime >= untilTime).
  const futureSummary = await reader('2026-12-14T16:00:00.000Z', '2026-12-14T15:00:00.000Z')
  expect(futureSummary.buckets).toEqual([])
  expect(readCalls(usage)).toHaveLength(2)
})

test('rejects invalid timeZone or zero-length timeRules in localUsageLedgerDefinitionSchema', () => {
  const badZone = definition({
    'model-a': {
      inputPerMillion: '2',
      outputPerMillion: '4',
      timeRules: [{
        timeZone: 'Mars/Olympus',
        startHour: 22,
        endHour: 8,
        inputPerMillion: '1',
        outputPerMillion: '2'
      }]
    }
  })
  expect(localUsageLedgerDefinitionSchema.safeParse(badZone).success).toBe(false)

  const sameHour = definition({
    'model-a': {
      inputPerMillion: '2',
      outputPerMillion: '4',
      timeRules: [{
        timeZone: 'Asia/Shanghai',
        startHour: 22,
        endHour: 22,
        inputPerMillion: '1',
        outputPerMillion: '2'
      }]
    }
  })
  expect(localUsageLedgerDefinitionSchema.safeParse(sameHour).success).toBe(false)
})
