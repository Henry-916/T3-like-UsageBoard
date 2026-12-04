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

  it('builds the CNY axis from converted amounts, keeping tidy round ticks', () => {
    const query = { sinceDay: '2026-11-18', untilDay: '2026-11-20', timeZone: 'UTC' }
    const priced = { ...pricing, rates: new Map([['test', {
      standard: { input: 0, output: 0.5, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 },
      fast: null, ultrafast: null, tiers: [], multipliers: []
    }]]) }
    const buckets = aggregateUsage([
      record('2026-11-18T12:00:00Z', {
        reportedCostUsd: null, totals: { ...EMPTY_TOTALS, outputTokens: 10 }
      })
    ], query, priced, {})
    expect(buckets.reduce((sum, row) => sum + row.costUsd, 0)).toBe(5)
    const html = renderToStaticMarkup(createElement(UsageProviderChart, {
      buckets, query, metric: 'cost', costDisplay: { currency: 'CNY', usdToCny: 7.25 }
    }))
    const axis = html.match(/<div class="ud-usage-chart-y"[\s\S]*?<\/div>/)?.[0] ?? ''
    const labels = [...axis.matchAll(/>([^<]+)<\/span>/g)].map(([, tick]) => tick)
    // 5 USD becomes ¥36.25, so the scale steps by whole ¥10 rather than odd fractions.
    expect(labels).toEqual(['¥0', '¥10', '¥20', '¥30', '¥40'])
    expect(html).not.toContain('¥9.06')
    expect(html).not.toContain('¥14.50')
    // Token charts ignore the currency entirely.
    const tokens = renderToStaticMarkup(createElement(UsageProviderChart, {
      buckets, query, metric: 'tokens', costDisplay: { currency: 'CNY', usdToCny: 7.25 }
    }))
    expect(tokens).toContain('处理的 token')
    expect(tokens).not.toContain('¥')
  })

  it('keeps sub-yuan CNY peaks on whole-yuan ticks instead of fractions', () => {
    const query = { sinceDay: '2026-11-18', untilDay: '2026-11-20', timeZone: 'UTC' }
    const priced = { ...pricing, rates: new Map([['test', {
      standard: { input: 0, output: 0.05, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 },
      fast: null, ultrafast: null, tiers: [], multipliers: []
    }]]) }
    // 0.5 USD * 7.25 = ¥3.625, below the old ¥1 floor for a clean tick.
    const buckets = aggregateUsage([
      record('2026-11-18T12:00:00Z', {
        reportedCostUsd: null, totals: { ...EMPTY_TOTALS, outputTokens: 10 }
      })
    ], query, priced, {})
    const html = renderToStaticMarkup(createElement(UsageProviderChart, {
      buckets, query, metric: 'cost', costDisplay: { currency: 'CNY', usdToCny: 7.25 }
    }))
    const axis = html.match(/<div class="ud-usage-chart-y"[\s\S]*?<\/div>/)?.[0] ?? ''
    const labels = [...axis.matchAll(/>([^<]+)<\/span>/g)].map(([, tick]) => tick)
    expect(labels).toEqual(['¥0', '¥1', '¥2', '¥3', '¥4'])
    expect(html).not.toContain('¥0.73')
    expect(html).not.toContain('¥0.91')
  })
})

