import { normalizeLedgerRateKey } from '../../shared/channelTypes'
import type {
  LocalLedgerInstanceConfig,
  LocalUsageLedgerDefinition,
  QuotaMetric
} from '../../shared/channelTypes'
import type {
  UsageBucket,
  UsageProviderKind,
  UsageSummary,
  UsageSummaryInput,
  UsageSummaryPanelOptions,
  UsageSummaryPanelResult
} from '../../shared/types'

/**
 * SPEC 026 §3.3 — the no-network `local_usage_ledger` primitive.
 *
 * A local ledger derives an estimated balance from the host's own OpenCode
 * usage instead of calling a provider. Everything here is integer arithmetic:
 * rates are parsed into `major currency × 10^4` BigInts and the accumulated
 * token cost is converted to cents with one half-up division, so no float ever
 * touches a balance.
 */

/** OpenCode records are retained for 92 days; an earlier `startedAt` can never be complete. */
export const LOCAL_LEDGER_RETENTION_MS = 92 * 24 * 60 * 60 * 1000

/**
 * A ledger whose basis starts inside this window refreshes through one narrow
 * two-phase OpenCode scan (`twoPhase: true`) instead of a full 92-day read. The
 * narrow path only reads the OpenCode shard, so a 30-day ledger never touches
 * the other providers' shards or rewrites the OpenCode shard.
 */
export const LOCAL_LEDGER_NARROW_MAX_MS = 30 * 24 * 60 * 60 * 1000

const HOUR_MS = 60 * 60 * 1000

/** Rate strings are `major currency × 10^4` (at most four decimal places). */
const RATE_SCALE = 10_000n
/**
 * `token × rateScaled` is `cost × 10^10` because a rate is per one million
 * tokens: dividing by 10^8 turns it into integer cents.
 */
const CENTS_DIVISOR = 100_000_000n

const RATE_PATTERN = /^(\d{1,20})(?:\.(\d{1,4}))?$/

type LedgerRates = LocalUsageLedgerDefinition['ledger']['rates']

/** Parses a decimal rate string into a `主币 × 10^4` integer; null when malformed. */
function parseRateScaled(value: unknown): bigint | null {
  if (typeof value !== 'string') return null
  const match = RATE_PATTERN.exec(value.trim())
  if (!match) return null
  const whole = BigInt(match[1] ?? '0')
  const fraction = BigInt((match[2] ?? '').padEnd(4, '0') || '0')
  return whole * RATE_SCALE + fraction
}

interface ScaledRates {
  input: bigint
  output: bigint
  cacheRead: bigint
  cacheWrite: bigint
}

interface CompiledTimeRule {
  timeZone: string
  weekdays: ReadonlySet<number> | null
  startHour: number
  endHour: number
  rates: ScaledRates
}

interface CompiledModelRates {
  base: ScaledRates
  timeRules: readonly CompiledTimeRule[]
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6
}

function parseScaledRates(value: {
  inputPerMillion: string
  outputPerMillion: string
  cacheReadPerMillion?: string
  cacheWritePerMillion?: string
}): ScaledRates | null {
  const input = parseRateScaled(value.inputPerMillion)
  const output = parseRateScaled(value.outputPerMillion)
  if (input === null || output === null) return null
  // Omitted cache rates fall back to the input price (SPEC 026 §3.3.1).
  const cacheRead = value.cacheReadPerMillion === undefined
    ? input
    : parseRateScaled(value.cacheReadPerMillion)
  const cacheWrite = value.cacheWritePerMillion === undefined
    ? input
    : parseRateScaled(value.cacheWritePerMillion)
  if (cacheRead === null || cacheWrite === null) return null
  return { input, output, cacheRead, cacheWrite }
}

/**
 * Builds the lookup table once per calculation. Price keys are already
 * normalized on import, but the shared normalizer is applied again so a
 * hand-written definition can never silently miss a match (or collide).
 */
