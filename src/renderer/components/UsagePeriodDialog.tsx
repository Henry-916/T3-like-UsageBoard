import { RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { timeZoneOffsetMinutes } from '../../shared/pricingMultipliers'
import type { UsageBucket, UsageProviderKind, UsageSummary, UsageSummaryInput } from '../../shared/types'
import { formatCost, formatPercent, formatTokens, type CostDisplay } from '../../shared/usageFormat'
import { useDaySnapshot } from '../hooks/useDaySnapshot'
import {
  formatCacheHitRate, formatUsageCost, groupBuckets, providerInfo, trendTitle, usageFigures, usageSegments,
  visibleUsage, type UsageMetric, type UsageModel
} from '../usagePresentation'
import { ModelBreakdownTable, type UsagePeriod } from './BreakdownTable'
import { ProviderMark } from './ProviderMark'
import { UsageDialog } from './UsageDialog'
import { UsageProviderChart } from './UsageProviderChart'
import { UsageShareBar } from './UsageShareBar'

const HOUR_MS = 3_600_000
const MINUTE_MS = 60_000

function dayParts(day: string): { year: number; month: number; date: number } {
  const [year, month, date] = day.split('-').map(Number)
  return { year: year!, month: month!, date: date! }
}

function addDays(day: string, delta: number): string {
  const { year, month, date } = dayParts(day)
  return new Date(Date.UTC(year, month - 1, date + delta)).toISOString().slice(0, 10)
}

function dayKeyFormat(timeZone: string) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit'
  })
}

function localStamp(ms: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).formatToParts(new Date(ms))
  const value = (type: string) => parts.find((part) => part.type === type)?.value ?? ''
  return {
    dayKey: `${value('year')}-${value('month')}-${value('day')}`,
    hour: value('hour'), minute: value('minute'), second: value('second')
  }
}

function isLocalMidnight(ms: number, day: string, timeZone: string): boolean {
  const stamp = localStamp(ms, timeZone)
  return stamp.dayKey === day && stamp.hour === '00' && stamp.minute === '00' && stamp.second === '00'
}

/**
 * When a zone skips local midnight (clocks jump 00:00 -> 01:00), the first
 * instant of the calendar day is the boundary instead of a non-existent 00:00.
 * The local date key only moves forward, so a binary search finds that instant.
 */
function firstInstantOfDay(day: string, timeZone: string, utcMidnight: number): number {
  const format = dayKeyFormat(timeZone)
  const keyAt = (ms: number) => format.format(new Date(ms))
  let low = utcMidnight - 26 * HOUR_MS
  let high = utcMidnight + 26 * HOUR_MS
  while (keyAt(low) >= day) low -= HOUR_MS
  while (keyAt(high) < day) high += HOUR_MS
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2)
    if (keyAt(mid) >= day) high = mid
    else low = mid
  }
  return high
}

/**
 * The exact instant of local `00:00:00.000` for an IANA calendar day. Offset
 * lookup converges in a few steps so daylight-saving transition days (23h/25h)
 * land on their real local midnight instead of a fixed UTC offset.
 */
export function localDayStart(day: string, timeZone: string): number {
  const { year, month, date } = dayParts(day)
  const utcMidnight = Date.UTC(year, month - 1, date)
  let start = utcMidnight
  for (let step = 0; step < 3; step++) {
    const next = utcMidnight - timeZoneOffsetMinutes(timeZone, start) * MINUTE_MS
    if (next === start) break
    start = next
  }
  // A fall-back transition can repeat local midnight, so the same calendar day
  // has two exact 00:00 instants. The day starts at the earliest one; sampling
  // the pre-transition offset finds it instead of keeping the converged second.
  for (const sample of [utcMidnight - 26 * HOUR_MS, utcMidnight]) {
    const candidate = utcMidnight - timeZoneOffsetMinutes(timeZone, sample) * MINUTE_MS
    if (candidate < start && isLocalMidnight(candidate, day, timeZone)) start = candidate
  }
  return isLocalMidnight(start, day, timeZone)
    ? start
    : firstInstantOfDay(day, timeZone, utcMidnight)
}

