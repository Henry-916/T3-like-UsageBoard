import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { EMPTY_TOTALS, type PricePreset, type UsageBucket, type UsageSummary } from '../src/shared/types'
import { timeBreakdown, ModelBreakdownTable } from '../src/renderer/components/BreakdownTable'
import { applyPresetToRow, filterPricePresets, priceFields, type PriceRow } from '../src/renderer/components/PriceOverridesDialog'
import { Segmented, views } from '../src/renderer/components/TopBar'
import { UsageShareBar } from '../src/renderer/components/UsageShareBar'
import { TotalsStrip } from '../src/renderer/components/TotalsStrip'
import {
  cacheHitRate, formatCacheHitRate, makeUsageQuery, trendTitle, usageDayFormat, usageFigures, usageSegments, visibleUsageSummary
} from '../src/renderer/usagePresentation'

const bucket = (patch: Partial<UsageBucket> = {}): UsageBucket => ({
  day: '2026-11-24', provider: 'codex', model: 'gpt', costUsd: 0.6, cacheSavingsUsd: 0,
  costSource: 'modelPriced', totals: { ...EMPTY_TOTALS, uncachedInputTokens: 30 },
  unpricedRecords: 0, records: 1, sessions: 1,
  categoryCostUsd: { input: 0.1, cacheRead: 0.2, cacheWrite: 0.3, output: 0 },
  ...patch
})