function buildRateTable(rates: LedgerRates, modelPrefix: string): Map<string, CompiledModelRates> | null {
  const table = new Map<string, CompiledModelRates>()
  for (const [rawKey, value] of Object.entries(rates)) {
    const key = normalizeLedgerRateKey(modelPrefix, rawKey)
    if (!key || table.has(key)) return null
    const base = parseScaledRates(value)
    if (!base) return null
    const timeRules: CompiledTimeRule[] = []
    for (const rule of value.timeRules ?? []) {
      if (rule.startHour === rule.endHour) return null
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: rule.timeZone })
      } catch {
        return null
      }
      const ruleRates = parseScaledRates(rule)
      if (!ruleRates) return null
      timeRules.push({
        timeZone: rule.timeZone,
        weekdays: rule.weekdays ? new Set(rule.weekdays) : null,
        startHour: rule.startHour,
        endHour: rule.endHour,
        rates: ruleRates
      })
    }
    table.set(key, { base, timeRules })
  }
  return table
}

function localTimeSlot(
  hourStartMs: number,
  timeZone: string,
  formatters: Map<string, Intl.DateTimeFormat>
): { weekday: number; hour: number } | null {
  let formatter = formatters.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      hour: '2-digit',
      hour12: false
    })
    formatters.set(timeZone, formatter)
  }
  const parts = formatter.formatToParts(hourStartMs)
  const weekdayPart = parts.find((part) => part.type === 'weekday')?.value
  const hourPart = parts.find((part) => part.type === 'hour')?.value
  if (!weekdayPart || !hourPart) return null
  const weekday = WEEKDAY_INDEX[weekdayPart]
  const rawHour = Number.parseInt(hourPart, 10)
  if (weekday === undefined || !Number.isInteger(rawHour)) return null
  return { weekday, hour: rawHour % 24 }
}

function ruleMatchesHour(rule: CompiledTimeRule, weekday: number, hour: number): boolean {
  if (rule.weekdays && !rule.weekdays.has(weekday)) return false
  if (rule.startHour < rule.endHour) {
    return hour >= rule.startHour && hour < rule.endHour
  }
  // Overnight window (e.g. 22:00..08:00).
  return hour >= rule.startHour || hour < rule.endHour
}

function resolveBucketRates(
  compiled: CompiledModelRates,
  bucket: UsageBucket,
  formatters: Map<string, Intl.DateTimeFormat>
): ScaledRates | null {
  if (compiled.timeRules.length === 0) return compiled.base
  if (bucket.hourStart === undefined) return null
  const hourStartMs = Date.parse(bucket.hourStart)
  if (!Number.isFinite(hourStartMs)) return null
  for (const rule of compiled.timeRules) {
    const slot = localTimeSlot(hourStartMs, rule.timeZone, formatters)
    if (!slot) return null
    if (ruleMatchesHour(rule, slot.weekday, slot.hour)) return rule.rates
  }
  return compiled.base
}

function tokenAmount(value: unknown): bigint | null {
  if (value === undefined || value === null) return 0n
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null
  return BigInt(value)
}

/**
 * Aggregation builds hourly buckets relative to the request start, so an hour
 * bucket either lies inside `[startedAt, now)` or is absent. Day buckets carry
 * no time and the injected reader already restricts the summary to the window,
 * so they are summed as they are.
 */
function bucketInsideWindow(bucket: UsageBucket, startedMs: number, nowMs: number): boolean {
  if (bucket.hourStart === undefined) return true
  const hourStart = Date.parse(bucket.hourStart)
  if (!Number.isFinite(hourStart)) return true
  return hourStart + 60 * 60 * 1000 > startedMs && hourStart < nowMs
}

/**
 * SPEC 026 §3.3.3 — fixed-point ledger calculation.
 *
 * Returns `null` when the reading is not trustworthy ("用量不足"): the OpenCode
 * source is not `ok`, `startedAt` predates the 92-day retention window, or any
 * matched model has no price. `null` must clear the stored reading; it is never
 * an error to be papered over with an old balance.
 */
