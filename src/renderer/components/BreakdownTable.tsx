import { ArrowDown, ArrowUp, ChevronsUpDown } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { UsageBucket, UsageProviderKind, UsageSummaryInput } from '../../shared/types'
import { formatPercent, formatTokens, type CostDisplay } from '../../shared/usageFormat'
import {
  cacheHitRate, formatCacheHitRate, formatMetric, formatUsageCost, groupBuckets, metricValue, providerInfo,
  usageDayFormat, usageFigures, type UsageFigures, type UsageMetric, type UsageModel
} from '../usagePresentation'
import { ProviderMark } from './ProviderMark'
import { Segmented } from './TopBar'

type SortKey = UsageMetric | 'cacheHitRate'
type Sort = { key: SortKey; direction: 'ascending' | 'descending' }

/** A drill-down target: one elapsed hour slot or one IANA-local calendar day. */
export type UsagePeriod =
  | { kind: 'hour'; hourStart: string }
  | { kind: 'day'; day: string }

export function BreakdownTable({ buckets, query, values, metric, activeProviders, costDisplay, onModel, onPeriod }: {
  buckets: readonly UsageBucket[]
  query: UsageSummaryInput
  values: UsageFigures
  metric: UsageMetric
  activeProviders: readonly UsageProviderKind[]
  costDisplay?: CostDisplay
  onModel: (model: UsageModel) => void
  onPeriod: (period: UsagePeriod) => void
}) {
  const [breakdown, setBreakdown] = useState<'model' | 'time'>('model')
  const breakdownOptions = [{ value: 'model', label: '模型' }, { value: 'time', label: query.resolution === 'hour' ? '小时' : '天' }] as const
  return (
    <section className="flex min-w-0 flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="section-title">明细</h2>
        <Segmented label="明细分组" value={breakdown} options={breakdownOptions} onChange={setBreakdown} />
      </div>
      {breakdown === 'model'
        ? <ModelBreakdownTable key={metric} buckets={buckets} values={values} metric={metric} costDisplay={costDisplay}
          onModel={onModel} />
        : <TimeTable buckets={buckets} activeProviders={activeProviders} metric={metric} query={query}
          costDisplay={costDisplay} onPeriod={onPeriod} />}
    </section>
  )
}

export function ModelBreakdownTable({ buckets, values, metric, costDisplay, onModel }: {
  buckets: readonly UsageBucket[]; values: UsageFigures; metric: UsageMetric; costDisplay?: CostDisplay
  onModel: (model: UsageModel) => void
}) {
  const [sort, setSort] = useState<Sort>({ key: metric, direction: 'descending' })
  const models = useMemo(() => Array.from(
    groupBuckets(buckets, (bucket) => JSON.stringify([bucket.provider, bucket.model])).values(),
    (group) => {
      const figures = usageFigures(group)
      return {
        ...figures, provider: group[0].provider, model: group[0].model,
        hitRate: cacheHitRate(figures.totals)
      }
    }
  ), [buckets])
  const sorted = [...models].sort((a, b) => {
    if (sort.key === 'cacheHitRate') {
      const aRate = a.hitRate
      const bRate = b.hitRate
      // Models without input tokens always sink to the bottom, like unpriced models.
      if (aRate === null || bRate === null) {
        if (aRate !== bRate) return aRate === null ? 1 : -1
      } else if (aRate !== bRate) {
        return sort.direction === 'ascending' ? aRate - bRate : bRate - aRate
      }
      return b.tokens - a.tokens || a.model.localeCompare(b.model)
    }
    if (sort.key === 'cost' && a.costUnknown !== b.costUnknown) return a.costUnknown ? 1 : -1
    const diff = metricValue(b, sort.key) - metricValue(a, sort.key)
    return (sort.direction === 'ascending' ? -diff : diff) || b.tokens - a.tokens || a.model.localeCompare(b.model)
  })
  const peak = models.reduce((max, model) => Math.max(max, metricValue(model, metric)), 0)
  const total = metricValue(values, metric)

  function sortColumn(key: SortKey, label: string) {
    const active = sort.key === key
    const next = active && sort.direction === 'descending' ? 'ascending' : 'descending'
    const Arrow = !active ? ChevronsUpDown : sort.direction === 'descending' ? ArrowDown : ArrowUp
    return (
      <th scope="col" aria-sort={active ? sort.direction : undefined}>
        <button type="button" className="column-sort"
          aria-label={`按${label}${next === 'ascending' ? '升序' : '降序'}排列`}
          onClick={() => setSort({ key, direction: next })}>
          {label}<Arrow size={12} aria-hidden="true" />
        </button>
      </th>
    )
  }
  return (
    <table className="breakdown-table model-table" aria-label="按模型统计">
      <thead><tr>
        <th scope="col"><span aria-hidden="true">#</span><span className="sr-only">序号</span></th>
        <th scope="col">模型</th>
        <th scope="col" title={metric === 'cost' ? '费用占比' : 'token 占比'}>占比</th>
        {sortColumn('cost', '费用')}
        {sortColumn('tokens', 'token')}
        {sortColumn('cacheHitRate', '缓存命中率')}
      </tr></thead>
      <tbody>
        {sorted.length === 0 ? <tr><td colSpan={6} className="empty-cell">这段时间暂无用量</td></tr> :
          sorted.map((model, index) => {
            const key = `${model.provider}:${model.model}`
            const value = metricValue(model, metric)
            const share = metric === 'cost' && model.costUnknown ? null : total > 0 ? value / total : 0
            return (
              <tr className="model-row" key={key}>
                <td className="text-xs">{index + 1}</td>
                <th scope="row">
                  <button type="button" className="model-row-button" aria-haspopup="dialog" onClick={() => onModel(model)}>
                    <ProviderMark provider={model.provider} className="size-3.5" />
                    <span className="sr-only">{providerInfo[model.provider].label}：</span>
                    <span className="min-w-0 wrap-anywhere">{model.model}</span>
                  </button>
                  {value > 0 && peak > 0 && (
                    <div className="model-share-track" aria-hidden="true">
                      <div style={{ width: `max(5px, ${value / peak * 100}%)`, backgroundColor: providerInfo[model.provider].color }} />
                    </div>
                  )}
                </th>
                <td>{share === null ? '—' : formatPercent(share)}</td>
                <td className={sort.key === 'cost' && !model.costUnknown ? 'text-ink' : undefined}>{formatUsageCost(model, costDisplay)}</td>
                <td className={sort.key === 'tokens' ? 'text-ink' : undefined}>{formatTokens(model.tokens)}</td>
                <td className={sort.key === 'cacheHitRate' && model.hitRate !== null ? 'text-ink' : undefined}>{formatCacheHitRate(model.totals)}</td>
              </tr>
            )
          })}
      </tbody>
    </table>
  )
}

