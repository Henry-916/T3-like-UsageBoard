import { CircleHelp, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { UsageBucket, UsageModelPrice, UsageProviderKind, UsageSummaryInput } from '../../shared/types'
import { describePeakSchedules, peakPeriodLabel } from '../../shared/pricingMultipliers'
import { convertUsdCost, formatCost, formatCnyPrice, formatPercent, formatTokens, type CostDisplay } from '../../shared/usageFormat'
import { formatUsageCost, formatCacheHitRate, providerInfo, trendTitle, usageFigures, usageSegments, visibleUsage, type UsageMetric, type UsageModel } from '../usagePresentation'
import { useDaySnapshot } from '../hooks/useDaySnapshot'
import { ModelSwitcher, modelSwitcherItems } from './ModelSwitcher'
import { ProviderMark } from './ProviderMark'
import type { UsagePeriod } from './BreakdownTable'
import { UsageDialog } from './UsageDialog'
import { dayHourlyQuery, periodTitle, selectPeriodBuckets } from './UsagePeriodDialog'
import { UsageProviderChart } from './UsageProviderChart'
import { UsageShareBar } from './UsageShareBar'

export function UsageModelDialog({ model, buckets, query, metric, hiddenProviders, price, period, costDisplay, active = true,
  onRefresh, onPrice, onSelectModel, stacked, onClose }: {
  model: UsageModel; buckets: readonly UsageBucket[]; query: UsageSummaryInput; metric: UsageMetric
  hiddenProviders: ReadonlySet<UsageProviderKind>; price?: UsageModelPrice
  period?: UsagePeriod
  /** Renders cost values and the effective price note in this currency. */
  costDisplay?: CostDisplay
  /** False while another dialog sits on top: the covered copy must not answer R. */
  active?: boolean
  onRefresh: () => Promise<void> | void
  onPrice: () => void
  /** Provided when the dialog can switch to the other models in the same window. */
  onSelectModel?: (model: UsageModel) => void
  /** Use the softer backdrop when a period dialog is underneath. */
  stacked?: boolean
  onClose: () => void
}) {
  const periodBuckets = useMemo(() => period ? selectPeriodBuckets(buckets, period) : buckets, [buckets, period])
  const filteredBuckets = useMemo(() => visibleUsage(periodBuckets, hiddenProviders), [periodBuckets, hiddenProviders])
  const modelBuckets = useMemo(() => filteredBuckets.filter((bucket) => bucket.provider === model.provider &&
    bucket.model === model.model), [filteredBuckets, model])
  const values = useMemo(() => usageFigures(modelBuckets), [modelBuckets])
  const total = useMemo(() => usageFigures(filteredBuckets).costUsd, [filteredBuckets])
  const switcherItems = useMemo(
    () => onSelectModel ? modelSwitcherItems(filteredBuckets, metric) : [],
    [filteredBuckets, metric, onSelectModel]
  )
  const [switcherOpen, setSwitcherOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const switchable = !!onSelectModel && switcherItems.length >= 2

  // A refresh can drop the candidates below two and unmount the switcher before
  // it reports closing, so never keep a stale menu flag that would eat R.
  useEffect(() => {
    if (!switchable) setSwitcherOpen(false)
  }, [switchable])

  const dayQuery = useMemo(
    () => period?.kind === 'day' ? dayHourlyQuery(period.day, query.timeZone) : null,
    [period, query.timeZone]
  )
  const day = useDaySnapshot(dayQuery, buckets)

  // Stage 1 ends the spinner; the background stage 2 never re-locks the button.
  const refresh = useCallback(async () => {
    if (refreshing) return
    setRefreshing(true)
    try {
      await onRefresh()
    } finally {
      setRefreshing(false)
    }
  }, [onRefresh, refreshing])

  useEffect(() => {
    if (!active) return
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.repeat || refreshing || switcherOpen ||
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
  }, [active, refresh, refreshing, switcherOpen])

  if (hiddenProviders.has(model.provider)) return null
  const { totals } = values
  const pricedTokens = values.tokens - values.unpricedTokens
  const stats = [
    ['费用', formatUsageCost(values, costDisplay)],
    ['token', formatTokens(values.tokens)],
    ['每百万 token', values.costUnknown || pricedTokens <= 0 ? '—' : formatCost(values.costUsd / pricedTokens * 1_000_000, costDisplay)],
    ['缓存命中率', formatCacheHitRate(totals)]
  ]
  const chartMetric = values.costUnknown ? 'tokens' : metric
  const daySummary = day.summary
  const dayModelBuckets = daySummary
    ? visibleUsage(daySummary.buckets, hiddenProviders).filter((bucket) =>
      bucket.provider === model.provider && bucket.model === model.model)
    : []
  const trendQuery = dayQuery ?? query
  const periodLabel = period ? periodTitle(period, query.timeZone) : undefined
  const subtitle = `${providerInfo[model.provider].label}${periodLabel ? ` · ${periodLabel}` : ''}${!values.costUnknown && total > 0
    ? ` · ${formatPercent(values.costUsd / total)} 费用占比` : ''}`
  const priceNote = price ? <ModelPriceNote price={price} timeZone={query.timeZone} costDisplay={costDisplay} /> : null
  return (
    <UsageDialog onClose={onClose} stacked={stacked}
      title={switchable && onSelectModel ? (<>
        <ModelSwitcher model={model} items={switcherItems} metric={metric} costDisplay={costDisplay}
          onSelect={onSelectModel} onOpenChange={setSwitcherOpen} />
        {priceNote}
      </>) : (<>
        <ProviderMark provider={model.provider} className="size-5" />{model.model}
        {priceNote}
      </>)}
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
        {(!period || period.kind === 'day') && (
          <section className="flex min-w-0 flex-col gap-3">
            <h3 className="section-title">{trendTitle(trendQuery, chartMetric)}</h3>
            {dayQuery ? (day.failed
              ? (
                <div className="inline-notice">
                  <p>无法读取逐小时用量。</p>
                  <div>
                    <button type="button" className="action-button" onClick={day.retry}>重试</button>
                  </div>
                </div>
              )
              : daySummary ? <UsageProviderChart buckets={dayModelBuckets} query={dayQuery} metric={chartMetric}
                showCacheHitRate costDisplay={costDisplay} />
                : <div className="skeleton skeleton-chart" aria-hidden="true" />)
              : <UsageProviderChart buckets={modelBuckets} query={query} metric={chartMetric}
                showCacheHitRate costDisplay={costDisplay} />}
            {dayQuery && !daySummary && day.pending && <p role="status" className="sr-only">正在读取逐小时用量</p>}
          </section>
        )}
        <div className="model-share-grid">
          {!values.costUnknown && <UsageShareBar label="按费用类型统计" segments={usageSegments(values, 'cost')} metric="cost" costDisplay={costDisplay} />}
          <UsageShareBar label="按 token 类型统计" segments={usageSegments(values, 'tokens')} metric="tokens" />
        </div>
      </div>
      {values.unpricedRecords > 0 && (
        <footer className="dialog-footer model-dialog-footer">
          <span>{values.unpricedTokens > 0 ? `${formatTokens(values.unpricedTokens)} token 未定价` : '部分记录未定价'}</span>
          <button className="action-button primary-action" type="button" onClick={onPrice}>设置价格</button>
        </footer>
      )}
    </UsageDialog>
  )
}

function priceText(value: number): string {
  return String(Number(value.toPrecision(6)))
}

/** A compact per-million price rendered in the active display currency. */
function priceLabel(usd: number, display?: CostDisplay): string {
  const converted = convertUsdCost(usd, display)
  // CNY follows the active rate's decimals; USD keeps the compact six-digit form.
  return display?.currency === 'CNY' ? formatCnyPrice(converted, display) : priceText(converted)
}

function peakPriceParts(price: UsageModelPrice, factor: number, display?: CostDisplay): string[] {
  const fields: [string, number | undefined][] = [
    ['入', price.inputCostPerMillionTokens],
    ['出', price.outputCostPerMillionTokens],
    ['读', price.cacheReadCostPerMillionTokens],
    ['创', price.cacheWriteCostPerMillionTokens]
  ]
  return fields.flatMap(([label, value]) => typeof value === 'number'
    ? [`${label} ${priceLabel(value * factor, display)}`] : [])
}

const priceRows = [
  ['输入', 'inputCostPerMillionTokens'],
  ['输出', 'outputCostPerMillionTokens'],
  ['缓存读取', 'cacheReadCostPerMillionTokens'],
  ['缓存创建', 'cacheWriteCostPerMillionTokens']
] as const

function ModelPriceNote({ price, timeZone, costDisplay }: {
  price: UsageModelPrice; timeZone: string; costDisplay?: CostDisplay
}) {
  const id = useId()
  const note = useRef<HTMLSpanElement>(null)
  const tip = useRef<HTMLSpanElement>(null)
  const [dismissed, setDismissed] = useState(false)
  const [open, setOpen] = useState(false)
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null)
  const schedules = describePeakSchedules(price.multipliers, timeZone)
  const singleSchedule = schedules.length === 1 ? schedules[0] : undefined
  const priceUnit = costDisplay?.currency === 'CNY' ? '¥' : 'US$'

  const place = useCallback(() => {
    const anchor = note.current
    const panel = tip.current
    if (!anchor || !panel || panel.offsetWidth === 0) return
    const rect = anchor.getBoundingClientRect()
    if (rect.bottom < 0 || rect.top > window.innerHeight) {
      setPosition(null)
      return
    }
    const edge = 8
    const gap = 7
    const left = Math.round(Math.min(
      Math.max(edge, rect.left),
      Math.max(edge, window.innerWidth - panel.offsetWidth - edge)
    ))
    const below = rect.bottom + gap + panel.offsetHeight <= window.innerHeight - edge
    const top = Math.round(below ? rect.bottom + gap : Math.max(edge, rect.top - panel.offsetHeight - gap))
    setPosition((current) => current?.left === left && current?.top === top ? current : { left, top })
  }, [])

  useLayoutEffect(() => {
    place()
  }, [dismissed, open, place])

  useEffect(() => {
    function update() { place() }
    function hide() { setDismissed(true) }
    window.addEventListener('resize', update)
    // Capture scroll so the dialog body's own scroll also drops the stale anchor.
    window.addEventListener('scroll', update, true)
    window.addEventListener('blur', hide)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
      window.removeEventListener('blur', hide)
    }
  }, [place])

  return (
    <span ref={note} className="model-price-note" data-dismissed={dismissed}
      onPointerEnter={() => { setDismissed(false); setOpen(true); place() }}
      onPointerLeave={() => setOpen(false)}>
      <button type="button" aria-label="查看生效单价" aria-describedby={id}
        onFocus={() => { setDismissed(false); setOpen(true); place() }}
        onBlur={() => setOpen(false)}
        onClick={() => setDismissed(false)}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || dismissed) return
          event.preventDefault()
          event.stopPropagation()
          setDismissed(true)
        }}>
        <CircleHelp size={14} aria-hidden="true" />
      </button>
      <span ref={tip} id={id} role="tooltip" className="model-price-tip"
        style={{
          left: position?.left ?? 0,
          top: position?.top ?? 0,
          visibility: position ? 'visible' : 'hidden'
        }}>
        <span className={`model-price-table${singleSchedule ? ' model-price-table-peak' : ''}`}
          role="table" aria-label="生效单价">
          <span className="model-price-row model-price-head" role="row">
            <span role="columnheader">类型</span>
            {singleSchedule ? (
              <>
                <span role="columnheader">峰期（{priceUnit}/M）</span>
                <span role="columnheader">谷期（{priceUnit}/M）</span>
              </>
            ) : (
              <span role="columnheader">价格（{priceUnit}/M）</span>
            )}
          </span>
          {priceRows.map(([label, key]) => {
            const value = price[key]
            if (singleSchedule) {
              const { factor } = singleSchedule
              const peak = value === undefined ? undefined : (factor < 1 ? value : value * factor)
              const offPeak = value === undefined ? undefined : (factor < 1 ? value * factor : value)
              return (
                <span className="model-price-row" role="row" key={key}>
                  <span role="cell">{label}</span>
                  <strong role="cell">{peak === undefined ? '—' : priceLabel(peak, costDisplay)}</strong>
                  <strong role="cell">{offPeak === undefined ? '—' : priceLabel(offPeak, costDisplay)}</strong>
                </span>
              )
            }
            return (
              <span className="model-price-row" role="row" key={key}>
                <span role="cell">{label}</span>
                <strong role="cell">{value === undefined ? '—' : priceLabel(value, costDisplay)}</strong>
              </span>
            )
          })}
        </span>
        {price.tiers?.map((tier) => (
          <span className="model-price-extra" key={tier.threshold}>
            超过 {formatTokens(tier.threshold)}：输入 {priceLabel(tier.inputCostPerMillionTokens, costDisplay)} ·
            输出 {priceLabel(tier.outputCostPerMillionTokens, costDisplay)}
            {tier.cacheReadCostPerMillionTokens === undefined ? '' : ` · 缓存读取 ${priceLabel(tier.cacheReadCostPerMillionTokens, costDisplay)}`}
            {tier.cacheWriteCostPerMillionTokens === undefined ? '' : ` · 缓存创建 ${priceLabel(tier.cacheWriteCostPerMillionTokens, costDisplay)}`}
          </span>
        ))}
        {singleSchedule ? (
          <span className="model-price-extra">
            {peakPeriodLabel(singleSchedule.factor)}：{singleSchedule.schedule}
          </span>
        ) : schedules.map(({ schedule, factor }) => {
          const prices = peakPriceParts(price, factor, costDisplay)
          return (
            <span className="model-price-extra" key={`${schedule}:${factor}`}>
              {peakPeriodLabel(factor)}：{schedule}{prices.length ? `（${prices.join(' · ')}）` : ''}
            </span>
          )
        })}
        {price.custom && <span className="model-price-extra model-price-custom">自定义价格</span>}
      </span>
    </span>
  )
}
