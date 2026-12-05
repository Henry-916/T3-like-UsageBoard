import { readFileSync } from 'node:fs'
import * as React from 'react'
import { createElement, type ReactElement, type ReactPortal } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { ModelSwitcher, modelSwitcherItems } from '../src/renderer/components/ModelSwitcher'
import { UsageModelDialog } from '../src/renderer/components/UsageModelDialog'
import { EMPTY_TOTALS, type UsageBucket, type UsageProviderKind } from '../src/shared/types'

vi.mock('react', { spy: true })

vi.mock('../src/renderer/components/UsageDialog', () => ({
  UsageDialog: ({ title, subtitle, children, headerActions }: any) =>
    createElement('section', null, title, subtitle, headerActions, children)
}))

afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

it('renders a 3-column peak/off-peak table for off-peak discount models and refresh action', () => {
  const html = renderToStaticMarkup(createElement(UsageModelDialog, {
    model: { provider: 'opencode', model: 'alibaba-cn/deepseek-v4.1-flash-1017' },
    buckets: [{
      day: '2026-11-24', provider: 'opencode', model: 'alibaba-cn/deepseek-v4.1-flash-1017',
      costUsd: 1, cacheSavingsUsd: 0, costSource: 'modelPriced',
      totals: { ...EMPTY_TOTALS, uncachedInputTokens: 1000, outputTokens: 100 },
      unpricedRecords: 0, records: 1, sessions: 1,
      categoryCostUsd: { input: 0.5, cacheRead: 0, cacheWrite: 0, output: 0.5 }
    }],
    query: { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'Asia/Shanghai' },
    metric: 'cost',
    hiddenProviders: new Set<UsageProviderKind>(),
    price: {
      inputCostPerMillionTokens: 0.283, outputCostPerMillionTokens: 1.131,
      cacheReadCostPerMillionTokens: 0.0283, cacheWriteCostPerMillionTokens: 0.283,
      multipliers: [{ when: { utc_hours: { gte: '14:00' } }, factor: 0.5 }]
    },
    onRefresh: async () => undefined,
    onPrice: () => undefined, onClose: () => undefined
  }))
  expect(html).toContain('每百万 token')
  expect(html).toContain('查看生效单价')
  expect(html).toContain('类型')
  expect(html).toContain('峰期（US$/M）')
  expect(html).toContain('谷期（US$/M）')
  expect(html).not.toContain('价格（US$/M）')
  expect(html.indexOf('0.283')).toBeLessThan(html.indexOf('0.1415'))
  expect(html.indexOf('1.131')).toBeLessThan(html.indexOf('0.5655'))
  expect(html).toContain('谷期：22:00–8:00')
  expect(html).not.toContain('低谷期')
  expect(html).not.toContain('0.5x')
  expect(html).not.toContain('×0.5')
  expect(html).not.toContain('峰谷单价')
  expect(html).toContain('刷新用量 (R)')
  // The help button now sits in the title, before the stat grid.
  expect(html.indexOf('查看生效单价')).toBeLessThan(html.indexOf('每百万 token'))
})

it('places peak rate in the peak column even when base rate is off-peak (factor > 1)', () => {
  const html = renderToStaticMarkup(createElement(UsageModelDialog, {
    model: { provider: 'opencode', model: 'deepseek/deepseek-v4.1-flash-1017' },
    buckets: [{
      day: '2026-11-24', provider: 'opencode', model: 'deepseek/deepseek-v4.1-flash-1017',
      costUsd: 1, cacheSavingsUsd: 0, costSource: 'modelPriced',
      totals: { ...EMPTY_TOTALS, uncachedInputTokens: 1000, outputTokens: 100 },
      unpricedRecords: 0, records: 1, sessions: 1,
      categoryCostUsd: { input: 0.5, cacheRead: 0, cacheWrite: 0, output: 0.5 }
    }],
    query: { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'Asia/Shanghai' },
    metric: 'cost',
    hiddenProviders: new Set<UsageProviderKind>(),
    price: {
      inputCostPerMillionTokens: 0.15, outputCostPerMillionTokens: 0.6,
      multipliers: [{
        when: {
          utc_days: { in: ['mon', 'tue', 'wed', 'thu', 'fri'] },
          any: [
            { all: [{ utc_hours: { gte: '01:00' } }, { utc_hours: { lt: '04:00' } }] },
            { all: [{ utc_hours: { gte: '06:00' } }, { utc_hours: { lt: '10:00' } }] }
          ]
        },
        factor: 2
      }]
    },
    onRefresh: async () => undefined,
    onPrice: () => undefined, onClose: () => undefined
  }))
  expect(html).toContain('峰期（US$/M）')
  expect(html).toContain('谷期（US$/M）')
  expect(html.indexOf('>0.3<')).toBeLessThan(html.indexOf('>0.15<'))
  expect(html.indexOf('>1.2<')).toBeLessThan(html.indexOf('>0.6<'))
  expect(html).toContain('峰期：工作日 9:00–12:00、14:00–18:00')
  expect(html).not.toContain('高峰期')
  expect(html).not.toContain('2x')
})