export function timeBreakdown(buckets: readonly UsageBucket[], hourly: boolean) {
  return [...groupBuckets(buckets, (bucket) => (hourly ? bucket.hourStart : bucket.day) ?? '')]
    .filter(([period]) => period)
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([period, group]) => ({
      period, values: usageFigures(group),
      byProvider: new Map(Array.from(groupBuckets(group, (bucket) => bucket.provider), ([provider, list]) => [
        provider, usageFigures(list)
      ] as const))
    }))
}

export function TimeTable({ buckets, activeProviders, metric, query, costDisplay, onPeriod }: {
  buckets: readonly UsageBucket[]; activeProviders: readonly UsageProviderKind[]; metric: UsageMetric
  query: UsageSummaryInput; costDisplay?: CostDisplay; onPeriod: (period: UsagePeriod) => void
}) {
  const hourly = query.resolution === 'hour'
  const timeLabel = hourly ? '小时' : '天'
  const rows = useMemo(() => timeBreakdown(buckets, hourly), [buckets, hourly])
  const hourOptions = { timeZone: query.timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } as const
  const hourFormat = new Intl.DateTimeFormat('zh-CN', hourOptions)
  const hourDetail = new Intl.DateTimeFormat('zh-CN', {
    ...hourOptions, month: 'short', day: 'numeric', timeZoneName: 'shortOffset'
  })
  return (
    <div className="breakdown-scroll" tabIndex={0} role="region" aria-label={`按${timeLabel}统计`}>
      <table className="breakdown-table day-table" aria-label={`按${timeLabel}统计，提供方列显示${metric === 'cost' ? '费用' : 'token'}`}>
        <thead><tr>
          <th scope="col">{timeLabel}</th>
          {activeProviders.map((provider) => <th scope="col" key={provider}>{providerInfo[provider].label}</th>)}
          <th scope="col">总计</th>
          <th scope="col">token</th>
        </tr></thead>
        <tbody>
          {rows.length === 0 ? <tr><td colSpan={activeProviders.length + 3} className="empty-cell">这段时间暂无用量</td></tr> :
            rows.map(({ period, values, byProvider }) => (
              <tr className="model-row" key={period}>
                <th scope="row" title={hourly ? hourDetail.format(new Date(period)) : undefined}>
                  <button type="button" className="model-row-button period-row-button" aria-haspopup="dialog"
                    onClick={() => onPeriod(hourly ? { kind: 'hour', hourStart: period } : { kind: 'day', day: period })}>
                    <time dateTime={period}>{(hourly ? hourFormat : usageDayFormat).format(new Date(period))}</time>
                  </button>
                </th>
                {activeProviders.map((provider) => {
                  const value = byProvider.get(provider)
                  return <td key={provider}>{!value ? '—' : metric === 'cost' ? formatUsageCost(value, costDisplay) : formatMetric(value.tokens, metric)}</td>
                })}
                <td className={metric === 'cost' ? 'text-ink' : undefined}>{formatUsageCost(values, costDisplay)}</td>
                <td className={metric === 'tokens' ? 'text-ink' : undefined}>{formatTokens(values.tokens)}</td>
              </tr>
            ))}
        </tbody>
      </table>
    </div>
  )
}