export function calculateLocalLedger(
  definition: LocalUsageLedgerDefinition,
  config: LocalLedgerInstanceConfig,
  summary: UsageSummary,
  nowIso: string
): QuotaMetric | null {
  const nowMs = Date.parse(nowIso)
  const startedMs = Date.parse(config.startedAt)
  if (!Number.isFinite(nowMs) || !Number.isFinite(startedMs)) return null
  if (startedMs < nowMs - LOCAL_LEDGER_RETENTION_MS) return null

  const provider = definition.ledger.sourceProvider
  const source = summary.sources?.find((item) => item.provider === provider)
  if (!source || source.status !== 'ok') return null

  const modelPrefix = definition.ledger.modelPrefix
  const prefix = modelPrefix.toLowerCase()
  const rates = buildRateTable(definition.ledger.rates, modelPrefix)
  if (!rates) return null

  let costScaled = 0n
  const formatters = new Map<string, Intl.DateTimeFormat>()
  for (const bucket of summary.buckets ?? []) {
    if (bucket.provider !== provider) continue
    if (!bucket.model.toLowerCase().startsWith(prefix)) continue
    if (!bucketInsideWindow(bucket, startedMs, nowMs)) continue
    const compiled = rates.get(normalizeLedgerRateKey(modelPrefix, bucket.model))
    // A model inside the window without a price makes the whole reading invalid.
    if (!compiled) return null
    const rate = resolveBucketRates(compiled, bucket, formatters)
    if (!rate) return null
    const uncachedInput = tokenAmount(bucket.totals?.uncachedInputTokens)
    const cachedInput = tokenAmount(bucket.totals?.cachedInputTokens)
    const cacheCreation = tokenAmount(bucket.totals?.cacheCreationTokens)
    // OpenCode's `outputTokens` already includes `reasoningTokens`: never add it again.
    const output = tokenAmount(bucket.totals?.outputTokens)
    if (uncachedInput === null || cachedInput === null || cacheCreation === null || output === null) {
      return null
    }
    costScaled += uncachedInput * rate.input +
      cachedInput * rate.cacheRead +
      cacheCreation * rate.cacheWrite +
      output * rate.output
  }

  let initialCents: bigint
  try {
    initialCents = BigInt(config.initialBalanceCents.trim())
  } catch {
    return null
  }
  // roundHalfUp for a non-negative scaled cost.
  const spentCents = (costScaled + CENTS_DIVISOR / 2n) / CENTS_DIVISOR
  return {
    kind: 'wallet_balance',
    balances: [{
      currency: definition.currency,
      totalCents: (initialCents - spentCents).toString()
    }],
    estimated: true
  }
}

/* --------------------------------------------------------------------------------------------
 * Shared OpenCode refresh (SPEC 026 §3.3.3)
 * ------------------------------------------------------------------------------------------ */

export type LocalUsageSummaryGetter = (
  input: UsageSummaryInput,
  refresh?: boolean,
  refreshProvider?: UsageProviderKind
) => Promise<UsageSummary>

/** The main-panel entry point: it can run the narrow two-phase OpenCode scan. */
export type LocalUsageSummaryPanelGetter = (
  input: UsageSummaryInput,
  options?: UsageSummaryPanelOptions
) => Promise<UsageSummaryPanelResult>

export interface LocalUsageSummaryReaderOptions {
  /** Usually `usage.getSummary`: `(input, true, 'opencode')` forces a real rescan. */
  getSummary: LocalUsageSummaryGetter
  /**
   * Usually `usage.getSummaryPanel`: within 30 days the refresh becomes one
   * OpenCode-only narrow scan instead of a 92-day full refresh.
   */
  getSummaryPanel?: LocalUsageSummaryPanelGetter
  /** Day-bound time zone for the request; the exact window is time-based. */
  timeZone?: string
}

export type LocalUsageSummaryReader = (startedAt: string, nowIso: string) => Promise<UsageSummary>

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

/**
 * Builds the main-process `readLocalUsageSummary` callback.
 *
 * `refreshProviderSnapshot` does not deduplicate concurrent calls, so the
 * expensive OpenCode rescan is single-flight: every overlapping reader awaits
 * the same refresh. A request whose basis starts inside the last 30 days asks
 * for one narrow two-phase OpenCode scan; an older basis (or a reader without
 * `getSummaryPanel`) forces the full retained-window refresh. A request needing
 * an earlier start than the in-flight flight never borrows it: it starts its
 * own wider flight, whose result also covers the narrower callers.
 * A scan error rejects every caller and is never swallowed by falling back to
 * an old snapshot. Once the shared scan settles, each caller reads its own
 * exact `[startedAt, now)` window from the freshly accepted snapshot (a
 * non-refresh summary).
 */