it('keeps the 2-column table and omits peak rows for service-tier or date multipliers', () => {
  const html = renderToStaticMarkup(createElement(UsageModelDialog, {
    model: { provider: 'opencode', model: 'openai/gpt-6.2-sol' },
    buckets: [{
      day: '2026-11-24', provider: 'opencode', model: 'openai/gpt-6.2-sol',
      costUsd: 1, cacheSavingsUsd: 0, costSource: 'modelPriced',
      totals: { ...EMPTY_TOTALS, uncachedInputTokens: 1000, outputTokens: 100 },
      unpricedRecords: 0, records: 1, sessions: 1,
      categoryCostUsd: { input: 0.5, cacheRead: 0, cacheWrite: 0, output: 0.5 }
    }],
    query: { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'Asia/Shanghai' },
    metric: 'cost',
    hiddenProviders: new Set<UsageProviderKind>(),
    price: {
      inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2,
      multipliers: [
        { when: { service_tier: { equals: 'priority' } }, factor: 2 },
        { when: { date: { gte: '2026-01-01' } }, factor: 1.1 }
      ]
    },
    onRefresh: async () => undefined,
    onPrice: () => undefined, onClose: () => undefined
  }))
  expect(html).toContain('查看生效单价')
  expect(html).toContain('价格（US$/M）')
  expect(html).not.toContain('峰期（US$/M）')
  expect(html).not.toContain('峰期：')
  expect(html).not.toContain('谷期：')
})

it('shows a dash for cache rates a price does not declare', () => {
  const html = renderToStaticMarkup(createElement(UsageModelDialog, {
    model: { provider: 'opencode', model: 'deepseek/deepseek-v4.1-flash-1017' },
    buckets: [{
      day: '2026-11-24', provider: 'opencode', model: 'deepseek/deepseek-v4.1-flash-1017',
      costUsd: 1, cacheSavingsUsd: 0, costSource: 'modelPriced',
      totals: { ...EMPTY_TOTALS, uncachedInputTokens: 1000, outputTokens: 100 },
      unpricedRecords: 0, records: 1, sessions: 1,
      categoryCostUsd: { input: 0.5, cacheRead: 0, cacheWrite: 0, output: 0.5 }
    }],
    query: { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'Asia/Shanghai' },
    metric: 'cost',
    hiddenProviders: new Set<UsageProviderKind>(),
    price: { inputCostPerMillionTokens: 0.1, outputCostPerMillionTokens: 0.2 },
    onRefresh: async () => undefined,
    onPrice: () => undefined, onClose: () => undefined
  }))
  expect(html).toContain('价格（US$/M）')
  expect(html).toContain('缓存读取')
  expect(html).toContain('缓存创建')
  expect(html.match(/>—</g)).toHaveLength(2)
})

