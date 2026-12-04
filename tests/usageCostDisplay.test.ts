import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { CostTokenView } from '../src/renderer/components/CostTokenView'
import { EMPTY_TOTALS, type UsageBucket, type UsageProviderKind, type UsageSummary, type UsageSummaryInput } from '../src/shared/types'
import type { CostDisplay } from '../src/shared/usageFormat'

const bucket = (patch: Partial<UsageBucket> = {}): UsageBucket => ({
  day: '2026-11-28', provider: 'codex', model: 'gpt', costUsd: 10, cacheSavingsUsd: 0.25,
  costSource: 'modelPriced', totals: { ...EMPTY_TOTALS, uncachedInputTokens: 1000 },
  unpricedRecords: 0, records: 1, sessions: 1,
  categoryCostUsd: { input: 0.1, cacheRead: 0.2, cacheWrite: 0.3, output: 0.4 },
  ...patch
})

const summary = (buckets: UsageBucket[]): UsageSummary => ({
  readAt: '', timeZone: 'UTC', sinceDay: '2026-11-28', untilDay: '2026-11-28', scanDurationMs: 0,
  pricing: { status: 'fresh', source: 'test', fetchedAt: null, knownModels: 1 },
  buckets, modelPrices: {},
  sources: [{ provider: 'codex', status: 'ok', distinctSessions: 1, scannedFiles: 0, skippedFiles: 0 }]
})

const query: UsageSummaryInput = { sinceDay: '2026-11-28', untilDay: '2026-11-28', timeZone: 'UTC' }
const cny: CostDisplay = { currency: 'CNY', usdToCny: 7.25 }

function overview(display?: CostDisplay) {
  const buckets = [bucket()]
  return renderToStaticMarkup(createElement(CostTokenView, {
    summary: summary(buckets), query, hiddenProviders: new Set<UsageProviderKind>(), metric: 'cost',
    costDisplay: display, pending: false, onModel: vi.fn(), onPeriod: vi.fn()
  }))
}

describe('cost display currency', () => {
  it('keeps every overview cost in USD by default', () => {
    const html = overview()
    expect(html).toContain('US$10.00')
    expect(html).toContain('US$0.20')
    expect(html).toContain('US$0.25')
    expect(html).not.toContain('¥')
  })

  it('renders the total, providers, savings, segments and table in estimated CNY', () => {
    const html = overview(cny)
    // 10 USD total and the single provider both convert at 7.25.
    expect(html).toContain('¥72.50')
    // Segment legend: 0.2 USD * 7.25, and cache savings 0.25 USD * 7.25.
    expect(html).toContain('¥1.45')
    expect(html).toContain('¥1.81')
    expect(html).not.toContain('US$10.00')
    // The trend axis is built from converted values, not USD-then-converted ticks.
    expect(html).toContain('¥20')
    expect(html).not.toContain('¥20.00')
    expect(html).not.toContain('¥14.50')
    expect(html).not.toContain('¥9.06')
  })
})