export function createLocalUsageSummaryReader(
  options: LocalUsageSummaryReaderOptions
): LocalUsageSummaryReader {
  const timeZone = options.timeZone ?? 'UTC'
  /** The in-flight refresh and the earliest basis start it proves complete. */
  let inflight: { windowStartMs: number; task: Promise<UsageSummary> } | null = null

  function refreshInput(nowMs: number): UsageSummaryInput {
    // Only the provider refresh matters here; the retained window keeps the
    // query valid for a cold start that has to run a first full scan.
    return {
      sinceDay: utcDay(nowMs - LOCAL_LEDGER_RETENTION_MS),
      untilDay: utcDay(nowMs),
      timeZone
    }
  }

  /** The narrow basis start, or `undefined` when the full refresh is required. */
  function narrowStartMs(startedMs: number, nowMs: number): number | undefined {
    if (!options.getSummaryPanel) return undefined
    const start = Math.min(startedMs, nowMs)
    return nowMs - start <= LOCAL_LEDGER_NARROW_MAX_MS ? start : undefined
  }

  function windowInput(startedMs: number, nowMs: number): UsageSummaryInput {
    const sinceTime = new Date(startedMs).toISOString()
    const untilTime = new Date(nowMs).toISOString()
    return {
      sinceDay: utcDay(startedMs),
      untilDay: utcDay(nowMs),
      timeZone,
      resolution: 'hour',
      sinceTime,
      untilTime
    }
  }

  function refreshOnce(nowMs: number, narrowStart: number | undefined): Promise<UsageSummary> {
    // A full refresh covers every basis; a narrow one only covers its own start.
    const windowStartMs = narrowStart === undefined ? -Infinity : narrowStart
    if (inflight && windowStartMs >= inflight.windowStartMs) return inflight.task
    const getSummaryPanel = options.getSummaryPanel
    // The body is deferred one microtask so `inflight` is always assigned before
    // the scan runs: a synchronous throw would otherwise execute the `finally`
    // first and then leave a permanently rejected promise in the slot.
    const task: Promise<UsageSummary> = Promise.resolve()
      .then(() => narrowStart === undefined || !getSummaryPanel
        ? options.getSummary(refreshInput(nowMs), true, 'opencode')
        : getSummaryPanel(
          { sinceDay: utcDay(narrowStart), untilDay: utcDay(nowMs), timeZone },
          { refresh: true, refreshProvider: 'opencode', twoPhase: true }
        ).then((panel) => panel.summary))
      .finally(() => {
        // Only the owning flight clears the slot; a superseded narrower flight
        // settling must not drop the wider one that replaced it.
        if (inflight?.task === task) inflight = null
      })
    inflight = { windowStartMs, task }
    return task
  }

  return async (startedAt, nowIso) => {
    const startedMs = Date.parse(startedAt)
    const nowMs = Date.parse(nowIso)
    if (!Number.isFinite(startedMs) || !Number.isFinite(nowMs)) {
      throw new Error('local_ledger_invalid_window')
    }
    // Every overlapping caller sees the same failure; nothing is masked.
    const refreshed = await refreshOnce(nowMs, narrowStartMs(startedMs, nowMs))
    // The active scan must prove OpenCode is healthy before a non-refresh read
    // is trusted: a stale snapshot could still be marked `ok`. If it is not,
    // hand the non-ok summary to the calculator so it yields insufficient_usage
    // instead of resurrecting an old balance.
    const opencode = refreshed.sources?.find((source) => source.provider === 'opencode')
    if (!opencode || opencode.status !== 'ok') return refreshed
    // A start time at or after `now` has an empty window (0 spent) instead of throwing on sinceTime >= untilTime.
    if (startedMs >= nowMs) {
      return { ...refreshed, buckets: [] }
    }
    // Align hourly buckets to whole UTC hours when `startedMs` is mid-hour so no bucket
    // straddles a peak/off-peak hour boundary (e.g. 22:00 or 08:00 Asia/Shanghai).
    const remainder = ((startedMs % HOUR_MS) + HOUR_MS) % HOUR_MS
    const nextHourMs = remainder === 0 ? startedMs : startedMs + (HOUR_MS - remainder)
    if (remainder === 0 || nextHourMs >= nowMs) {
      return await options.getSummary(windowInput(startedMs, nowMs), false, 'opencode')
    }
    const [head, tail] = await Promise.all([
      options.getSummary(windowInput(startedMs, nextHourMs), false, 'opencode'),
      options.getSummary(windowInput(nextHourMs, nowMs), false, 'opencode')
    ])
    return {
      ...tail,
      buckets: [...(head.buckets ?? []), ...(tail.buckets ?? [])]
    }
  }
}