it('converts the effective price note to CNY when the display currency is CNY', () => {
  const html = renderToStaticMarkup(createElement(UsageModelDialog, {
    model: { provider: 'opencode', model: 'alibaba-cn/deepseek-v4.1-flash-1017' },
    buckets: [fill('alibaba-cn/deepseek-v4.1-flash-1017', 1, 1000)],
    query: { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'Asia/Shanghai' },
    metric: 'cost',
    hiddenProviders: new Set<UsageProviderKind>(),
    costDisplay: { currency: 'CNY', usdToCny: 6.67 },
    price: {
      inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2,
      cacheReadCostPerMillionTokens: 0.5, cacheWriteCostPerMillionTokens: 3,
      multipliers: [{ when: { utc_hours: { gte: '14:00' } }, factor: 0.5 }]
    },
    onRefresh: async () => undefined,
    onPrice: () => undefined, onClose: () => undefined
  }))
  expect(html).toContain('峰期（¥/M）')
  expect(html).toContain('谷期（¥/M）')
  expect(html).not.toContain('US$/M')
  // Peak keeps the base rate, off-peak halves it; both are converted at 6.67
  // and rounded to the automatic rate's two decimals.
  expect(html).toContain('>6.67<')
  expect(html).toContain('>3.34<')
  expect(html).toContain('>13.34<')
  expect(html).toContain('>1.67<')
  expect(html).toContain('>20.01<')
  expect(html).toContain('>10.01<')
  expect(html).not.toContain('3.335')
  expect(html).not.toContain('1.6675')
  expect(html).not.toContain('10.005')
})

it('converts the regular and tier prices in the CNY price note', () => {
  const html = renderToStaticMarkup(createElement(UsageModelDialog, {
    model: { provider: 'opencode', model: 'alpha' },
    buckets: [fill('alpha', 1, 1000)],
    query: { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'Asia/Shanghai' },
    metric: 'cost',
    hiddenProviders: new Set<UsageProviderKind>(),
    costDisplay: { currency: 'CNY', usdToCny: 10 },
    price: {
      inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2,
      tiers: [{
        threshold: 1_000_000, inputCostPerMillionTokens: 1.5, outputCostPerMillionTokens: 3,
        cacheReadCostPerMillionTokens: 0.75, cacheWriteCostPerMillionTokens: 2
      }]
    },
    onRefresh: async () => undefined,
    onPrice: () => undefined, onClose: () => undefined
  }))
  expect(html).toContain('价格（¥/M）')
  expect(html).not.toContain('US$/M')
  expect(html).toContain('超过 1M：输入 15.00')
  expect(html).toContain('输出 30.00')
  expect(html).toContain('缓存读取 7.50')
  expect(html).toContain('缓存创建 20.00')
})

it('converts each multi-schedule price in the CNY price note', () => {
  const html = renderToStaticMarkup(createElement(UsageModelDialog, {
    model: { provider: 'opencode', model: 'alpha' },
    buckets: [fill('alpha', 1, 1000)],
    query: { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'Asia/Shanghai' },
    metric: 'cost',
    hiddenProviders: new Set<UsageProviderKind>(),
    costDisplay: { currency: 'CNY', usdToCny: 10 },
    price: {
      inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2,
      multipliers: [
        {
          when: {
            utc_days: { in: ['mon', 'tue', 'wed', 'thu', 'fri'] },
            utc_hours: { gte: '01:00', lt: '04:00' }
          },
          factor: 2
        },
        { when: { utc_hours: { gte: '14:00' } }, factor: 0.5 }
      ]
    },
    onRefresh: async () => undefined,
    onPrice: () => undefined, onClose: () => undefined
  }))
  expect(html).toContain('价格（¥/M）')
  expect(html).not.toContain('US$/M')
  expect(html).toContain('（入 20.00 · 出 40.00）')
  expect(html).toContain('（入 5.00 · 出 10.00）')
})

it('follows a manual rate precision and keeps tiny CNY unit prices visible', () => {
  const html = renderToStaticMarkup(createElement(UsageModelDialog, {
    model: { provider: 'opencode', model: 'alpha' },
    buckets: [fill('alpha', 1, 1000)],
    query: { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'Asia/Shanghai' },
    metric: 'cost',
    hiddenProviders: new Set<UsageProviderKind>(),
    costDisplay: { currency: 'CNY', usdToCny: 6.685, usdToCnyFractionDigits: 3 },
    price: { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 0.00001 },
    onRefresh: async () => undefined,
    onPrice: () => undefined, onClose: () => undefined
  }))
  expect(html).toContain('价格（¥/M）')
  // 1 USD * 6.685 keeps all three manual decimals.
  expect(html).toContain('>6.685<')
  // 0.00001 USD * 6.685 would round to 0.000 at three decimals, so it keeps
  // the first significant digit instead of showing a misleading zero.
  expect(html).toContain('>0.00007<')
  expect(html).not.toContain('>0.000<')
})