/** Hourly query for one local calendar day, bounded by its exact local midnights. */
export function dayHourlyQuery(day: string, timeZone: string): UsageSummaryInput {
  return {
    sinceDay: day, untilDay: day, timeZone, resolution: 'hour',
    sinceTime: new Date(localDayStart(day, timeZone)).toISOString(),
    untilTime: new Date(localDayStart(addDays(day, 1), timeZone)).toISOString()
  }
}

function hourStamp(ms: number, format: Intl.DateTimeFormat) {
  const parts = format.formatToParts(new Date(ms))
  const value = (type: string) => parts.find((part) => part.type === type)?.value ?? ''
  return {
    dayKey: `${value('year')}-${value('month')}-${value('day')}`,
    date: `${Number(value('month'))}月${Number(value('day'))}日`,
    time: `${value('hour')}:${value('minute')}`
  }
}

export function periodTitle(period: UsagePeriod, timeZone: string): string {
  if (period.kind === 'day') {
    const { year, month, date } = dayParts(period.day)
    return `${year}年${month}月${date}日`
  }
  const start = Date.parse(period.hourStart)
  const end = start + HOUR_MS
  const format = new Intl.DateTimeFormat('zh-CN', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
    hour: '2-digit', minute: '2-digit'
  })
  const from = hourStamp(start, format)
  const to = hourStamp(end, format)
  return from.dayKey === to.dayKey
    ? `${from.date} ${from.time}–${to.time}`
    : `${from.date} ${from.time} – ${to.date} ${to.time}`
}

export function selectPeriodBuckets(buckets: readonly UsageBucket[], period: UsagePeriod): readonly UsageBucket[] {
  return period.kind === 'hour'
    ? buckets.filter((bucket) => bucket.hourStart === period.hourStart)
    : buckets.filter((bucket) => bucket.day === period.day)
}