describe('usage chart cache hit rate area', () => {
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

  function plotSvg(html: string): string {
    return html.match(/<svg[\s\S]*?<\/svg>/)?.[0] ?? ''
  }

  function labels(html: string): string[] {
    const axis = html.match(/<div class="ud-usage-chart-y-right"[\s\S]*?<\/div>/)?.[0] ?? ''
    return [...axis.matchAll(/>(\d+%)<\/span>/g)].map(([, tick]) => tick)
  }

  function cachePaths(html: string, kind: 'area' | 'line'): string[] {
    const svg = plotSvg(html)
    return kind === 'area'
      ? [...svg.matchAll(/<path d="([^"]+)"[^>]*fill="url\(#[^")]*-cache-hit-rate\)"/g)].map(([, d]) => d)
      : [...svg.matchAll(/<path d="([^"]+)"[^>]*stroke="#4ea885"[^>]*stroke-opacity="0.68"/g)].map(([, d]) => d)
  }

  function rateStrokeTags(html: string): string[] {
    return [...plotSvg(html).matchAll(/<path\b[^>]*stroke="#4ea885"[^>]*>/g)].map(([tag]) => tag)
  }

  function ys(d: string): number[] {
    return [...d.matchAll(/,\s*(-?\d+(?:\.\d+)?)/g)].map(([, y]) => Number(y))
  }

  it('keeps the primary chart unchanged when the area is off', () => {
    const html = chartHtml('2026-11-18', '2026-11-22', filled, false)
    expect(html).toContain('class="ud-usage-chart"')
    expect(html).not.toContain('ud-usage-chart-dual')
    expect(html).not.toContain('ud-usage-chart-y-right')
    expect(html).not.toContain('#4ea885')
    expect(html).not.toContain('cache-hit-rate')
    expect(html).not.toContain('与缓存命中率')
  })

  it('renders the secondary axis in the same single plot', () => {
    const html = chartHtml('2026-11-18', '2026-11-22', filled)
    expect(html).toContain('ud-usage-chart-dual')
    expect(html).toContain('ud-usage-chart-y-right')
    expect(html).not.toContain('ud-usage-chart-rate-y')
    expect(html).not.toContain('ud-usage-chart-rate-svg')
    expect([...html.matchAll(/<svg\b/g)]).toHaveLength(1)
    expect(html).toContain('与缓存命中率"')
    expect(labels(html)).toEqual(['0%', '25%', '50%', '75%', '100%'])
  })

  it('draws two peaks divided by a null gap and eases into each run from baseline', () => {
    const html = chartHtml('2026-11-18', '2026-11-24', [
      rate('2026-11-18T12:00:00Z', 25, 75),
      rate('2026-11-19T12:00:00Z', 50, 50),
      rate('2026-11-22T12:00:00Z', 75, 25),
      rate('2026-11-23T12:00:00Z', 100, 0)
    ])
    const areas = cachePaths(html, 'area')
    const lines = cachePaths(html, 'line')
    expect(areas).toHaveLength(2)
    expect(lines).toHaveLength(2)
    expect(areas[0].startsWith('M0.00,197.50')).toBe(true)
    expect(areas[0].endsWith('L320.00,260 L0.00,260 Z')).toBe(true)
    expect(areas[1].startsWith('M480.00,260.00')).toBe(true)
    expect(areas[1].endsWith('L960.00,260 L480.00,260 Z')).toBe(true)
    expect(areas[0]).not.toContain('M480.00')
    expect(lines[0].startsWith('M0.00,197.50')).toBe(true)
    expect(lines[0].endsWith('320.00,260.00')).toBe(true)
    expect(lines[1].startsWith('M480.00,260.00')).toBe(true)
    const strokes = rateStrokeTags(html)
    expect(strokes).toHaveLength(2)
    strokes.forEach((tag) => {
      expect(tag).toContain('fill="none"')
      expect(tag).not.toContain('stroke-dasharray')
      expect(tag).toContain('stroke-opacity="0.68"')
      expect(tag).toContain('stroke-width="1.5"')
    })
  })

  it('stacks the rate fill and line below the primary series with the muted gradient', () => {
    const html = chartHtml('2026-11-18', '2026-11-22', filled)
    const area = html.indexOf('fill="url(#', html.indexOf('</defs>'))
    const line = html.indexOf('stroke="#4ea885"', area)
    const primaryArea = html.indexOf('fill="url(#', area + 1)
    const primaryLine = html.indexOf('stroke="#e4e4e7"', line)
    expect(html.indexOf('</defs>')).toBeLessThan(area)
    expect(area).toBeLessThan(line)
    expect(line).toBeLessThan(primaryArea)
    expect(primaryArea).toBeLessThan(primaryLine)
    expect(html).not.toContain('stroke="#818181"')
    const gradient = plotSvg(html).match(/<linearGradient id="[^"]*-cache-hit-rate"[\s\S]*?<\/linearGradient>/)?.[0] ?? ''
    expect(gradient).toContain('stop-color="#4ea885" stop-opacity="0.11"')
    expect(gradient).toContain('stop-color="#4ea885" stop-opacity="0.04"')
  })

  it('keeps a genuine 0% on the baseline and draws nothing for null gaps', () => {
    const zeroHtml = chartHtml('2026-11-18', '2026-11-20', [rate('2026-11-19T12:00:00Z', 0, 100)])
    const zeroAreas = cachePaths(zeroHtml, 'area')
    expect(zeroAreas).toHaveLength(1)
    expect(ys(zeroAreas[0]).every((y) => y === 260)).toBe(true)
    const zeroLines = cachePaths(zeroHtml, 'line')
    expect(zeroLines).toHaveLength(1)
    expect(ys(zeroLines[0]).every((y) => y === 260)).toBe(true)

    const emptyHtml = chartHtml('2026-11-18', '2026-11-20', [])
    expect(cachePaths(emptyHtml, 'area')).toEqual([])
    expect(cachePaths(emptyHtml, 'line')).toEqual([])
    expect(emptyHtml).not.toContain('cache-hit-rate')
    expect(labels(emptyHtml)).toEqual(['0%'])
  })

  it('draws a one-column reading as a short solid line', () => {
    const html = chartHtml('2026-11-20', '2026-11-20', [rate('2026-11-20T12:00:00Z', 100, 0)])
    expect(cachePaths(html, 'area')).toEqual([])
    expect(cachePaths(html, 'line')).toEqual([])
    const stub = html.match(/<line[^>]*stroke="#4ea885"[^>]*stroke-opacity="0.68"[^>]*>/)?.[0] ?? ''
    expect(stub).toContain('x1="474" x2="486" y1="10" y2="10"')
    expect(html).toContain('cache-hit-rate')
  })

  it('covers the full width for a 90-day window', () => {
    const start = Date.UTC(2026, 7, 1)
    const rows = Array.from({ length: 90 }, (_, index) =>
      rate(new Date(start + index * 86_400_000 + 12 * 3_600_000).toISOString(), 50, 50))
    const areas = cachePaths(chartHtml('2026-08-01', '2026-10-29', rows), 'area')
    expect(areas).toHaveLength(1)
    expect(areas[0].startsWith('M0.00,135.00')).toBe(true)
    expect(areas[0].endsWith('L960.00,260 L0.00,260 Z')).toBe(true)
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
    record('2026-11-18T12:00:00Z', { totals: { ...EMPTY_TOTALS, cachedInputTokens: 0, uncachedInputTokens: 100 } }),
    record('2026-11-19T12:00:00Z', { totals: { ...EMPTY_TOTALS, cachedInputTokens: 50, uncachedInputTokens: 50 } }),
    record('2026-11-20T12:00:00Z', {
      totals: { ...EMPTY_TOTALS, cachedInputTokens: 75, uncachedInputTokens: 200, cacheCreationTokens: 25 }
    })
  ], query, pricing, {})

  function mount(hover: string | null, keyboard: string | null, focused: boolean, rate = true) {
    const style = { transform: '' }
    const setHover = vi.fn()
    const plane = {
      clientWidth: 300, clientHeight: 216,
      getBoundingClientRect: () => ({ width: 300, height: 216, left: 0, top: 0 })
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
    const view = UsageProviderChart({ buckets, query, metric: 'tokens', showCacheHitRate: rate })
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
    return Children.toArray(children).filter((child): child is ReactElement<T> =>
      isValidElement<T>(child) && child.type === type)
  }

  function svgOf(plot: Element | undefined): Element | undefined {
    return Children.toArray(plot?.props.children).find((child): child is Element =>
      isValidElement<Element['props']>(child) && child.type === 'svg')
  }

  function hoverX(svg: Element | undefined): number | undefined {
    return nodesOf<{ stroke?: string; x1?: number }>(svg?.props.children, 'line')
      .find(({ props }) => props.stroke === '#818181')?.props.x1
  }

  function layerOrder(svg: Element | undefined): number[] {
    const children = Children.toArray(svg?.props.children)
    const index = (predicate: (element: ReactElement<Record<string, unknown>>) => boolean) =>
      children.findIndex((child) => isValidElement(child) && predicate(child as ReactElement<Record<string, unknown>>))
    return [
      index((element) => element.type === 'path' && String(element.props.fill).includes('-cache-hit-rate)')),
      index((element) => element.type === 'path' && element.props.stroke === '#4ea885'),
      index((element) => element.type === 'path' && String(element.props.fill).startsWith('url(') &&
        !String(element.props.fill).includes('-cache-hit-rate)')),
      index((element) => element.type === 'path' && element.props.fill === 'none' &&
        element.props.stroke !== '#4ea885'),
      index((element) => element.type === 'line' && element.props.stroke === '#818181')
    ]
  }

  it('skips the repeated total row in the tip and the live reading', () => {
    const { view } = mount(null, '2026-11-21', true)
    const plot = plotOf(view)
    const tip = part(plot?.props.children, ({ props }) => props.className === 'ud-usage-chart-tip')
    const rate = part(tip?.props.children, ({ props }) =>
      props.className === 'ud-usage-chart-row ud-usage-chart-rate')
    expect(rate && textContent(rate)).toBe('缓存命中率—')
    // The single-provider tip omits the duplicate total row entirely.
    const total = part(tip?.props.children, ({ props }) =>
      props.className === 'ud-usage-chart-row ud-usage-chart-total')
    expect(total).toBeUndefined()
    const live = part(plot?.props.children, ({ props }) => props['aria-live'] === 'polite')
    expect(textContent(live)).not.toContain('总计')
    expect(textContent(live)).toContain('缓存命中率 无')
    expect(hoverX(svgOf(plot))).toBe(720)

    const plain = mount(null, '2026-11-21', true, false)
    const plainPlot = plotOf(plain.view)
    const plainTip = part(plainPlot?.props.children, ({ props }) => props.className === 'ud-usage-chart-tip')
    expect(part(plainTip?.props.children, ({ props }) =>
      props.className === 'ud-usage-chart-row ud-usage-chart-total')).toBeDefined()
    const plainLive = part(plainPlot?.props.children, ({ props }) => props['aria-live'] === 'polite')
    expect(textContent(plainLive)).toContain('总计 0')
    expect(textContent(plainLive)).not.toContain('缓存命中率')
  })

  it('layers the rate curve under the primary series with the plain reading', () => {
    const { view } = mount(null, '2026-11-20', true)
    const plot = plotOf(view)
    const tip = part(plot?.props.children, ({ props }) => props.className === 'ud-usage-chart-tip')
    const rate = part(tip?.props.children, ({ props }) =>
      props.className === 'ud-usage-chart-row ud-usage-chart-rate')
    expect(rate && textContent(rate)).toBe('缓存命中率25.0%')
    const total = part(tip?.props.children, ({ props }) =>
      props.className === 'ud-usage-chart-row ud-usage-chart-total')
    expect(total).toBeUndefined()
    const live = part(plot?.props.children, ({ props }) => props['aria-live'] === 'polite')
    expect(textContent(live)).not.toContain('总计')
    expect(textContent(live)).toContain('缓存命中率 25.0%')
    const svg = svgOf(plot)
    expect(hoverX(svg)).toBe(480)
    const order = layerOrder(svg)
    order.forEach((position) => expect(position).toBeGreaterThan(-1))
    expect(order[0]).toBeLessThan(order[1])
    expect(order[1]).toBeLessThan(order[2])
    expect(order[2]).toBeLessThan(order[3])
    expect(order[3]).toBeLessThan(order[4])
  })

  it('selects the same period from pointer movement over the main chart', () => {
    const { view, plane, style, setHover } = mount(null, null, false)
    const plot = plotOf(view) as ReactElement<{
      onPointerMove: (event: { pointerType: string; clientX: number; clientY: number; currentTarget: typeof plane }) => void
    }>
    plot.props.onPointerMove({ clientX: 250, clientY: 180, currentTarget: plane, pointerType: 'mouse' })
    expect(setHover).toHaveBeenCalledWith('2026-11-21')
    expect(style.transform).not.toBe('')
  })
})