it('keeps raw US$ prices when the display currency is USD', () => {
  const html = renderToStaticMarkup(createElement(UsageModelDialog, {
    model: { provider: 'opencode', model: 'alpha' },
    buckets: [fill('alpha', 1, 1000)],
    query: { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'Asia/Shanghai' },
    metric: 'cost',
    hiddenProviders: new Set<UsageProviderKind>(),
    costDisplay: { currency: 'USD', usdToCny: 6.67 },
    price: {
      inputCostPerMillionTokens: 0.283, outputCostPerMillionTokens: 1.131,
      multipliers: [{ when: { utc_hours: { gte: '14:00' } }, factor: 0.5 }]
    },
    onRefresh: async () => undefined,
    onPrice: () => undefined, onClose: () => undefined
  }))
  expect(html).toContain('峰期（US$/M）')
  expect(html).toContain('谷期（US$/M）')
  expect(html).not.toContain('¥/M')
  expect(html).toContain('>0.283<')
  expect(html).toContain('>0.1415<')
  expect(html).toContain('>1.131<')
  expect(html).toContain('>0.5655<')
})

function fill(model: string, costUsd: number, tokens: number, patch: Partial<UsageBucket> = {}): UsageBucket {
  return {
    day: '2026-11-24', provider: 'opencode', model, costUsd, cacheSavingsUsd: 0, costSource: 'modelPriced',
    totals: { ...EMPTY_TOTALS, uncachedInputTokens: tokens }, unpricedRecords: 0, records: 1, sessions: 1,
    categoryCostUsd: { input: costUsd, cacheRead: 0, cacheWrite: 0, output: 0 },
    ...patch
  }
}

const unpriced: Partial<UsageBucket> = {
  costUsd: 0, costSource: 'unpriced', unpricedRecords: 1, categoryCostUsd: undefined
}

it('charts the cache hit rate under the plain trend title in both views', () => {
  for (const metric of ['cost', 'tokens'] as const) {
    const html = renderToStaticMarkup(createElement(UsageModelDialog, {
      model: { provider: 'codex', model: 'gpt' },
      buckets: [fill('gpt', 3, 300, {
        provider: 'codex',
        totals: { ...EMPTY_TOTALS, cachedInputTokens: 100, uncachedInputTokens: 300 }
      })],
      query: { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'Asia/Shanghai' },
      metric,
      hiddenProviders: new Set<UsageProviderKind>(),
      onRefresh: async () => undefined,
      onPrice: () => undefined, onClose: () => undefined
    }))
    // The title row stays the plain section heading: no header wrapper, no legend.
    const title = metric === 'cost' ? '每天费用' : '每天处理的 token'
    expect(html).toContain(`<h3 class="section-title">${title}</h3>`)
    expect(html).not.toContain('model-chart-header')
    expect(html).not.toContain('model-chart-legend')
    // The cache hit rate curve shares the main plot with a secondary axis on the right.
    expect(html).toContain('ud-usage-chart-dual')
    expect(html).toContain('ud-usage-chart-y-right')
    for (const tick of ['0%', '25%', '50%', '75%', '100%']) expect(html).toContain(`>${tick}<`)
    // The separate mini-bar block from the previous revision is gone.
    expect(html).not.toContain('ud-usage-chart-with-rate')
    expect(html).not.toContain('ud-usage-chart-rate-y')
    expect(html).not.toContain('ud-usage-chart-rate-svg')
    // The 4-grid keeps the shared cache hit rate helper (100 / 400).
    expect(html).toContain('25.0%')
  }
})

it('falls back to the token chart with the cache hit rate axis for unpriced models', () => {
  const html = renderToStaticMarkup(createElement(UsageModelDialog, {
    model: { provider: 'codex', model: 'gpt' },
    buckets: [fill('gpt', 0, 300, {
      provider: 'codex', costSource: 'unpriced', unpricedRecords: 1, categoryCostUsd: undefined,
      totals: { ...EMPTY_TOTALS, cachedInputTokens: 150, uncachedInputTokens: 450 }
    })],
    query: { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'Asia/Shanghai' },
    // The cost view still charts tokens for an unpriced model.
    metric: 'cost',
    hiddenProviders: new Set<UsageProviderKind>(),
    onRefresh: async () => undefined,
    onPrice: () => undefined, onClose: () => undefined
  }))
  expect(html).toContain('每天处理的 token')
  expect(html).not.toContain('每天费用')
  expect(html).toContain('ud-usage-chart-dual')
  expect(html).toContain('ud-usage-chart-y-right')
  for (const tick of ['0%', '25%', '50%', '75%', '100%']) expect(html).toContain(`>${tick}<`)
  expect(html).not.toContain('model-chart-header')
  expect(html).not.toContain('model-chart-legend')
  expect(html).not.toContain('ud-usage-chart-rate-svg')
  expect(html).toContain('缓存命中率')
  // 150 / (150 + 450) input tokens.
  expect(html).toContain('25.0%')
})