export function UsagePeriodDialog({ period, summary, query, metric, hiddenProviders, costDisplay, active = true, onRefresh, onSelectModel, onClose }: {
  period: UsagePeriod
  summary: UsageSummary
  query: UsageSummaryInput
  metric: UsageMetric
  hiddenProviders: ReadonlySet<UsageProviderKind>
  costDisplay?: CostDisplay
  active?: boolean
  onRefresh: () => Promise<void> | void
  onSelectModel: (model: UsageModel) => void
  onClose: () => void
}) {
  const hourly = period.kind === 'hour'
  const dayQuery = useMemo(
    () => period.kind === 'day' ? dayHourlyQuery(period.day, query.timeZone) : null,
    [period, query.timeZone]
  )
  const periodBuckets = useMemo(
    () => visibleUsage(selectPeriodBuckets(summary.buckets, period), hiddenProviders),
    [hiddenProviders, period, summary.buckets]
  )
  const values = useMemo(() => usageFigures(periodBuckets), [periodBuckets])
  const providerRows = useMemo(() => Array.from(groupBuckets(periodBuckets, (bucket) => bucket.provider),
    ([provider, group]) => ({ provider, figures: usageFigures(group) }))
    .sort((a, b) => b.figures.costUsd - a.figures.costUsd || b.figures.tokens - a.figures.tokens),
  [periodBuckets])
  const windowValues = useMemo(() => usageFigures(visibleUsage(summary.buckets, hiddenProviders)),
    [hiddenProviders, summary.buckets])
  const day = useDaySnapshot(dayQuery, summary)
  const [refreshing, setRefreshing] = useState(false)

  const refresh = useCallback(async () => {
    if (refreshing) return
    setRefreshing(true)
    try {
      await onRefresh()
    } catch {
      // The parent surfaces its own read failure; the spinner still ends.
    } finally {
      setRefreshing(false)
    }
  }, [onRefresh, refreshing])

  useEffect(() => {
    if (!active) return
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.repeat || refreshing ||
          event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
      if (event.key.toLowerCase() !== 'r') return
      const target = event.target
      if (target instanceof HTMLElement &&
          (target.isContentEditable || target.closest('input, select, textarea'))) return
      event.preventDefault()
      void refresh()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [active, refresh, refreshing])

  const { totals } = values
  const pricedTokens = values.tokens - values.unpricedTokens
  const stats = [
    ['费用', formatUsageCost(values, costDisplay)],
    ['token', formatTokens(values.tokens)],
    ['每百万 token', values.costUnknown || pricedTokens <= 0 ? '—' : formatCost(values.costUsd / pricedTokens * 1_000_000, costDisplay)],
    ['缓存命中率', formatCacheHitRate(totals)]
  ]
  const chartMetric = values.costUnknown ? 'tokens' : metric
  const share = metric === 'cost'
    ? (!values.costUnknown && windowValues.costUsd > 0 ? values.costUsd / windowValues.costUsd : null)
    : windowValues.tokens > 0 ? values.tokens / windowValues.tokens : null
  const subtitle = share === null
    ? undefined
    : `${metric === 'cost' ? '占费用的' : '占 token 的'} ${formatPercent(share)}`
  const daySummary = day.summary
  const dayBuckets = daySummary ? visibleUsage(daySummary.buckets, hiddenProviders) : []
  return (
    <UsageDialog wide onClose={onClose}
      title={periodTitle(period, query.timeZone)}
      subtitle={subtitle}
      headerActions={(
        <button type="button" className="icon-button" aria-label="刷新用量" title="刷新用量 (R)"
          aria-busy={refreshing} disabled={refreshing} onClick={() => void refresh()}>
          <RefreshCw size={15} className={refreshing ? 'motion-safe:animate-spin' : undefined} aria-hidden="true" />
        </button>
      )}>
      <div className="dialog-body model-dialog-body">
        <dl className="model-stats">
          {stats.map(([label, value]) => (
            <div className="stat" key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <div className="model-share-grid">
          {!values.costUnknown && <UsageShareBar label="按费用类型统计" segments={usageSegments(values, 'cost')} metric="cost" costDisplay={costDisplay} />}
          <UsageShareBar label="按 token 类型统计" segments={usageSegments(values, 'tokens')} metric="tokens" />
        </div>
        {!hourly && dayQuery && (
          <section className="flex min-w-0 flex-col gap-3">
            <h3 className="section-title">{trendTitle(dayQuery, chartMetric)}</h3>
            {day.failed ? (
              <div className="inline-notice">
                <p>无法读取逐小时用量。</p>
                <div>
                  <button type="button" className="action-button" onClick={day.retry}>重试</button>
                </div>
              </div>
            ) : daySummary ? <UsageProviderChart buckets={dayBuckets} query={dayQuery} metric={chartMetric} costDisplay={costDisplay} /> :
              <div className="skeleton skeleton-chart" aria-hidden="true" />}
            {!daySummary && day.pending && <p role="status" className="sr-only">正在读取逐小时用量</p>}
          </section>
        )}
        <section className="flex min-w-0 flex-col gap-3">
          <h3 className="section-title">提供方明细</h3>
          <table className="breakdown-table model-table" aria-label="按提供方统计">
            <thead><tr>
              <th scope="col">提供方</th>
              <th scope="col">费用</th>
              <th scope="col">token</th>
            </tr></thead>
            <tbody>
              {providerRows.length === 0
                ? <tr><td colSpan={3} className="empty-cell">这段时间暂无用量</td></tr>
                : providerRows.map(({ provider, figures }) => (
                  <tr className="model-row" key={provider}>
                    <th scope="row">
                      <span className="flex items-center gap-2">
                        <ProviderMark provider={provider} className="size-3.5" />
                        {providerInfo[provider].label}
                      </span>
                    </th>
                    <td>{formatUsageCost(figures, costDisplay)}</td>
                    <td>{formatTokens(figures.tokens)}</td>
                  </tr>
                ))}
            </tbody>
          </table>
        </section>
        <section className="flex min-w-0 flex-col gap-3">
          <h3 className="section-title">模型明细</h3>
          <ModelBreakdownTable buckets={periodBuckets} values={values} metric={metric} costDisplay={costDisplay} onModel={onSelectModel} />
        </section>
      </div>
    </UsageDialog>
  )
}
