import * as React from 'react'
import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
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

describe('usage chart cache hit rate overlay', () => {
  const query: UsageSummaryInput = { sinceDay: '2026-11-18', untilDay: '2026-11-22', timeZone: 'UTC' }
  const buckets = aggregateUsage([
    record('2026-11-20T12:00:00Z', {
      totals: { ...EMPTY_TOTALS, cachedInputTokens: 75, uncachedInputTokens: 200, cacheCreationTokens: 25 }
    })
  ], query, pricing, {})

  const rate = (timestamp: string, cached: number, uncached: number) => record(timestamp, {
    totals: { ...EMPTY_TOTALS, cachedInputTokens: cached, uncachedInputTokens: uncached }
  })

  function chartHtml(days: [number, number], records: UsageRecord[]): string {
    const range: UsageSummaryInput = {
      sinceDay: `2026-11-${String(days[0]).padStart(2, '0')}`,
      untilDay: `2026-11-${String(days[1]).padStart(2, '0')}`,
      timeZone: 'UTC'
    }
    const rows = aggregateUsage(records, range, pricing, {})
    return renderToStaticMarkup(createElement(UsageProviderChart, {
      buckets: rows, query: range, metric: 'tokens', showCacheHitRate: true
    }))
  }

  function paths(html: string): string[] {
    return [...html.matchAll(/<path d="([^"]+)"[^>]* stroke="#4ea885"[^>]*>/g)]
      .map(([path, d]) => {
        expect(path).toContain('fill="none"')
        expect(path).not.toContain('stroke-dasharray')
        return d
      })
  }

  function ys(d: string): number[] {
    return [...d.matchAll(/,\s*(-?\d+(?:\.\d+)?)/g)].map(([, y]) => Number(y))
  }

  function dots(html: string): { left: number; top: number }[] {
    return [...html.matchAll(/<span class="ud-usage-chart-rate-dot"[^>]*style="left:([\d.]+)%;top:([\d.]+)%"/g)]
      .map(([, left, top]) => ({ left: Number(left), top: Number(top) }))
  }

  it('keeps the primary chart unchanged when the overlay is off', () => {
    const html = renderToStaticMarkup(createElement(UsageProviderChart, {
      buckets, query, metric: 'tokens'
    }))
    expect(html).toContain('class="ud-usage-chart"')
    expect(html).not.toContain('ud-usage-chart-dual')
    expect(html).not.toContain('ud-usage-chart-y-right')
    expect(html).not.toContain('#4ea885')
    expect(html).not.toContain('与缓存命中率')
    expect(html).not.toContain('ud-usage-chart-rate-dot')
  })

  it('splits solid runs at empty periods without touching the 0% baseline', () => {
    const html = chartHtml([18, 24], [
      rate('2026-11-18T12:00:00Z', 25, 75),
      rate('2026-11-19T12:00:00Z', 50, 50),
      rate('2026-11-21T12:00:00Z', 75, 25),
      rate('2026-11-22T12:00:00Z', 100, 0)
    ])
    expect(html).toContain('ud-usage-chart-dual')
    expect(html).toContain('ud-usage-chart-y-right')
    for (const tick of ['0%', '25%', '50%', '75%', '100%']) expect(html).toContain(`>${tick}</span>`)
    expect(html).toContain('与缓存命中率"')
    const lines = paths(html)
    expect(lines).toHaveLength(2)
    const first = ys(lines[0])
    const second = ys(lines[1])
    // 25% → 197.5, 50% → 135; 75% → 72.5, 100% → 10.
    expect(Math.min(...first)).toBeCloseTo(135, 6)
    expect(Math.max(...first)).toBeCloseTo(197.5, 6)
    expect(Math.min(...second)).toBeCloseTo(10, 6)
    expect(Math.max(...second)).toBeCloseTo(72.5, 6)
    expect([...first, ...second]).not.toContain(260)
    expect(lines[0].startsWith('M0.00')).toBe(true)
    expect(lines[1].startsWith('M480.00')).toBe(true)
    expect(dots(html)).toEqual([])
  })

  it('places an isolated multi-column point exactly on the secondary axis', () => {
    const html = chartHtml([18, 22], [rate('2026-11-20T12:00:00Z', 25, 75)])
    expect(paths(html)).toEqual([])
    const found = dots(html)
    expect(found).toHaveLength(1)
    expect(found[0].left).toBeCloseTo(50, 10)
    expect(found[0].top).toBeCloseTo((260 - 0.25 * 250) / 260 * 100, 10)
  })

  it('draws a one-column singleton as a dot at its exact position', () => {
    const html = chartHtml([20, 20], [rate('2026-11-20T12:00:00Z', 100, 0)])
    expect(paths(html)).toEqual([])
    expect(html).not.toContain('stroke="#4ea885"')
    const found = dots(html)
    expect(found).toHaveLength(1)
    expect(found[0].left).toBeCloseTo(50, 10)
    expect(found[0].top).toBeCloseTo((260 - 250) / 260 * 100, 10)
  })

  it('renders a run plus an isolated dot when populated periods alternate', () => {
    const html = chartHtml([18, 22], [
      rate('2026-11-18T12:00:00Z', 25, 75),
      rate('2026-11-19T12:00:00Z', 50, 50),
      rate('2026-11-21T12:00:00Z', 75, 25)
    ])
    const lines = paths(html)
    expect(lines).toHaveLength(1)
    expect(Math.min(...ys(lines[0]))).toBeCloseTo(135, 6)
    expect(Math.max(...ys(lines[0]))).toBeCloseTo(197.5, 6)
    const found = dots(html)
    expect(found).toHaveLength(1)
    expect(found[0].left).toBeCloseTo(75, 10)
    expect(found[0].top).toBeCloseTo((260 - 0.75 * 250) / 260 * 100, 10)
  })

  it('treats a genuine 0% as a valid run and a valid dot', () => {
    const runHtml = chartHtml([18, 20], [
      rate('2026-11-18T12:00:00Z', 0, 100),
      rate('2026-11-19T12:00:00Z', 0, 100)
    ])
    const lines = paths(runHtml)
    expect(lines).toHaveLength(1)
    expect(ys(lines[0]).every((value) => Math.abs(value - 260) < 1e-9)).toBe(true)
    expect(dots(runHtml)).toEqual([])

    const dotHtml = chartHtml([18, 20], [rate('2026-11-19T12:00:00Z', 0, 100)])
    expect(paths(dotHtml)).toEqual([])
    const found = dots(dotHtml)
    expect(found).toHaveLength(1)
    expect(found[0].left).toBeCloseTo(50, 10)
    expect(found[0].top).toBeCloseTo(100, 10)
  })

  it('draws no curve and only the 0% tick when the window has no input', () => {
    const emptyQuery: UsageSummaryInput = { sinceDay: '2026-11-18', untilDay: '2026-11-18', timeZone: 'UTC' }
    const html = renderToStaticMarkup(createElement(UsageProviderChart, {
      buckets: [], query: emptyQuery, metric: 'tokens', showCacheHitRate: true
    }))
    expect(html).toContain('ud-usage-chart-y-right')
    expect(html.match(/>0%<\/span>/g)).toHaveLength(1)
    expect(html).not.toContain('stroke="#4ea885"')
    expect(dots(html)).toEqual([])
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
    record('2026-11-20T12:00:00Z', {
      totals: { ...EMPTY_TOTALS, cachedInputTokens: 75, uncachedInputTokens: 200, cacheCreationTokens: 25 }
    })
  ], query, pricing, {})

  function reading(period: string, focused: boolean) {
    const style = { transform: '' }
    const plane = {
      clientWidth: 300, clientHeight: 200,
      getBoundingClientRect: () => ({ width: 300, height: 200, left: 0, top: 0 })
    }
    vi.mocked(React.useState)
      .mockImplementationOnce(() => [null, vi.fn()])
      .mockImplementationOnce(() => [period, vi.fn()])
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
    return UsageProviderChart({ buckets, query, metric: 'tokens', showCacheHitRate: true })
  }

  type Element = ReactElement<{ className?: string; children?: ReactNode; 'aria-live'?: string }>

  function part(children: ReactNode, test: (element: Element) => boolean): Element | undefined {
    return Children.toArray(children).find((element): element is Element =>
      isValidElement<Element['props']>(element) && test(element as Element)
    )
  }

  it('reports a dash for a selected slot without input tokens', () => {
    const view = reading('2026-11-19', true)
    const plot = part(view.props.children, ({ props }) => props.className === 'ud-usage-chart-plot')
    const tip = part(plot?.props.children, ({ props }) => props.className === 'ud-usage-chart-tip')
    const rate = part(tip?.props.children, ({ props }) =>
      props.className === 'ud-usage-chart-row ud-usage-chart-rate')
    expect(rate && textContent(rate)).toBe('缓存命中率—')
  })

  it('announces the formatted rate in the tooltip and the live region', () => {
    const view = reading('2026-11-20', true)
    const plot = part(view.props.children, ({ props }) => props.className === 'ud-usage-chart-plot')
    const tip = part(plot?.props.children, ({ props }) => props.className === 'ud-usage-chart-tip')
    const rate = part(tip?.props.children, ({ props }) =>
      props.className === 'ud-usage-chart-row ud-usage-chart-rate')
    expect(rate && textContent(rate)).toBe('缓存命中率25.0%')
    const live = part(plot?.props.children, ({ props }) => props['aria-live'] === 'polite')
    expect(textContent(live)).toContain('缓存命中率 25.0%')
  })
})