describe('usage overview presentation', () => {
  it('filters both buckets and source-based distinct sessions, including all hidden', () => {
    const summary: UsageSummary = {
      readAt: '', timeZone: 'UTC', sinceDay: '2026-11-24', untilDay: '2026-11-24', scanDurationMs: 0,
      pricing: { status: 'fresh', source: 'test', fetchedAt: null, knownModels: 0 },
      buckets: [bucket(), bucket({ provider: 'opencode' }), bucket({ provider: 'claude' })],
      modelPrices: {},
      sources: [
        { provider: 'codex', status: 'ok', distinctSessions: 4, scannedFiles: 0, skippedFiles: 0 },
        { provider: 'opencode', status: 'partial', distinctSessions: 2, scannedFiles: 0, skippedFiles: 0 },
        { provider: 'claude', status: 'ok', distinctSessions: 1, scannedFiles: 0, skippedFiles: 0 },
        { provider: 'antigravity', status: 'ok', distinctSessions: 2, scannedFiles: 0, skippedFiles: 0 }
      ]
    }
    const visible = visibleUsageSummary(summary, new Set(['codex', 'opencode']))
    expect(visible.sessions).toBe(3)
    expect(visible.buckets.map(({ provider }) => provider)).toEqual(['claude'])
    expect(visible.sources.map(({ provider }) => provider)).toEqual(['claude', 'antigravity'])
    expect(visibleUsageSummary(summary, new Set(['codex', 'opencode', 'claude', 'antigravity'])))
      .toEqual({ buckets: [], sources: [], sessions: 0 })
  })

  it('shows cache writes with exactly four segments and no zero-value legend entries', () => {
    const segments = usageSegments(usageFigures([bucket()]), 'cost')
    expect(segments).toHaveLength(4)
    expect(segments.find(({ label }) => label === '缓存创建')?.value).toBe(0.3)
    expect(segments.some(({ label }) => label === '未拆分')).toBe(false)
    const html = renderToStaticMarkup(createElement(UsageShareBar, { label: '按类型统计的费用', segments, metric: 'cost' }))
    expect(html).toContain('US$0.30')
    expect(html).toContain('缓存创建')
    expect(html).not.toContain('输出')
    expect(html).not.toContain('未拆分')
    expect(html).not.toContain('data-pattern')
    expect(html).not.toContain('US$0.00')
  })

  it('keeps cost and token categories in cacheRead -> cacheWrite -> input -> output order', () => {
    const values = usageFigures([bucket({
      costUsd: 1,
      categoryCostUsd: { input: 0.1, cacheRead: 0.2, cacheWrite: 0.3, output: 0.15 },
      totals: { ...EMPTY_TOTALS, uncachedInputTokens: 30, cachedInputTokens: 20, cacheCreationTokens: 10, outputTokens: 40 }
    })])
    const cost = usageSegments(values, 'cost')
    const tokens = usageSegments(values, 'tokens')
    expect(cost.map(({ label, value }) => `${label}: ${value}`).join('\n')).toMatchInlineSnapshot(`
      "缓存读取: 0.2
      缓存创建: 0.3
      输入: 0.1
      输出: 0.15"
    `)
    expect(tokens.map(({ label, value }) => `${label}: ${value}`).join('\n')).toMatchInlineSnapshot(`
      "缓存读取: 20
      缓存创建: 10
      输入: 30
      输出: 40"
    `)
    expect(tokens.map(({ color }) => color)).toEqual(cost.map(({ color }) => color))
    expect(tokens.map(({ color }) => color)).toEqual([
      'color-mix(in srgb, var(--color-ink) 25%, var(--color-canvas))',
      'color-mix(in srgb, var(--color-ink) 45%, var(--color-canvas))',
      'color-mix(in srgb, var(--color-ink) 70%, var(--color-canvas))',
      '#f4f4f5'
    ])
    const costHtml = renderToStaticMarkup(createElement(UsageShareBar, { label: '按类型统计的费用', segments: cost, metric: 'cost' }))
    expect(costHtml).not.toMatch(/data-pattern|未拆分|hatch/)
    expect(costHtml).toContain('title="缓存读取 · US$0.20 · 26.7%"')
    const tokensHtml = renderToStaticMarkup(createElement(UsageShareBar, { label: '按类型统计的 token', segments: tokens, metric: 'tokens' }))
    expect(tokensHtml).not.toMatch(/data-pattern|未拆分|输入框/)
  })

  it('takes cache hit rate over every input token and dashes without input', () => {
    const totals = { ...EMPTY_TOTALS, cachedInputTokens: 30, uncachedInputTokens: 50, cacheCreationTokens: 20 }
    expect(cacheHitRate(totals)).toBeCloseTo(0.3)
    expect(formatCacheHitRate(totals)).toBe('30.0%')
    // Cache creation is real input spend, so it stays in the denominator.
    expect(cacheHitRate({ ...EMPTY_TOTALS, cachedInputTokens: 10, cacheCreationTokens: 10 })).toBe(0.5)
    expect(cacheHitRate({ ...EMPTY_TOTALS, uncachedInputTokens: 10 })).toBe(0)
    expect(formatCacheHitRate({ ...EMPTY_TOTALS, uncachedInputTokens: 10 })).toBe('0.0%')
    expect(cacheHitRate({ ...EMPTY_TOTALS, outputTokens: 10 })).toBeNull()
    expect(formatCacheHitRate(EMPTY_TOTALS)).toBe('—')
  })

  it('swaps the fifth total between cache savings and the cache hit rate', () => {
    const values = usageFigures([bucket({
      cacheSavingsUsd: 0.25,
      totals: { ...EMPTY_TOTALS, cachedInputTokens: 3, uncachedInputTokens: 9 }
    })])
    const cost = renderToStaticMarkup(createElement(TotalsStrip, { values, metric: 'cost' }))
    expect(cost).toContain('缓存节省')
    expect(cost).toContain('US$0.25')
    expect(cost).not.toContain('缓存命中率')
    const tokens = renderToStaticMarkup(createElement(TotalsStrip, { values, metric: 'tokens' }))
    expect(tokens).toContain('缓存命中率')
    expect(tokens).toContain('25.0%')
    expect(tokens).not.toContain('缓存节省')
    // The 5-column strip keeps its first four entries in order.
    expect(tokens.match(/<dt>/g)).toHaveLength(5)
    expect(Array.from(tokens.matchAll(/<dt>(.*?)<\/dt>/g), (match) => match[1]))
      .toEqual(['处理的 token', '缓存的输入', '未缓存的输入', '输出', '缓存命中率'])

    const empty = renderToStaticMarkup(createElement(TotalsStrip, {
      values: usageFigures([]), metric: 'tokens'
    }))
    expect(empty).toContain('缓存命中率')
    expect(empty).toContain('—')
  })

  it('orders the model table columns and values with 占比 before 费用', () => {
    const buckets = [
      bucket({ model: 'alpha', totals: { ...EMPTY_TOTALS, cachedInputTokens: 30, uncachedInputTokens: 70 } }),
      bucket({ model: 'beta', totals: { ...EMPTY_TOTALS, cachedInputTokens: 1, uncachedInputTokens: 1999 } }),
      bucket({ model: 'gamma', totals: { ...EMPTY_TOTALS, uncachedInputTokens: 40 } }),
      bucket({ model: 'delta', totals: { ...EMPTY_TOTALS, outputTokens: 50 } })
    ]
    const html = renderToStaticMarkup(createElement(ModelBreakdownTable, {
      buckets, values: usageFigures(buckets), metric: 'tokens', onModel: () => {}
    }))
    const labels = Array.from(html.matchAll(/<th scope="col"[^>]*>([\s\S]*?)<\/th>/g),
      (match) => match[1].replace(/<[^>]*>/g, ''))
    expect(labels).toEqual(['#序号', '模型', '占比', '费用', 'token', '缓存命中率'])
    const cells = (model: string) => {
      const row = html.match(new RegExp(`<tr class="model-row">(?:(?!</tr>).)*?${model}(?:(?!</tr>).)*?</tr>`))?.[0] ?? ''
      return Array.from(row.matchAll(/<td[^>]*>(.*?)<\/td>/g), (match) => match[1])
    }
    // 占比 now precedes 费用, then token, then the cache hit rate.
    expect(cells('alpha').slice(1)).toEqual(['4.6%', 'US$0.60', '100', '30.0%'])
    // A true 0% from real input stays a percentage; no input at all dashes out.
    expect(cells('gamma').at(-1)).toBe('0.0%')
    expect(cells('delta').at(-1)).toBe('—')
    expect(html).toContain('&lt;0.1%')

    const empty = renderToStaticMarkup(createElement(ModelBreakdownTable, {
      buckets: [], values: usageFigures([]), metric: 'cost', onModel: () => {}
    }))
    expect(empty).toContain('colSpan="6"')
  })

  it('highlights only the active sort column in the model table', () => {
    const buckets = [
      bucket({ model: 'alpha', costUsd: 0.5, totals: { ...EMPTY_TOTALS, cachedInputTokens: 30, uncachedInputTokens: 70 } }),
      bucket({
        model: 'unpriced', costUsd: 0, costSource: 'unpriced', unpricedRecords: 1, categoryCostUsd: undefined,
        totals: { ...EMPTY_TOTALS, outputTokens: 10 }
      })
    ]
    const values = usageFigures(buckets)
    const markup = (metric: 'cost' | 'tokens') => renderToStaticMarkup(createElement(ModelBreakdownTable, {
      buckets, values, metric, onModel: () => {}
    }))
    const highlighted = (html: string) =>
      Array.from(html.matchAll(/<td class="text-ink">(.*?)<\/td>/g), (match) => match[1])
    // Default cost sort: one lit priced cost cell; the unpriced row stays subtle.
    expect(highlighted(markup('cost'))).toEqual(['US$0.50'])
    // Default token sort: the token column lights up instead of the cost column.
    expect(highlighted(markup('tokens'))).toEqual(['100', '10'])
  })

  it('groups the newest hour first, combining the same slot across local midnight', () => {
    const hourStart = '2026-11-23T23:30:00.000Z'
    const next = '2026-11-24T00:30:00.000Z'
    const buckets = [
      bucket({ day: '2026-11-23', hourStart }),
      bucket({ hourStart, provider: 'claude' }),
      bucket({ hourStart: next })
    ]
    const hours = timeBreakdown(buckets, true)
    expect(hours.map(({ period, values }) => [period, values.tokens])).toEqual([[next, 30], [hourStart, 60]])
    expect([...hours[1].byProvider.keys()]).toEqual(['codex', 'claude'])
    expect(timeBreakdown(buckets, false).map(({ period, values }) => [period, values.tokens]))
      .toEqual([['2026-11-24', 60], ['2026-11-23', 30]])
    expect(usageDayFormat.format(new Date('2026-11-24'))).toBe('11月24日')
    expect(trendTitle({ timeZone: 'UTC', sinceDay: '2026-11-24', untilDay: '2026-11-24', resolution: 'hour' }, 'tokens'))
      .toBe('每小时处理的 token')
  })

  it('uses 账号 (A) for the accounts/limits view tab', () => {
    const html = renderToStaticMarkup(createElement(Segmented, {
      label: '用量视图', value: 'limits', options: views, onChange: () => {}
    }))
    expect(html).toContain('title="账号 (A)"')
    expect(html).toContain('>账号<')
    expect(html).not.toContain('限制 (L)')
  })

  it('uses 缓存读取 / 缓存创建 headers and applies presets without overwriting model IDs', () => {
    expect(priceFields.map(([, label]) => label)).toEqual(['输入', '输出', '缓存读取', '缓存创建'])
    const presets: PricePreset[] = [
      {
        id: 'models.dev:openai/gpt-5', modelId: 'openai/gpt-5', label: 'GPT-5',
        providerLabel: 'OpenAI', source: 'models.dev',
        inputCostPerMillionTokens: 1.25, outputCostPerMillionTokens: 10, cacheReadCostPerMillionTokens: 0.125
      },
      {
        id: 'models.dev:anthropic/claude-opus-4-6', modelId: 'anthropic/claude-opus-4-6', label: 'Claude Opus 4.6',
        providerLabel: 'Anthropic', source: 'models.dev',
        inputCostPerMillionTokens: 5, outputCostPerMillionTokens: 25,
        cacheReadCostPerMillionTokens: 0.5, cacheWriteCostPerMillionTokens: 6.25
      }
    ]
    expect(filterPricePresets(presets, 'cpa/claude-opus-4-6').map(p => p.modelId)).toEqual([
      'anthropic/claude-opus-4-6'
    ])
    expect(filterPricePresets(presets, 'anthropic opus').map(p => p.modelId)).toEqual(['anthropic/claude-opus-4-6'])

    const existingRow: PriceRow = { id: 0, model: 'cpa/claude-opus-4-6', rates: {} }
    expect(applyPresetToRow(existingRow, presets[1])).toEqual({
      id: 0,
      model: 'cpa/claude-opus-4-6',
      rates: {
        inputCostPerMillionTokens: '5',
        outputCostPerMillionTokens: '25',
        cacheReadCostPerMillionTokens: '0.5',
        cacheWriteCostPerMillionTokens: '6.25'
      }
    })

    const blankNewRow: PriceRow = { id: 1, model: '', rates: {}, isNew: true }
    expect(applyPresetToRow(blankNewRow, presets[0])).toEqual({
      id: 1,
      model: '',
      isNew: true,
      rates: {
        inputCostPerMillionTokens: '1.25',
        outputCostPerMillionTokens: '10',
        cacheReadCostPerMillionTokens: '0.125',
        cacheWriteCostPerMillionTokens: ''
      }
    })
  })

  it('aligns 24h queries to 24 local clock hours ending at the next top of the hour', () => {
    const mid = new Date(2026, 11, 14, 10, 21, 35, 500)
    const midQuery = makeUsageQuery('24h', mid)
    const midEnd = new Date(2026, 11, 14, 11, 0, 0, 0)
    const midStart = new Date(midEnd.getTime() - 86_400_000)
    expect(midQuery).toMatchObject({
      resolution: 'hour',
      sinceDay: '2026-12-13',
      untilDay: '2026-12-14',
      sinceTime: midStart.toISOString(),
      untilTime: midEnd.toISOString()
    })

    const late = new Date(2026, 11, 14, 23, 45, 0, 0)
    const lateQuery = makeUsageQuery('24h', late)
    const lateEnd = new Date(2026, 11, 15, 0, 0, 0, 0)
    const lateStart = new Date(lateEnd.getTime() - 86_400_000)
    expect(lateQuery).toMatchObject({
      resolution: 'hour',
      sinceDay: '2026-12-14',
      untilDay: '2026-12-14',
      sinceTime: lateStart.toISOString(),
      untilTime: lateEnd.toISOString()
    })
  })

  it('keeps the 24h window exactly 24 hours long and always containing now', () => {
    const samples = [
      new Date(2026, 11, 14, 10, 21, 35, 500),
      // Spring-forward night and the repeated hour of a fall-back night: wall-clock
      // fields alone would rebuild the wrong hour there.
      new Date(2026, 2, 29, 3, 0, 0, 0),
      new Date(2026, 9, 25, 1, 30, 0, 0),
      new Date(2026, 11, 31, 23, 59, 59, 999)
    ]
    for (const now of samples) {
      const query = makeUsageQuery('24h', now)
      const since = Date.parse(query.sinceTime!)
      const until = Date.parse(query.untilTime!)
      expect(query.resolution).toBe('hour')
      // Exactly 24 clock hours, never 23 or 25 around a DST change.
      expect(until - since).toBe(86_400_000)
      expect(since).toBeLessThanOrEqual(now.getTime())
      expect(now.getTime()).toBeLessThan(until)
      // The window ends at the next top of the hour from `now`.
      expect(until - now.getTime()).toBe(
        3_600_000 - (now.getMinutes() * 60_000 + now.getSeconds() * 1000 + now.getMilliseconds())
      )
    }
  })
})