it('orders title switcher candidates exactly like the model table and keeps their figures', () => {
  const buckets = [
    fill('alpha', 2, 1000),
    fill('bravo', 5, 100),
    fill('charlie', 0, 800, unpriced),
    fill('delta', 5, 900)
  ]
  const byCost = modelSwitcherItems(buckets, 'cost')
  expect(byCost.map(({ model }) => model)).toEqual(['delta', 'bravo', 'alpha', 'charlie'])
  expect(byCost[0]!.values.costUsd).toBe(5)
  expect(byCost.at(-1)!.values.costUnknown).toBe(true)
  // Two unpriced models both read US$0, so token volume decides their order.
  const withEcho = modelSwitcherItems([...buckets, fill('echo', 0, 2000, unpriced)], 'cost')
  expect(withEcho.slice(-2).map(({ model }) => model)).toEqual(['echo', 'charlie'])
  expect(modelSwitcherItems(buckets, 'tokens').map(({ model }) => model))
    .toEqual(['alpha', 'delta', 'charlie', 'bravo'])
})

it('renders an arrowless model title trigger with the price note outside it', () => {
  const html = renderToStaticMarkup(createElement(UsageModelDialog, {
    model: { provider: 'opencode', model: 'alpha' },
    buckets: [fill('alpha', 3, 300), fill('bravo', 1, 100)],
    query: { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'Asia/Shanghai' },
    metric: 'cost',
    hiddenProviders: new Set<UsageProviderKind>(),
    price: { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2 },
    onRefresh: async () => undefined,
    onPrice: () => undefined, onSelectModel: () => undefined, onClose: () => undefined
  }))
  const trigger = html.match(/<button\b[^>]*class="model-switcher-trigger"[^>]*>.*?<\/button>/)?.[0]
  expect(trigger).toBeDefined()
  expect(trigger).toContain('aria-haspopup="listbox"')
  expect(trigger).toContain('aria-expanded="false"')
  expect(trigger).toContain('alpha')
  expect(trigger).not.toContain('lucide-chevron-down')
  // The `?` price note stays outside the trigger so it never opens the menu.
  expect(trigger).not.toContain('查看生效单价')
  expect(html.indexOf('查看生效单价')).toBeGreaterThan(html.indexOf(trigger!) + trigger!.length)
})

it('keeps the static title with a single candidate or without a switch handler', () => {
  const base = {
    query: { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'Asia/Shanghai' },
    metric: 'cost' as const,
    hiddenProviders: new Set<UsageProviderKind>(),
    onRefresh: async () => undefined,
    onPrice: () => undefined, onClose: () => undefined
  }
  const single = renderToStaticMarkup(createElement(UsageModelDialog, {
    ...base, model: { provider: 'opencode', model: 'alpha' },
    buckets: [fill('alpha', 3, 300)], onSelectModel: () => undefined
  }))
  expect(single).not.toContain('model-switcher-trigger')
  expect(single).toContain('alpha')

  const noHandler = renderToStaticMarkup(createElement(UsageModelDialog, {
    ...base, model: { provider: 'opencode', model: 'alpha' },
    buckets: [fill('alpha', 3, 300), fill('bravo', 1, 100)]
  }))
  expect(noHandler).not.toContain('model-switcher-trigger')
})

