import * as React from 'react'
import { Children, Fragment, createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { buildUsageChartColumns, chartTipOffset, smoothCurve, UsageProviderChart } from '../src/renderer/components/UsageProviderChart'
import { aggregateUsage } from '../src/main/usage/aggregation'
import { EMPTY_TOTALS, totalTokens, type UsageRecord, type UsageSummaryInput } from '../src/shared/types'

vi.mock('react', { spy: true })

const pricing = {
  rates: new Map(),
  status: { status: 'unavailable', source: 'test', fetchedAt: null, knownModels: 0 }
} as const

const record = (timestamp: string, data: Partial<UsageRecord> = {}): UsageRecord => ({
  provider: 'codex', model: 'test', timestampMs: Date.parse(timestamp),
  sessionId: 'test', speed: 'standard', dedupeKey: null, reportedCostUsd: 0.00123,
  totals: { ...EMPTY_TOTALS, uncachedInputTokens: 10, cachedInputTokens: 20, cacheCreationTokens: 30,
    outputTokens: 40, reasoningTokens: 5 },
  ...data
})

describe('usage chart columns', () => {
  it('uses exact start-anchored hours, combines local midnight splits, and zero-fills gaps', () => {
    const query: UsageSummaryInput = {
      resolution: 'hour', sinceDay: '2026-10-31', untilDay: '2026-11-01', timeZone: 'America/New_York',
      sinceTime: '2026-10-31T23:30:15-04:00', untilTime: '2026-11-01T02:30:15-05:00'
    }
    const priced = { ...pricing, rates: new Map([['test', {
      standard: { input: 0.000123, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 },
      fast: null, ultrafast: null, tiers: [], multipliers: []
    }]]) }
    const buckets = aggregateUsage([
      record('2026-11-01T03:30:14.999Z'),
      record('2026-11-01T03:30:15Z'),
      record('2026-11-01T04:10:00Z', { model: 'second' }),
      record('2026-11-01T05:45:00Z', { provider: 'claude' }),
      record('2026-11-01T06:45:00Z'),
      record('2026-11-01T07:30:15Z')
    ], query, priced, {})
    expect(buckets.slice(0, 2).map(({ day }) => day)).toEqual(['2026-10-31', '2026-11-01'])
    const { columns, providers } = buildUsageChartColumns(buckets, query, 'tokens')
    expect(providers.map(({ id }) => id)).toEqual(['codex', 'claude'])
    expect(columns.map(({ period, total }) => [period, total])).toEqual([
      ['2026-11-01T03:30:15.000Z', 200],
      ['2026-11-01T04:30:15.000Z', 0],
      ['2026-11-01T05:30:15.000Z', 100],
      ['2026-11-01T06:30:15.000Z', 100]
    ])
    expect(columns[2].values).toEqual({ antigravity: 0, opencode: 0, codex: 0, claude: 100 })
    expect(columns.reduce((sum, col) => sum + col.total, 0)).toBe(
      buckets.reduce((sum, row) => sum + totalTokens(row.totals), 0)
    )
    const cost = buildUsageChartColumns(buckets, query, 'cost').columns
    expect(cost[0].values.codex).toBeCloseTo(0.00123, 10)
    expect(cost.reduce((sum, col) => sum + col.total, 0)).toBeCloseTo(
      buckets.reduce((sum, row) => sum + row.costUsd, 0), 10
    )
  })

  it('includes a final partial hour without inventing a slot at the upper bound', () => {
    const sinceTime = '2026-07-01T16:17:00Z'
    const query: UsageSummaryInput = {
      resolution: 'hour', sinceDay: '2026-07-01', untilDay: '2026-07-01', timeZone: 'Asia/Kathmandu',
      sinceTime, untilTime: '2026-07-01T17:33:00Z'
    }
    const buckets = aggregateUsage([
      record('2026-07-01T17:32:59.999Z'), record(query.untilTime!)
    ], query, pricing, {})
    expect(buildUsageChartColumns(buckets, query, 'tokens').columns.map(({ period, total }) => [period, total]))
      .toEqual([['2026-07-01T16:17:00.000Z', 0], ['2026-07-01T17:17:00.000Z', 100]])
  })

  it('fills inclusive IANA-local calendar keys across DST, independent of UTC date and day length', () => {
    const query: UsageSummaryInput = {
      sinceDay: '2026-03-07', untilDay: '2026-03-10', timeZone: 'America/New_York'
    }
    const buckets = aggregateUsage([
      record('2026-03-07T04:59:59.999Z'),
      record('2026-03-07T05:00:00Z'),
      record('2026-03-09T03:59:59.999Z', { provider: 'opencode' }),
      record('2026-03-11T03:59:59.999Z'),
      record('2026-03-11T04:00:00Z')
    ], query, pricing, {})
    expect(buildUsageChartColumns(buckets, query, 'tokens').columns.map(({ period, total }) => [period, total]))
      .toEqual([['2026-03-07', 100], ['2026-03-08', 100], ['2026-03-09', 0], ['2026-03-10', 100]])
  })

  it('weights cache hit rate by aggregated input tokens per slot', () => {
    const query: UsageSummaryInput = {
      resolution: 'hour', sinceDay: '2026-10-31', untilDay: '2026-11-01', timeZone: 'America/New_York',
      sinceTime: '2026-10-31T23:30:15-04:00', untilTime: '2026-11-01T02:30:15-05:00'
    }
    const buckets = aggregateUsage([
      // These two day keys share the midnight-spanning anchored hour.
      record('2026-11-01T03:30:15Z', { totals: { ...EMPTY_TOTALS, cachedInputTokens: 90, uncachedInputTokens: 10 } }),
      record('2026-11-01T04:10:00Z', { totals: { ...EMPTY_TOTALS, cachedInputTokens: 10, uncachedInputTokens: 290 } }),
      // Cache creation belongs in the denominator even without cached reads.
      record('2026-11-01T05:45:00Z', { totals: { ...EMPTY_TOTALS, cacheCreationTokens: 10 } })
    ], query, pricing, {})
    const { columns } = buildUsageChartColumns(buckets, query, 'tokens')
    expect(columns.map(({ period }) => period)).toEqual([
      '2026-11-01T03:30:15.000Z',
      '2026-11-01T04:30:15.000Z',
      '2026-11-01T05:30:15.000Z',
      '2026-11-01T06:30:15.000Z'
    ])
    expect(columns[0].cachedInputTokens).toBe(100)
    expect(columns[0].inputTokens).toBe(400)
    expect(columns[0].cacheHitRate).toBeCloseTo(0.25, 10)
    expect(columns[1].cachedInputTokens).toBe(0)
    expect(columns[1].inputTokens).toBe(0)
    expect(columns[1].cacheHitRate).toBeNull()
    expect(columns[2].cachedInputTokens).toBe(0)
    expect(columns[2].inputTokens).toBe(10)
    expect(columns[2].cacheHitRate).toBe(0)
    expect(columns[3].cacheHitRate).toBeNull()
  })
})

describe('usage chart monotone cubic curve', () => {
  it('passes through every observed period without overshooting, including flat gaps', () => {
    const points = [0, 100, 101, 0, 0, 15, 16].map((y, x) => ({ x, y }))
    const segments = smoothCurve(points)
    expect(segments).toHaveLength(points.length - 1)
    segments.forEach(({ from, c1, c2, to }, i) => {
      expect(from).toBe(points[i])
      expect(to).toBe(points[i + 1])
      for (let sample = 1; sample < 40; sample++) {
        const t = sample / 40
        const u = 1 - t
        const y = u ** 3 * from.y + 3 * u ** 2 * t * c1.y + 3 * u * t ** 2 * c2.y + t ** 3 * to.y
        expect(y).toBeGreaterThanOrEqual(Math.min(from.y, to.y) - 1e-9)
        expect(y).toBeLessThanOrEqual(Math.max(from.y, to.y) + 1e-9)
      }
    })
    expect(smoothCurve([points[0]])).toEqual([])
  })
})

describe('usage chart tooltip positioning', () => {
  it('follows the pointer, flips when necessary, and stays inside narrow plots', () => {
    expect(chartTipOffset(22, 300, 152)).toBe(30)
    expect(chartTipOffset(280, 300, 152)).toBe(120)
    expect(chartTipOffset(70, 160, 152)).toBe(0)
    expect(chartTipOffset(30, 40, 152)).toBe(0)
  })

  it('moves the tooltip within a period without scheduling another chart render', () => {
    const query = { sinceDay: '2026-11-18', untilDay: '2026-11-19', timeZone: 'UTC' }
    const buckets = aggregateUsage([record('2026-11-18T12:00:00Z')], query, pricing, {})
    const setPeriod = vi.fn()
    const style = { transform: '' }
    const plane = {
      clientWidth: 300, clientHeight: 200,
      getBoundingClientRect: () => ({ width: 300, height: 200, left: 0, top: 0 })
    }
    vi.mocked(React.useState)
      .mockImplementationOnce(() => [null, setPeriod])
      .mockImplementationOnce(() => [query.sinceDay, vi.fn()]) // Keyboard selection mounts the tip.
      .mockImplementationOnce(() => [true, vi.fn()])
    vi.mocked(React.useRef)
      .mockImplementationOnce(() => ({ current: plane }))
      .mockImplementationOnce(() => ({ current: { style, offsetWidth: 100, offsetHeight: 40 } }))
      .mockImplementationOnce(() => ({ current: null }))
      .mockImplementationOnce(() => ({ current: null }))
      .mockImplementationOnce(() => ({ current: 0 }))
    vi.mocked(React.useLayoutEffect).mockImplementationOnce(() => {}).mockImplementationOnce(() => {})
    vi.mocked(React.useMemo).mockImplementationOnce(compute => compute())
    vi.mocked(React.useCallback).mockImplementationOnce(callback => callback)
    vi.mocked(React.useId).mockReturnValueOnce('test-chart')

    const view = UsageProviderChart({ buckets, query, metric: 'tokens' })
    const plot = Children.toArray(view.props.children).find(element =>
      isValidElement<{ className?: string }>(element) && element.props.className === 'ud-usage-chart-plot'
    ) as ReactElement<{
      children: ReactNode
      onPointerMove: (event: { pointerType: string; clientX: number; clientY: number; currentTarget: typeof plane }) => void
      onPointerLeave: (event: { pointerType: string }) => void
    }>
    const move = (clientX: number, clientY: number) => plot.props.onPointerMove({
      clientX, clientY, currentTarget: plane, pointerType: 'mouse'
    })
    move(20, 30)
    expect(style.transform).toBe('translate(28px, 38px)')
    move(40, 50)
    expect(style.transform).toBe('translate(48px, 58px)')
    expect(setPeriod.mock.calls).toEqual([['2026-11-18']])
    move(250, 50)
    expect(setPeriod).toHaveBeenLastCalledWith('2026-11-19')
    plot.props.onPointerLeave({ pointerType: 'mouse' })
    plot.props.onPointerLeave({ pointerType: 'mouse' })
    expect(setPeriod.mock.calls).toEqual([['2026-11-18'], ['2026-11-19'], [null]])
  })
})

describe('usage chart axes', () => {
  it('uses full USD amounts and short Chinese dates for daily data', () => {
    const query = { sinceDay: '2026-11-18', untilDay: '2026-11-24', timeZone: 'UTC' }
    const priced = { ...pricing, rates: new Map([['test', {
      standard: { input: 0, output: 85 / 620_000_000, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 },
      fast: null, ultrafast: null, tiers: [], multipliers: []
    }]]) }
    const buckets = aggregateUsage([
      record('2026-11-18T12:00:00Z', { reportedCostUsd: 85, totals: { ...EMPTY_TOTALS, outputTokens: 620_000_000 } })
    ], query, priced, {})
    const cost = renderToStaticMarkup(createElement(UsageProviderChart, { buckets, query, metric: 'cost' }))
    expect(cost).toContain('US$100.00')
    expect(cost).toContain('US$50.00')
    expect(cost).toContain('11月18日')
    expect(cost).toContain('11月21日')
    expect(cost).toContain('11月24日')
    const tokens = renderToStaticMarkup(createElement(UsageProviderChart, { buckets, query, metric: 'tokens' }))
    expect(tokens).toContain('800M')
    expect(tokens).toContain('200M')
  })
})

describe('usage chart cache hit rate mini bars', () => {
  const rate = (timestamp: string, cached: number, uncached: number) => record(timestamp, {
    totals: { ...EMPTY_TOTALS, cachedInputTokens: cached, uncachedInputTokens: uncached }
  })
  const filled = [record('2026-11-20T12:00:00Z', {
    totals: { ...EMPTY_TOTALS, cachedInputTokens: 75, uncachedInputTokens: 200, cacheCreationTokens: 25 }
  })]

  function chartHtml(sinceDay: string, untilDay: string, rows: UsageRecord[], show = true): string {
    const range: UsageSummaryInput = { sinceDay, untilDay, timeZone: 'UTC' }
    const buckets = aggregateUsage(rows, range, pricing, {})
    return renderToStaticMarkup(createElement(UsageProviderChart, {
      buckets, query: range, metric: 'tokens', showCacheHitRate: show
    }))
  }

  function attr(tag: string, name: string): string {
    return tag.match(new RegExp(` ${name}="([^"]*)"`))?.[1] ?? ''
  }

  function mini(html: string): string {
    return html.match(/<svg class="ud-usage-chart-rate-svg"[\s\S]*?<\/svg>/)?.[0] ?? ''
  }

  function rects(html: string): Record<string, string>[] {
    return [...mini(html).matchAll(/<rect\b[^>]*>/g)].map(([tag]) => {
      const bar: Record<string, string> = {
        x: attr(tag, 'x'), y: attr(tag, 'y'), width: attr(tag, 'width'), height: attr(tag, 'height'),
        fill: attr(tag, 'fill')
      }
      const opacity = attr(tag, 'fill-opacity')
      if (opacity) bar.opacity = opacity
      return bar
    })
  }

  function labels(html: string): string[] {
    const axis = html.match(/<div class="ud-usage-chart-rate-y"[\s\S]*?<\/div>/)?.[0] ?? ''
    return [...axis.matchAll(/>(\d+%)<\/span>/g)].map(([, tick]) => tick)
  }

  it('keeps the primary chart unchanged when the mini chart is off', () => {
    const html = chartHtml('2026-11-18', '2026-11-22', filled, false)
    expect(html).toContain('class="ud-usage-chart"')
    expect(html).not.toContain('ud-usage-chart-with-rate')
    expect(html).not.toContain('ud-usage-chart-rate-y')
    expect(html).not.toContain('ud-usage-chart-rate-svg')
    expect(html).not.toContain('#4ea885')
    expect(html).not.toContain('与缓存命中率')
  })

  it('lays out the shared rows and the left-hand rate axis', () => {
    const html = chartHtml('2026-11-18', '2026-11-22', filled)
    expect(html).toContain('ud-usage-chart-with-rate')
    expect(html).toContain('ud-usage-chart-primary-svg')
    expect(html).toContain('ud-usage-chart-rate-y')
    expect(html).not.toContain('ud-usage-chart-y-right')
    expect(html).toContain('与缓存命中率"')
    expect(labels(html)).toEqual(['0%', '50%', '100%'])
    expect([...mini(html).matchAll(/<line\b[^>]*>/g)]).toHaveLength(3)
  })

  it('draws a translucent bar, its 1.5px cap, and nothing for empty slots', () => {
    const html = chartHtml('2026-11-18', '2026-11-22', filled)
    expect(mini(html)).toContain('viewBox="0 0 960 64"')
    expect(rects(html)).toEqual([
      { x: '468', y: '49', width: '24', height: '15', fill: '#4ea885', opacity: '0.28' },
      { x: '468', y: '49', width: '24', height: '1.5', fill: '#4ea885' }
    ])
    const primary = html.match(/<svg class="ud-usage-chart-primary-svg"[\s\S]*?<\/svg>/)?.[0] ?? ''
    expect(primary).not.toContain('<rect')
    expect(primary).not.toContain('#4ea885')
  })

  it('distinguishes a genuine 0% foot from an empty slot', () => {
    const html = chartHtml('2026-11-18', '2026-11-22', [
      rate('2026-11-18T12:00:00Z', 0, 100),
      rate('2026-11-20T12:00:00Z', 50, 50)
    ])
    const bars = rects(html)
    expect(bars.find((bar) => bar.x === '0')).toEqual(
      { x: '0', y: '62', width: '24', height: '2', fill: '#4ea885' }
    )
    expect(bars.some((bar) => bar.x === '228' || bar.x === '708' || bar.x === '936')).toBe(false)
  })

  it('clamps edge bars and adapts their width across 1, 7 and 90 days', () => {
    const single = rects(chartHtml('2026-11-20', '2026-11-20', [rate('2026-11-20T12:00:00Z', 100, 0)]))
    expect(single).toEqual([
      { x: '468', y: '4', width: '24', height: '60', fill: '#4ea885', opacity: '0.28' },
      { x: '468', y: '4', width: '24', height: '1.5', fill: '#4ea885' }
    ])

    const seven = rects(chartHtml('2026-11-18', '2026-11-24', [
      rate('2026-11-18T12:00:00Z', 100, 0),
      rate('2026-11-24T12:00:00Z', 50, 50)
    ])).filter((bar) => bar.height !== '1.5')
    expect(seven).toEqual([
      { x: '0', y: '4', width: '24', height: '60', fill: '#4ea885', opacity: '0.28' },
      { x: '936', y: '34', width: '24', height: '30', fill: '#4ea885', opacity: '0.28' }
    ])

    const ninety = rects(chartHtml('2026-08-01', '2026-10-29', [
      rate('2026-08-01T12:00:00Z', 100, 0),
      rate('2026-10-29T12:00:00Z', 0, 100)
    ]))
    const barW = (960 / 89) * 0.56
    const first = ninety.find((bar) => bar.opacity === '0.28')!
    expect(first.x).toBe('0')
    expect(first.y).toBe('4')
    expect(first.height).toBe('60')
    expect(Number(first.width)).toBeCloseTo(barW, 10)
    const last = ninety.find((bar) => bar.height === '2')!
    expect(Number(last.x)).toBeCloseTo(960 - barW, 10)
    expect(Number(last.width)).toBeCloseTo(barW, 10)
  })

  it('keeps three guides but only the 0% label when the window has no input', () => {
    const html = chartHtml('2026-11-18', '2026-11-18', [])
    expect(labels(html)).toEqual(['0%'])
    expect([...mini(html).matchAll(/<line\b[^>]*>/g)]).toHaveLength(3)
    expect(rects(html)).toEqual([])
  })
})

function textContent(node: ReactNode): string {
  return Children.toArray(node).map((child) => {
    if (typeof child === 'string' || typeof child === 'number') return String(child)
    if (isValidElement<{ children?: ReactNode }>(child)) return textContent(child.props.children)
    return ''
  }).join('')
}

describe('usage chart cache hit rate readings', () => {
  const query: UsageSummaryInput = { sinceDay: '2026-11-18', untilDay: '2026-11-22', timeZone: 'UTC' }
  const buckets = aggregateUsage([
    record('2026-11-18T12:00:00Z', { totals: { ...EMPTY_TOTALS, cachedInputTokens: 50, uncachedInputTokens: 50 } }),
    record('2026-11-20T12:00:00Z', {
      totals: { ...EMPTY_TOTALS, cachedInputTokens: 75, uncachedInputTokens: 200, cacheCreationTokens: 25 }
    })
  ], query, pricing, {})

  function mount(hover: string | null, keyboard: string | null, focused: boolean) {
    const style = { transform: '' }
    const setHover = vi.fn()
    const plane = {
      clientWidth: 300, clientHeight: 300,
      getBoundingClientRect: () => ({ width: 300, height: 300, left: 0, top: 0 })
    }
    vi.mocked(React.useState)
      .mockImplementationOnce(() => [hover, setHover])
      .mockImplementationOnce(() => [keyboard, vi.fn()])
      .mockImplementationOnce(() => [focused, vi.fn()])
    vi.mocked(React.useRef)
      .mockImplementationOnce(() => ({ current: plane }))
      .mockImplementationOnce(() => ({ current: { style, offsetWidth: 100, offsetHeight: 40 } }))
      .mockImplementationOnce(() => ({ current: null }))
      .mockImplementationOnce(() => ({ current: null }))
      .mockImplementationOnce(() => ({ current: 0 }))
    vi.mocked(React.useLayoutEffect).mockImplementationOnce(() => {}).mockImplementationOnce(() => {})
    vi.mocked(React.useMemo).mockImplementationOnce(compute => compute())
    vi.mocked(React.useCallback).mockImplementationOnce(callback => callback)
    vi.mocked(React.useId).mockReturnValueOnce('test-chart')
    const view = UsageProviderChart({ buckets, query, metric: 'tokens', showCacheHitRate: true })
    return { view, plane, style, setHover }
  }

  type Element = ReactElement<{ className?: string; children?: ReactNode; 'aria-live'?: string }>

  function part(children: ReactNode, test: (element: Element) => boolean): Element | undefined {
    return Children.toArray(children).find((element): element is Element =>
      isValidElement<Element['props']>(element) && test(element as Element)
    )
  }

  function plotOf(view: Element) {
    return part(view.props.children, ({ props }) => props.className === 'ud-usage-chart-plot')
  }

  function nodesOf<T>(children: ReactNode, type: string): ReactElement<T>[] {
    return Children.toArray(children).flatMap((child) => {
      if (!isValidElement(child)) return []
      if (child.type === type) return [child as ReactElement<T>]
      if (child.type === Fragment) {
        return nodesOf<T>((child.props as { children?: ReactNode }).children, type)
      }
      return []
    })
  }

  function hoverX(svg: Element | undefined): number | undefined {
    return nodesOf<{ stroke?: string; x1?: number }>(svg?.props.children, 'line')
      .find(({ props }) => props.stroke === '#818181')?.props.x1
  }

  function barOpacity(svg: Element | undefined, x: number): number | undefined {
    return nodesOf<{ x?: number; fillOpacity?: number }>(svg?.props.children, 'rect')
      .find(({ props }) => props.x === x)?.props.fillOpacity
  }

  it('shows a dash and announces no rate for a selected slot without input tokens', () => {
    const { view } = mount(null, '2026-11-19', true)
    const plot = plotOf(view)
    const tip = part(plot?.props.children, ({ props }) => props.className === 'ud-usage-chart-tip')
    const rate = part(tip?.props.children, ({ props }) =>
      props.className === 'ud-usage-chart-row ud-usage-chart-rate')
    expect(rate && textContent(rate)).toBe('缓存命中率—')
    const live = part(plot?.props.children, ({ props }) => props['aria-live'] === 'polite')
    expect(textContent(live)).toContain('缓存命中率 无')
    const primary = part(plot?.props.children, ({ props }) => props.className === 'ud-usage-chart-primary-svg')
    const mini = part(plot?.props.children, ({ props }) => props.className === 'ud-usage-chart-rate-svg')
    expect(hoverX(primary)).toBe(240)
    expect(hoverX(mini)).toBe(240)
  })

  it('syncs both plots and brightens the active bar for a populated slot', () => {
    const { view } = mount(null, '2026-11-20', true)
    const plot = plotOf(view)
    const tip = part(plot?.props.children, ({ props }) => props.className === 'ud-usage-chart-tip')
    const rate = part(tip?.props.children, ({ props }) =>
      props.className === 'ud-usage-chart-row ud-usage-chart-rate')
    expect(rate && textContent(rate)).toBe('缓存命中率25.0%')
    const live = part(plot?.props.children, ({ props }) => props['aria-live'] === 'polite')
    expect(textContent(live)).toContain('缓存命中率 25.0%')
    const primary = part(plot?.props.children, ({ props }) => props.className === 'ud-usage-chart-primary-svg')
    const mini = part(plot?.props.children, ({ props }) => props.className === 'ud-usage-chart-rate-svg')
    expect(hoverX(primary)).toBe(480)
    expect(hoverX(mini)).toBe(480)
    expect(barOpacity(mini, 468)).toBe(0.48)
    expect(barOpacity(mini, 0)).toBe(0.28)
  })

  it('selects the same period from pointer movement over the mini chart', () => {
    const { view, plane, style, setHover } = mount(null, null, false)
    const plot = plotOf(view) as ReactElement<{
      onPointerMove: (event: { pointerType: string; clientX: number; clientY: number; currentTarget: typeof plane }) => void
    }>
    plot.props.onPointerMove({ clientX: 250, clientY: 250, currentTarget: plane, pointerType: 'mouse' })
    expect(setHover).toHaveBeenCalledWith('2026-11-21')
    expect(style.transform).not.toBe('')
  })
})