function mountSwitcher() {
  const model = { provider: 'opencode' as const, model: 'alpha' }
  const items = modelSwitcherItems([fill('alpha', 3, 300), fill('bravo', 1, 100)], 'cost')
  const onSelect = vi.fn()
  const triggerFocus = vi.fn()
  const optionFocus = vi.fn()
  const rect = { width: 300, height: 80, top: 100, bottom: 180, left: 100 }
  const host = { nodeType: 1 }
  const trigger = { focus: triggerFocus, getBoundingClientRect: () => rect }
  const option = { focus: optionFocus, scrollIntoView: vi.fn() }
  let popoverOpen = false
  const panel = {
    style: {}, scrollHeight: 80, querySelector: () => null,
    getBoundingClientRect: () => rect,
    querySelectorAll: () => [option, option],
    matches: () => popoverOpen,
    showPopover: () => { popoverOpen = true },
    hidePopover: () => { popoverOpen = false }
  }
  // Use the already-resolved portal host; simulate commits without a browser DOM.
  const states: unknown[] = [host, false, 0]
  let stateIndex = 0
  let refIndex = 0
  const refs: { current: unknown }[] = []
  let layout: (() => void) | undefined
  vi.mocked(React.useId).mockReturnValue('model-listbox')
  vi.mocked(React.useRef).mockImplementation((current) => refs[refIndex++] ??= { current })
  vi.mocked(React.useState).mockImplementation(() => {
    const index = stateIndex++
    return [states[index], (next: unknown) => { states[index] = next }]
  })
  vi.mocked(React.useEffect).mockImplementation(() => {})
  vi.mocked(React.useLayoutEffect).mockImplementation((effect) => { layout = effect })
  vi.stubGlobal('window', { innerWidth: 1280, innerHeight: 800 })
  const render = () => {
    stateIndex = refIndex = 0
    const view = ModelSwitcher({ model, items, metric: 'cost', onSelect })
    const [button, portal] = view.props.children as [ReactElement<any>, ReactPortal]
    const menu = portal.children as ReactElement<any>
    button.props.ref.current = trigger
    menu.props.ref.current = panel
    layout?.()
    return { button, menu, option: menu.props.children.props.children[1] as ReactElement<any> }
  }
  return { render, onSelect, triggerFocus, optionFocus }
}

it('does not force focus when the pointer opens, closes, or selects from the model switcher', () => {
  const { render, onSelect, triggerFocus, optionFocus } = mountSwitcher()
  const click = { detail: 1 }
  render().button.props.onClick(click)
  const opened = render()
  expect(opened.button.props['aria-expanded']).toBe(true)
  expect(optionFocus).not.toHaveBeenCalled()
  opened.button.props.onClick(click)
  expect(render().button.props['aria-expanded']).toBe(false)
  expect(triggerFocus).not.toHaveBeenCalled()

  render().button.props.onClick(click)
  render().option.props.onClick(click)
  expect(onSelect).toHaveBeenCalledExactlyOnceWith({ provider: 'opencode', model: 'bravo' })
  expect(render().button.props['aria-expanded']).toBe(false)
  expect(triggerFocus).not.toHaveBeenCalled()
})

it('focuses an option on keyboard activation and restores trigger focus after selection or Escape', () => {
  const { render, onSelect, triggerFocus, optionFocus } = mountSwitcher()
  const keyboardClick = { detail: 0 }
  render().button.props.onClick(keyboardClick)
  const opened = render()
  expect(optionFocus).toHaveBeenCalledOnce()
  opened.option.props.onClick(keyboardClick)
  expect(onSelect).toHaveBeenCalledExactlyOnceWith({ provider: 'opencode', model: 'bravo' })
  expect(triggerFocus).toHaveBeenCalledOnce()

  render().button.props.onClick(keyboardClick)
  const escape = { key: 'Escape', preventDefault: vi.fn(), stopPropagation: vi.fn() }
  render().menu.props.onKeyDown(escape)
  expect(escape.stopPropagation).toHaveBeenCalledOnce()
  expect(render().button.props['aria-expanded']).toBe(false)
  expect(triggerFocus).toHaveBeenCalledTimes(2)
})

it('disables text selection on the model switcher and price note surfaces', () => {
  const css = readFileSync(new URL('../src/renderer/styles/globals.css', import.meta.url), 'utf8')
  const nonSelectable = Array.from(css.matchAll(/([^{}]+)\{[^{}]*\buser-select:\s*none;[^{}]*\}/g))
    .flatMap(([, selectors]) => selectors.split(',').map((selector) => selector.trim()))
  expect(nonSelectable).toEqual(expect.arrayContaining([
    '.model-switcher-trigger', '.model-switcher-menu', '.model-price-note', '.model-price-tip'
  ]))
})
