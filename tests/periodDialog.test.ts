import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TimeTable, ModelBreakdownTable, type UsagePeriod } from '../src/renderer/components/BreakdownTable'
import { CostTokenView } from '../src/renderer/components/CostTokenView'
import { UsageDialog } from '../src/renderer/components/UsageDialog'
import {
  dayHourlyQuery, localDayStart, periodTitle, UsagePeriodDialog
} from '../src/renderer/components/UsagePeriodDialog'
import { UsageModelDialog } from '../src/renderer/components/UsageModelDialog'
import { ModelSwitcher, modelSwitcherItems } from '../src/renderer/components/ModelSwitcher'
import { buildUsageChartColumns, UsageProviderChart } from '../src/renderer/components/UsageProviderChart'
import { useUsageData } from '../src/renderer/hooks/useUsageData'
import { usageFigures } from '../src/renderer/usagePresentation'
import { aggregateUsage } from '../src/main/usage/aggregation'
import {
  EMPTY_TOTALS, type UsageBucket, type UsageProviderKind, type UsageRecord, type UsageSummary,
  type UsageSummaryInput
} from '../src/shared/types'

// No DOM environment is installed: run component functions directly and commit
// hook slots between renders, as the renderer would.
vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useState: <T,>(initial: T) => {
    const slot = useSlot(() => ({ value: initial }))
    return [slot.value, (next: T | ((value: T) => T)) => {
      slot.value = typeof next === 'function' ? (next as (value: T) => T)(slot.value) : next
    }]
  },
  useRef: <T,>(current: T) => useSlot(() => ({ current })),
  useId: () => `test-${cursor++}`,
  useCallback: <T,>(callback: T, deps: readonly unknown[]) => {
    const slot = useSlot(() => ({ value: callback, deps }))
    if (depsChanged(slot.deps, deps)) {
      slot.value = callback
      slot.deps = deps
    }
    return slot.value
  },
  useEffectEvent: <T extends (...args: any[]) => any>(callback: T) => {
    const callbackSlot = useSlot(() => ({ current: callback }))
    callbackSlot.current = callback
    const fnSlot = useSlot(() => ({ fn: (...args: any[]) => callbackSlot.current(...args) }))
    return fnSlot.fn as T
  },
  useMemo: <T,>(compute: () => T, deps: readonly unknown[]) => {
    const slot = useSlot(() => ({ value: compute(), deps }))
    if (depsChanged(slot.deps, deps)) {
      slot.value = compute()
      slot.deps = deps
    }
    return slot.value
  },
  useEffect: (effect: () => void, deps: readonly unknown[]) => queueEffect(effects, effect, deps),
  useLayoutEffect: (effect: () => void, deps: readonly unknown[]) => queueEffect(layoutEffects, effect, deps)
}))
vi.mock('react-dom', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-dom')>(),
  createPortal: (children: ReactNode) => children
}))

let cursor = 0
const slots: unknown[] = []
const effects: (() => void)[] = []
const layoutEffects: (() => void)[] = []

function useSlot<T>(init: () => T): T {
  const index = cursor++
  if (!(index in slots)) slots[index] = init()
  return slots[index] as T
}

function depsChanged(previous: readonly unknown[], next: readonly unknown[]) {
  return next.length !== previous.length || next.some((dep, index) => !Object.is(dep, previous[index]))
}

function queueEffect(queue: (() => void)[], effect: () => void | (() => void), deps: readonly unknown[]) {
  const slot = useSlot(() => ({
    deps: undefined as readonly unknown[] | undefined,
    cleanup: undefined as void | (() => void)
  }))
  if (!slot.deps || depsChanged(slot.deps, deps)) {
    slot.deps = deps
    queue.push(() => {
      slot.cleanup?.()
      slot.cleanup = effect()
    })
  }
}

type TestProps = {
  children?: ReactNode
  className?: string
  type?: string
  title?: string
  subtitle?: ReactNode
  disabled?: boolean
  wide?: boolean
  busy?: boolean
  period?: unknown
  label?: string
  headerActions?: ReactNode
  buckets?: readonly UsageBucket[]
  query?: UsageSummaryInput
  metric?: string
  showCacheHitRate?: boolean
  costDisplay?: { currency: string; usdToCny: number }
  ref?: { current: unknown }
  onClose?: () => void
  onClick?: (event?: { detail: number }) => void
  onKeyDown?: (event: { key: string; preventDefault: () => void; stopPropagation: () => void }) => void
  onRefresh?: () => Promise<void> | void
  onSelectModel?: (model: unknown) => void
  onCancel?: (event: { preventDefault: () => void }) => void
  'aria-label'?: string
  'aria-haspopup'?: string
  'aria-busy'?: boolean
  'aria-expanded'?: boolean
  'aria-selected'?: boolean
  'aria-sort'?: 'ascending' | 'descending'
  'data-active'?: boolean
  role?: string
  scope?: string
}

function elements(node: ReactNode): ReactElement<TestProps>[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!isValidElement<TestProps>(node)) return []
  return [node, ...elements(node.props.children)]
}

function renderView(view: () => ReactNode): ReactElement<TestProps>[] {
  cursor = 0
  const nodes = elements(view())
  layoutEffects.splice(0).forEach((effect) => effect())
  effects.splice(0).forEach((effect) => effect())
  return nodes
}

function renderHook<T>(hook: () => T): T {
  cursor = 0
  const result = hook()
  layoutEffects.splice(0).forEach((effect) => effect())
  effects.splice(0).forEach((effect) => effect())
  return result
}

function byClass(nodes: ReactElement<TestProps>[], name: string) {
  return nodes.find(({ props }) => typeof props.className === 'string' && props.className.split(' ').includes(name))
}

function byType(nodes: ReactElement<TestProps>[], type: unknown) {
  return nodes.find((node) => node.type === type)
}

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (isValidElement<TestProps>(node)) return textOf(node.props.children)
  return ''
}

// The harness renders components directly, so a chart element can be committed on
// its own. Hook slots are global: clear them to give the chart a fresh sequence.
function renderChart(node: ReactElement<TestProps>) {
  slots.length = 0
  effects.length = 0
  layoutEffects.length = 0
  const props = node.props as unknown as Parameters<typeof UsageProviderChart>[0]
  return renderView(() => UsageProviderChart(props))
}

function stubWindow(getSummary?: (query: UsageSummaryInput, refresh?: boolean) => Promise<UsageSummary>) {
  const listeners: ((event: KeyboardEvent) => void)[] = []
  let requestRefresh: (() => void) | undefined
  const windowStub = {
    innerWidth: 1280, innerHeight: 800,
    usageApi: {
      getSummary: getSummary ?? vi.fn(),
      onRefreshRequested: vi.fn((listener: () => void) => {
        requestRefresh = listener
        return () => { if (requestRefresh === listener) requestRefresh = undefined }
      })
    },
    addEventListener: vi.fn((type: string, listener: (event: KeyboardEvent) => void) => {
      if (type === 'keydown') listeners.push(listener)
    }),
    removeEventListener: vi.fn((type: string, listener: (event: KeyboardEvent) => void) => {
      const index = listeners.indexOf(listener)
      if (type === 'keydown' && index >= 0) listeners.splice(index, 1)
    })
  }
  vi.stubGlobal('window', windowStub)
  vi.stubGlobal('HTMLElement', class {})
  return {
    getSummary: windowStub.usageApi.getSummary,
    listeners,
    requestRefresh: () => requestRefresh?.()
  }
}

afterEach(() => {
  slots.length = 0
  effects.length = 0
  layoutEffects.length = 0
  vi.unstubAllGlobals()
})

const bucket = (patch: Partial<UsageBucket> = {}): UsageBucket => ({
  day: '2026-11-28', provider: 'codex', model: 'gpt-5', costUsd: 1, cacheSavingsUsd: 0,
  costSource: 'modelPriced',
  totals: { ...EMPTY_TOTALS, uncachedInputTokens: 1000, cachedInputTokens: 500, outputTokens: 500 },
  unpricedRecords: 0, records: 1, sessions: 1,
  categoryCostUsd: { input: 0.25, cacheRead: 0.25, cacheWrite: 0.25, output: 0.25 },
  ...patch
})

function summary(buckets: UsageBucket[]): UsageSummary {
  return {
    readAt: '2026-11-28T08:00:00.000Z', timeZone: 'Asia/Shanghai',
    sinceDay: '2026-11-20', untilDay: '2026-11-28', scanDurationMs: 1, buckets,
    modelPrices: {}, pricing: { status: 'fresh', source: 'test', fetchedAt: null, knownModels: 1 },
    sources: [{ provider: 'codex', status: 'ok', distinctSessions: 1, scannedFiles: 0, skippedFiles: 0 }]
  }
}

const dayQuery: UsageSummaryInput = {
  sinceDay: '2026-11-20', untilDay: '2026-11-28', timeZone: 'Asia/Shanghai'
}

describe('usage period titles and local day bounds', () => {
  it('formats an hour inside one local day and across local midnight', () => {
    expect(periodTitle({ kind: 'hour', hourStart: '2026-11-28T06:53:00.000Z' }, 'Asia/Shanghai'))
      .toBe('11月28日 14:53–15:53')
    expect(periodTitle({ kind: 'hour', hourStart: '2026-11-27T15:53:00.000Z' }, 'Asia/Shanghai'))
      .toBe('11月27日 23:53 – 11月28日 00:53')
    expect(periodTitle({ kind: 'day', day: '2026-11-28' }, 'Asia/Shanghai')).toBe('2026年11月28日')
  })

  it('resolves exact local midnights for 23h/25h days', () => {
    expect(localDayStart('2026-11-28', 'Asia/Shanghai')).toBe(Date.parse('2026-11-27T16:00:00.000Z'))
    expect(localDayStart('2026-03-08', 'America/New_York')).toBe(Date.parse('2026-03-08T05:00:00.000Z'))
    expect(localDayStart('2026-11-01', 'America/New_York')).toBe(Date.parse('2026-11-01T04:00:00.000Z'))
    // Santiago skips local midnight on 2026-09-06: the day starts at 01:00 -03.
    expect(localDayStart('2026-09-06', 'America/Santiago')).toBe(Date.parse('2026-09-06T04:00:00.000Z'))
    // Amman repeats local midnight on 2021-10-29 (25h day): the day starts at
    // the earliest 00:00 (+03), not the repeated second one (+02).
    expect(localDayStart('2021-10-29', 'Asia/Amman')).toBe(Date.parse('2021-10-28T21:00:00.000Z'))
    expect(dayHourlyQuery('2021-10-29', 'Asia/Amman')).toMatchObject({
      sinceTime: '2021-10-28T21:00:00.000Z', untilTime: '2021-10-29T22:00:00.000Z'
    })
    expect(dayHourlyQuery('2026-11-28', 'Asia/Shanghai')).toEqual({
      sinceDay: '2026-11-28', untilDay: '2026-11-28', timeZone: 'Asia/Shanghai', resolution: 'hour',
      sinceTime: '2026-11-27T16:00:00.000Z', untilTime: '2026-11-28T16:00:00.000Z'
    })
  })
})

describe('period rows open the dialog', () => {
  const hourlyQuery: UsageSummaryInput = {
    sinceDay: '2026-11-27', untilDay: '2026-11-28', timeZone: 'Asia/Shanghai', resolution: 'hour',
    sinceTime: '2026-11-27T06:53:00.000Z', untilTime: '2026-11-28T06:53:00.000Z'
  }

  it('makes an hour row a whole-row dialog trigger with the hour payload', () => {
    const onPeriod = vi.fn()
    const nodes = renderView(() => TimeTable({
      buckets: [bucket({ hourStart: '2026-11-28T06:53:00.000Z' })],
      activeProviders: ['codex'], metric: 'cost', query: hourlyQuery, onPeriod
    }))
    const row = nodes.find(({ type, props }) => type === 'tr' && props.className === 'model-row')!
    expect(row.props.className).toBe('model-row')
    const button = byClass(nodes, 'period-row-button')!
    expect(button.type).toBe('button')
    expect(button.props.className).toBe('model-row-button period-row-button')
    expect(button.props['aria-haspopup']).toBe('dialog')
    button.props.onClick!()
    expect(onPeriod).toHaveBeenCalledWith({ kind: 'hour', hourStart: '2026-11-28T06:53:00.000Z' })
  })

  it('makes a day row a whole-row dialog trigger with the day payload', () => {
    const onPeriod = vi.fn()
    const nodes = renderView(() => TimeTable({
      buckets: [bucket()], activeProviders: ['codex'], metric: 'cost', query: dayQuery, onPeriod
    }))
    byClass(nodes, 'period-row-button')!.props.onClick!()
    expect(onPeriod).toHaveBeenCalledWith({ kind: 'day', day: '2026-11-28' })
  })
})

describe('UsagePeriodDialog hour detail', () => {
  const period: UsagePeriod = { kind: 'hour', hourStart: '2026-11-28T06:53:00.000Z' }
  const hourlyQuery: UsageSummaryInput = {
    sinceDay: '2026-11-27', untilDay: '2026-11-28', timeZone: 'Asia/Shanghai', resolution: 'hour',
    sinceTime: '2026-11-27T06:53:00.000Z', untilTime: '2026-11-28T06:53:00.000Z'
  }
  const hourData = summary([
    bucket({ hourStart: '2026-11-28T06:53:00.000Z' }),
    bucket({ hourStart: '2026-11-28T05:53:00.000Z', costUsd: 1 })
  ])

  function mount(metric: 'cost' | 'tokens', data = hourData,
    onRefresh = vi.fn().mockResolvedValue(undefined)) {
    const props = {
      period, summary: data, query: hourlyQuery, metric,
      hiddenProviders: new Set<UsageProviderKind>(), onRefresh, onSelectModel: vi.fn(), onClose: vi.fn()
    }
    const { getSummary, listeners } = stubWindow()
    const nodes = renderView(() => UsagePeriodDialog(props))
    return { nodes, getSummary, listeners, onRefresh }
  }

  it('shows the title, cost share, four stats and the hour model table without a chart', () => {
    const { nodes, getSummary } = mount('cost')
    const dialog = byType(nodes, UsageDialog)!
    expect(dialog.props.title).toBe('11月28日 14:53–15:53')
    expect(dialog.props.subtitle).toBe('占费用的 50.0%')
    expect(dialog.props.wide).toBe(true)
    expect(getSummary).not.toHaveBeenCalled()
    expect(nodes.some(({ type }) => type === UsageProviderChart)).toBe(false)
    expect(nodes.filter(({ type }) => type === 'dd').map(({ props }) => props.children))
      .toEqual(['US$1.00', '2K', 'US$500.00', '33.3%'])
    expect(nodes.filter(({ props }) => props.label).map(({ props }) => props.label))
      .toEqual(['按费用类型统计', '按 token 类型统计'])
    const table = nodes.find(({ props }) => Array.isArray(props.buckets))!
    expect(table.props.buckets).toHaveLength(1)
    expect(table.props.metric).toBe('cost')
  })

  it('uses the token share while keeping both category bars for priced usage', () => {
    const { nodes } = mount('tokens')
    expect(byType(nodes, UsageDialog)!.props.subtitle).toBe('占 token 的 50.0%')
    expect(nodes.filter(({ props }) => props.label).map(({ props }) => props.label))
      .toEqual(['按费用类型统计', '按 token 类型统计'])
  })

  it('shows only the token bar and 未定价 when every record is unpriced', () => {
    const unpriced = summary([bucket({
      hourStart: '2026-11-28T06:53:00.000Z', costUsd: 0, costSource: 'unpriced',
      unpricedRecords: 1, categoryCostUsd: undefined
    })])
    const { nodes } = mount('cost', unpriced)
    expect(nodes.filter(({ props }) => props.label).map(({ props }) => props.label))
      .toEqual(['按 token 类型统计'])
    expect(nodes.filter(({ type }) => type === 'dd').map(({ props }) => props.children)[0]).toBe('未定价')
  })

  it('refreshes from the header button and the R key without overlapping', async () => {
    const { nodes, listeners, onRefresh } = mount('cost')
    const dialog = byType(nodes, UsageDialog)!
    const refresh = elements(dialog.props.headerActions as ReactNode)
      .find(({ props }) => props['aria-label'] === '刷新用量')!
    expect(refresh.props.title).toBe('刷新用量 (R)')
    refresh.props.onClick!()
    expect(onRefresh).toHaveBeenCalledOnce()
    await Promise.resolve()
    const handler = listeners.at(-1)!
    const preventDefault = vi.fn()
    handler({ key: 'r', preventDefault, target: null } as unknown as KeyboardEvent)
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(onRefresh).toHaveBeenCalledTimes(2)
  })
})

describe('UsagePeriodDialog day detail', () => {
  const period: UsagePeriod = { kind: 'day', day: '2026-11-28' }
  const data = summary([
    bucket({ provider: 'codex' }),
    bucket({ provider: 'claude', costUsd: 1 }),
    bucket({ day: '2026-11-27', costUsd: 1 })
  ])
  const hourly = { ...dayHourlyQuery('2026-11-28', 'Asia/Shanghai') }

  it('fetches the exact local day hourly snapshot and renders the 24-hour chart', async () => {
    const daySummary = summary([
      bucket({ day: '2026-11-28', hourStart: '2026-11-27T16:30:00.000Z' }),
      bucket({ day: '2026-11-28', hourStart: '2026-11-28T05:00:00.000Z', provider: 'claude' })
    ])
    const getSummary = vi.fn().mockResolvedValue(daySummary)
    const { listeners } = stubWindow(getSummary)
    const props = {
      period, summary: data, query: dayQuery, metric: 'cost' as const,
      hiddenProviders: new Set<UsageProviderKind>(['claude']), onRefresh: vi.fn().mockResolvedValue(undefined),
      onSelectModel: vi.fn(), onClose: vi.fn()
    }
    let nodes = renderView(() => UsagePeriodDialog(props))
    expect(byType(nodes, UsageDialog)!.props.title).toBe('2026年11月28日')
    expect(byType(nodes, UsageDialog)!.props.subtitle).toBe('占费用的 50.0%')
    expect(getSummary).toHaveBeenCalledWith(hourly)
    expect(byClass(nodes, 'skeleton-chart')).toBeTruthy()
    expect(nodes.some(({ type }) => type === UsageProviderChart)).toBe(false)

    await Promise.resolve()
    nodes = renderView(() => UsagePeriodDialog(props))
    expect(byClass(nodes, 'skeleton-chart')).toBeUndefined()
    const chart = byType(nodes, UsageProviderChart)!
    expect(chart.props.query).toEqual(hourly)
    expect(chart.props.metric).toBe('cost')
    expect(chart.props.buckets).toHaveLength(1)
    expect(chart.props.buckets![0]!.provider).toBe('codex')
    expect(nodes.filter(({ type }) => type === 'h3').map(({ props }) => props.children))
      .toContain('每小时费用')
    expect(nodes.some(({ type, props }) => type === 'h3' && props.children === '模型明细')).toBe(true)
    const stats = byClass(nodes, 'model-stats')!
    const shares = byClass(nodes, 'model-share-grid')!
    expect(stats).toBeDefined()
    expect(shares).toBeDefined()
    expect(nodes.indexOf(stats)).toBeLessThan(nodes.indexOf(shares))
    expect(nodes.indexOf(shares)).toBeLessThan(nodes.indexOf(chart))

    const refresh = elements(byType(nodes, UsageDialog)!.props.headerActions)
      .find(({ props }) => props['aria-label'] === '刷新用量')!
    refresh.props.onClick!()
    await Promise.resolve()
    listeners[0]!({ key: 'r', preventDefault: vi.fn() } as unknown as KeyboardEvent)
    expect(props.onRefresh).toHaveBeenCalledTimes(2)
  })

  it('removes the R listener while covered and keeps its day snapshot', async () => {
    const getSummary = vi.fn().mockResolvedValue(data)
    const { listeners } = stubWindow(getSummary)
    const props = {
      period, summary: data, query: dayQuery, metric: 'cost' as const,
      hiddenProviders: new Set<UsageProviderKind>(), onRefresh: vi.fn(),
      onSelectModel: vi.fn(), onClose: vi.fn()
    }
    renderView(() => UsagePeriodDialog(props))
    expect(listeners).toHaveLength(1)
    await Promise.resolve()
    const covered = renderView(() => UsagePeriodDialog({ ...props, active: false }))
    expect(listeners).toHaveLength(0)
    expect(byType(covered, UsageProviderChart)).toBeDefined()
    const returned = renderView(() => UsagePeriodDialog(props))
    expect(listeners).toHaveLength(1)
    expect(byClass(returned, 'skeleton-chart')).toBeUndefined()
    expect(getSummary).toHaveBeenCalledOnce()
  })

  it('re-queries the day when the parent summary identity changes', async () => {
    const first = summary([bucket({ day: '2026-11-28', hourStart: '2026-11-27T16:30:00.000Z' })])
    const second = summary([bucket({ day: '2026-11-28', hourStart: '2026-11-28T01:00:00.000Z', costUsd: 5 })])
    const getSummary = vi.fn()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second)
    stubWindow(getSummary)
    const base = {
      period, query: dayQuery, metric: 'cost' as const,
      hiddenProviders: new Set<never>(), onRefresh: vi.fn().mockResolvedValue(undefined),
      onSelectModel: vi.fn(), onClose: vi.fn()
    }
    let nodes = renderView(() => UsagePeriodDialog({ ...base, summary: data }))
    await Promise.resolve()
    nodes = renderView(() => UsagePeriodDialog({ ...base, summary: data }))
    expect(byType(nodes, UsageProviderChart)!.props.buckets).toHaveLength(1)

    const refreshed = summary([...data.buckets])
    nodes = renderView(() => UsagePeriodDialog({ ...base, summary: refreshed }))
    expect(getSummary).toHaveBeenCalledTimes(2)
    await Promise.resolve()
    nodes = renderView(() => UsagePeriodDialog({ ...base, summary: refreshed }))
    expect(byType(nodes, UsageProviderChart)!.props.buckets![0]!.costUsd).toBe(5)
  })
})

describe('UsageDialog layered close', () => {
  const body = createElement('p', null, 'body')

  it('has no back button and closes on Escape or the X', () => {
    const onClose = vi.fn()
    const nodes = renderView(() => UsageDialog({ title: '时段', onClose, children: body }))
    expect(byClass(nodes, 'dialog-back')).toBeUndefined()
    expect(byClass(nodes, 'dialog-close')!.props.title).toBe('关闭 (Esc)')
    byType(nodes, 'dialog')!.props.onCancel!({ preventDefault: vi.fn() })
    expect(onClose).toHaveBeenCalledOnce()
    byClass(nodes, 'dialog-close')!.props.onClick!()
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('opens the stacked layer natively and uses the same close callback for Escape and X', () => {
    const onClose = vi.fn()
    const showModal = vi.fn()
    const nodes = renderView(() => {
      const view = UsageDialog({ title: '模型', onClose, stacked: true, children: body })
      byType(elements(view), 'dialog')!.props.ref!.current = { showModal }
      return view
    })
    expect(showModal).toHaveBeenCalledOnce()
    expect(byClass(nodes, 'dialog-stacked')).toBeDefined()
    expect(byClass(nodes, 'dialog-back')).toBeUndefined()
    const close = byClass(nodes, 'dialog-close')!
    expect(close.props.title).toBe('关闭 (Esc)')
    const preventDefault = vi.fn()
    byType(nodes, 'dialog')!.props.onCancel!({ preventDefault })
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
    close.props.onClick!()
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('prevents native Escape dismissal and disables X while busy', () => {
    const onClose = vi.fn()
    const nodes = renderView(() => UsageDialog({ title: '模型', onClose, busy: true, children: body }))
    const preventDefault = vi.fn()
    byType(nodes, 'dialog')!.props.onCancel!({ preventDefault })
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(onClose).not.toHaveBeenCalled()
    expect(byClass(nodes, 'dialog-close')!.props.disabled).toBe(true)
  })
})

describe('model detail period scoping', () => {
  const model = { provider: 'codex' as const, model: 'gpt-5' }
  const periodBuckets = [
    bucket({ hourStart: '2026-11-28T06:53:00.000Z', costUsd: 1 }),
    bucket({ hourStart: '2026-11-28T06:53:00.000Z', provider: 'claude', costUsd: 1 }),
    bucket({ day: '2026-11-27', hourStart: '2026-11-28T07:53:00.000Z', costUsd: 9 })
  ]

  function mount(period?: UsagePeriod, extra: Partial<Parameters<typeof UsageModelDialog>[0]> = {}) {
    const props = {
      model, buckets: periodBuckets, query: dayQuery, metric: 'cost' as const,
      hiddenProviders: new Set<UsageProviderKind>(), onRefresh: vi.fn(), onPrice: vi.fn(), onClose: vi.fn(),
      ...(period ? { period } : {}), ...extra
    }
    const nodes = renderView(() => UsageModelDialog(props))
    return { nodes, props }
  }

  it('keeps the full-window data and chart when opened from the main table', () => {
    stubWindow()
    const { nodes } = mount()
    const dialog = byType(nodes, UsageDialog)!
    expect(dialog.props.subtitle).toBe('Codex · 90.9% 费用占比')
    expect(nodes.some(({ type }) => type === UsageProviderChart)).toBe(true)
    expect(byType(nodes, UsageProviderChart)!.props.query).toBe(dayQuery)
    expect(byType(nodes, UsageProviderChart)!.props.showCacheHitRate).toBe(true)
    expect(byClass(nodes, 'model-chart-legend')).toBeUndefined()
    expect(byClass(nodes, 'model-chart-header')).toBeUndefined()
    expect(nodes.filter(({ type }) => type === 'dd').map(({ props }) => props.children)[0]).toBe('US$10.00')
  })

  it('aggregates only the selected hour and skips the single-point chart', () => {
    stubWindow()
    const { nodes } = mount({ kind: 'hour', hourStart: '2026-11-28T06:53:00.000Z' })
    const dialog = byType(nodes, UsageDialog)!
    expect(dialog.props.subtitle).toBe('Codex · 11月28日 14:53–15:53 · 50.0% 费用占比')
    expect(nodes.filter(({ type }) => type === 'dd').map(({ props }) => props.children))
      .toEqual(['US$1.00', '2K', 'US$500.00', '33.3%'])
    expect(nodes.some(({ type }) => type === UsageProviderChart)).toBe(false)
    expect(byClass(nodes, 'model-chart-legend')).toBeUndefined()
  })

  it('aggregates only the selected day and charts that model over its 24 hours', async () => {
    const daySummary = summary([
      // Aligned to the first hourly column (local midnight in Asia/Shanghai).
      bucket({ day: '2026-11-28', hourStart: '2026-11-27T16:00:00.000Z', costUsd: 0.5 }),
      bucket({ day: '2026-11-28', hourStart: '2026-11-28T05:00:00.000Z', provider: 'claude', costUsd: 5 }),
      bucket({ day: '2026-11-28', hourStart: '2026-11-28T06:00:00.000Z', model: 'other', costUsd: 5 })
    ])
    const getSummary = vi.fn().mockResolvedValue(daySummary)
    stubWindow(getSummary)
    const { nodes } = mount({ kind: 'day', day: '2026-11-28' })
    const hourly = dayHourlyQuery('2026-11-28', 'Asia/Shanghai')
    expect(getSummary).toHaveBeenCalledWith(hourly)
    const dialog = byType(nodes, UsageDialog)!
    expect(dialog.props.subtitle).toBe('Codex · 2026年11月28日 · 50.0% 费用占比')
    expect(nodes.filter(({ type }) => type === 'dd').map(({ props }) => props.children)[0]).toBe('US$1.00')
    expect(byClass(nodes, 'skeleton-chart')).toBeTruthy()

    await Promise.resolve()
    const refreshed = renderView(() => UsageModelDialog({
      model, buckets: periodBuckets, query: dayQuery, metric: 'cost',
      hiddenProviders: new Set<UsageProviderKind>(), onRefresh: vi.fn(), onPrice: vi.fn(), onClose: vi.fn(),
      period: { kind: 'day', day: '2026-11-28' }
    }))
    const chart = byType(refreshed, UsageProviderChart)!
    expect(chart.props.query).toEqual(hourly)
    expect(chart.props.buckets).toHaveLength(1)
    expect(chart.props.buckets![0]!.model).toBe('gpt-5')
    expect(chart.props.showCacheHitRate).toBe(true)
    // The trend keeps a plain title, without a cache hit rate legend.
    expect(byClass(refreshed, 'model-chart-legend')).toBeUndefined()
    expect(byClass(refreshed, 'model-chart-header')).toBeUndefined()
    const headings = refreshed.filter(({ type }) => type === 'h3')
    expect(headings.map(({ props }) => props.className)).toContain('section-title')
    // Render the chart commit itself: the secondary axis is real markup, not just a prop.
    const chartNodes = renderChart(chart)
    expect(byClass(chartNodes, 'ud-usage-chart-dual')).toBeDefined()
    const axis = byClass(chartNodes, 'ud-usage-chart-y-right')!
    expect(elements(axis.props.children).map(({ props }) => props.children))
      .toEqual(['0%', '25%', '50%', '75%', '100%'])
    expect(byClass(chartNodes, 'ud-usage-chart-rate-svg')).toBeUndefined()
  })

  it('keeps the inline retry visible when a re-read fails after a good snapshot', async () => {
    const daySummary = summary([
      bucket({ day: '2026-11-28', hourStart: '2026-11-27T16:30:00.000Z' })
    ])
    let fail = false
    const getSummary = vi.fn(() => fail ? Promise.reject(new Error('offline')) : Promise.resolve(daySummary))
    stubWindow(getSummary)
    const period: UsagePeriod = { kind: 'day', day: '2026-11-28' }
    const { props } = mount(period)
    await Promise.resolve()
    let nodes = renderView(() => UsageModelDialog(props))
    expect(byType(nodes, UsageProviderChart)).toBeTruthy()

    fail = true
    const refreshed = { ...props, buckets: [...props.buckets] }
    nodes = renderView(() => UsageModelDialog(refreshed))
    await Promise.resolve()
    nodes = renderView(() => UsageModelDialog(refreshed))
    expect(nodes.some(({ type, props: node }) =>
      type === 'p' && node.children === '无法读取逐小时用量。')).toBe(true)
    expect(nodes.some(({ type }) => type === UsageProviderChart)).toBe(false)
    expect(byClass(nodes, 'model-chart-legend')).toBeUndefined()

    fail = false
    nodes.find(({ type, props: node }) => type === 'button' && node.children === '重试')!.props.onClick!()
    nodes = renderView(() => UsageModelDialog(refreshed))
    await Promise.resolve()
    nodes = renderView(() => UsageModelDialog(refreshed))
    expect(byType(nodes, UsageProviderChart)).toBeTruthy()
  })
})

describe('model breakdown cache hit rate column', () => {
  const modelRow = (model: string, cached: number, uncached: number, extra: Partial<UsageBucket> = {}) =>
    bucket({ model, totals: { ...EMPTY_TOTALS, cachedInputTokens: cached, uncachedInputTokens: uncached }, ...extra })
  const rows = [
    modelRow('alpha', 50, 50),
    modelRow('bravo', 80, 20),
    modelRow('charlie', 20, 80),
    modelRow('delta', 0, 0, { totals: { ...EMPTY_TOTALS, outputTokens: 1000 } }),
    modelRow('echo', 0, 0, { totals: { ...EMPTY_TOTALS, outputTokens: 10 } }),
    modelRow('foxtrot', 0, 100),
    modelRow('golf', 150, 150),
    modelRow('hotel', 50, 50)
  ]

  function mountTable() {
    return renderView(() => ModelBreakdownTable({
      buckets: rows, values: usageFigures(rows), metric: 'cost', onModel: vi.fn()
    }))
  }

  function modelOrder(nodes: ReactElement<TestProps>[]) {
    return nodes
      .filter(({ props }) => props.className === 'min-w-0 wrap-anywhere')
      .map(({ props }) => String(props.children))
  }

  function rowSummaries(nodes: ReactElement<TestProps>[]) {
    return nodes.filter(({ type, props }) => type === 'tr' && props.className === 'model-row').map((row) => {
      const children = elements(row.props.children as ReactNode)
      const cells = children.filter(({ type }) => type === 'td')
      return {
        model: String(children.find(({ props }) => props.className === 'min-w-0 wrap-anywhere')?.props.children),
        cells: cells.map(({ props }) => textOf(props.children)),
        highlighted: cells.filter(({ props }) => props.className === 'text-ink')
          .map(({ props }) => textOf(props.children))
      }
    })
  }

  it('sorts both ways by cache hit rate and keeps no-input models last', () => {
    let nodes = mountTable()
    const header = () => nodes.find(({ type, props }) =>
      type === 'button' && String(props['aria-label']).startsWith('按缓存命中率'))!
    expect(header().props['aria-label']).toBe('按缓存命中率降序排列')

    header().props.onClick!()
    nodes = mountTable()
    expect(nodes.find(({ type, props }) => type === 'th' && props['aria-sort'] === 'descending')).toBeDefined()
    // True 0% sorts above the no-input rows; ties break on tokens, then model name.
    expect(modelOrder(nodes))
      .toEqual(['bravo', 'golf', 'alpha', 'hotel', 'charlie', 'foxtrot', 'delta', 'echo'])
    expect(header().props['aria-label']).toBe('按缓存命中率升序排列')

    header().props.onClick!()
    nodes = mountTable()
    expect(nodes.find(({ type, props }) => type === 'th' && props['aria-sort'] === 'ascending')).toBeDefined()
    expect(modelOrder(nodes))
      .toEqual(['foxtrot', 'charlie', 'golf', 'alpha', 'hotel', 'bravo', 'delta', 'echo'])
    expect(header().props['aria-label']).toBe('按缓存命中率降序排列')
  })

  it('renders the extra column in the period dialog model table', () => {
    const period: UsagePeriod = { kind: 'hour', hourStart: '2026-11-28T06:53:00.000Z' }
    const data = summary([bucket({ hourStart: period.hourStart })])
    stubWindow()
    const nodes = renderView(() => UsagePeriodDialog({
      period, summary: data,
      query: {
        sinceDay: '2026-11-27', untilDay: '2026-11-28', timeZone: 'Asia/Shanghai', resolution: 'hour',
        sinceTime: '2026-11-27T06:53:00.000Z', untilTime: '2026-11-28T06:53:00.000Z'
      },
      metric: 'cost', hiddenProviders: new Set<UsageProviderKind>(), onRefresh: vi.fn(),
      onSelectModel: vi.fn(), onClose: vi.fn()
    }))
    const table = byType(nodes, ModelBreakdownTable)!
    // Commit the dialog's table on its own with a fresh hook sequence.
    slots.length = 0
    effects.length = 0
    layoutEffects.length = 0
    const tableNodes = renderView(() =>
      ModelBreakdownTable(table.props as unknown as Parameters<typeof ModelBreakdownTable>[0]))
    const headers = tableNodes.filter(({ type, props }) => type === 'th' && props.scope === 'col')
    expect(headers).toHaveLength(6)
    expect(headers.map(({ props }) => textOf(props.children)))
      .toEqual(['#序号', '模型', '占比', '费用', 'token', '缓存命中率'])
    expect(tableNodes.some(({ type, props }) => type === 'button' &&
      String(props['aria-label']).startsWith('按缓存命中率'))).toBe(true)
    const bodyRows = rowSummaries(tableNodes)
    expect(bodyRows).toHaveLength(1)
    // 占比 moved ahead of 费用; the cache hit rate stays last.
    expect(bodyRows[0]!.cells.slice(1)).toEqual(['100.0%', 'US$1.00', '2K', '33.3%'])
  })

  it('moves the highlight to the cache hit rate column while sorting by it', () => {
    const rates: Record<string, string | null> = {
      alpha: '50.0%', bravo: '80.0%', charlie: '20.0%', delta: null, echo: null,
      foxtrot: '0.0%', golf: '50.0%', hotel: '50.0%'
    }
    let nodes = mountTable()
    const header = () => nodes.find(({ type, props }) =>
      type === 'button' && String(props['aria-label']).startsWith('按缓存命中率'))!
    for (const direction of ['descending', 'ascending'] as const) {
      header().props.onClick!()
      nodes = mountTable()
      expect(nodes.find(({ type, props }) => type === 'th' && props['aria-sort'] === direction)).toBeDefined()
      for (const row of rowSummaries(nodes)) {
        const rate = rates[row.model]!
        // Exactly one lit cell per input row (true 0% included); none for no-input rows.
        expect(row.highlighted).toEqual(rate === null ? [] : [rate])
        expect(row.cells.at(-1)).toBe(rate ?? '—')
        expect(row.cells).toHaveLength(5)
      }
    }
  })

  it('highlights cost or token independently of the starting sort', () => {
    let nodes = mountTable()
    const header = (label: string) => nodes.find(({ type, props }) =>
      type === 'button' && String(props['aria-label']).startsWith(`按${label}`))!
    header('token').props.onClick!()
    nodes = mountTable()
    const tokens = rowSummaries(nodes)
    expect(tokens.every((row) => row.highlighted.length === 1 &&
      !row.highlighted[0]!.startsWith('US$'))).toBe(true)
    expect(tokens.find(({ model }) => model === 'golf')!.highlighted).toEqual(['300'])
    expect(tokens.find(({ model }) => model === 'delta')!.highlighted).toEqual(['1K'])

    header('费用').props.onClick!()
    nodes = mountTable()
    expect(rowSummaries(nodes).map(({ highlighted }) => highlighted))
      .toEqual(rows.map(() => ['US$1.00']))
  })

  it('leaves the time table columns unchanged', () => {
    const nodes = renderView(() => TimeTable({
      buckets: [bucket({ hourStart: '2026-11-28T06:53:00.000Z' })],
      activeProviders: ['codex'], metric: 'cost', onPeriod: vi.fn(),
      query: {
        sinceDay: '2026-11-27', untilDay: '2026-11-28', timeZone: 'Asia/Shanghai', resolution: 'hour',
        sinceTime: '2026-11-27T06:53:00.000Z', untilTime: '2026-11-28T06:53:00.000Z'
      }
    }))
    const headers = nodes.filter(({ type, props }) => type === 'th' && props.scope === 'col')
      .map(({ props }) => String(props.children))
    expect(headers).toEqual(['小时', 'Codex', '总计', 'token'])
  })
})

describe('cache hit rate curve opt-in', () => {
  const model = { provider: 'codex' as const, model: 'gpt-5' }
  const buckets = [bucket({ hourStart: '2026-11-28T06:53:00.000Z' })]

  it('opts the token-view model dialog into the cache hit rate curve', () => {
    stubWindow()
    const nodes = renderView(() => UsageModelDialog({
      model, buckets, query: dayQuery, metric: 'tokens', hiddenProviders: new Set<UsageProviderKind>(),
      onRefresh: vi.fn(), onPrice: vi.fn(), onClose: vi.fn()
    }))
    expect(byType(nodes, UsageProviderChart)!.props.showCacheHitRate).toBe(true)
    expect(byClass(nodes, 'model-chart-legend')).toBeUndefined()
  })

  it('keeps the day period dialog chart single-axis', async () => {
    const getSummary = vi.fn().mockResolvedValue(summary([bucket({ hourStart: '2026-11-28T06:53:00.000Z' })]))
    stubWindow(getSummary)
    const props = {
      period: { kind: 'day', day: '2026-11-28' } as UsagePeriod, summary: summary(buckets), query: dayQuery,
      metric: 'cost' as const, hiddenProviders: new Set<UsageProviderKind>(),
      onRefresh: vi.fn(), onSelectModel: vi.fn(), onClose: vi.fn()
    }
    renderView(() => UsagePeriodDialog(props))
    await Promise.resolve()
    const nodes = renderView(() => UsagePeriodDialog(props))
    const chart = byType(nodes, UsageProviderChart)!
    expect(chart.props.showCacheHitRate).toBeFalsy()
    expect(byClass(nodes, 'model-chart-legend')).toBeUndefined()
  })

  it('keeps the overview cost/token chart single-axis', () => {
    const nodes = renderView(() => CostTokenView({
      summary: summary(buckets), query: dayQuery, hiddenProviders: new Set<UsageProviderKind>(),
      metric: 'tokens', pending: false, onModel: vi.fn(), onPeriod: vi.fn()
    }))
    expect(byType(nodes, UsageProviderChart)!.props.showCacheHitRate).toBeFalsy()
  })
})

describe('cost display threading', () => {
  const costDisplay = { currency: 'CNY' as const, usdToCny: 7.25 }
  const period: UsagePeriod = { kind: 'hour', hourStart: '2026-11-28T06:53:00.000Z' }
  const data = summary([bucket({ hourStart: period.hourStart })])
  const hourlyQuery: UsageSummaryInput = {
    sinceDay: '2026-11-27', untilDay: '2026-11-28', timeZone: 'Asia/Shanghai', resolution: 'hour',
    sinceTime: '2026-11-27T06:53:00.000Z', untilTime: '2026-11-28T06:53:00.000Z'
  }

  it('lists the period provider costs in the active currency', () => {
    stubWindow()
    const providerData = summary([
      bucket({ hourStart: period.hourStart, provider: 'codex' }),
      bucket({ hourStart: period.hourStart, provider: 'claude', costUsd: 2 })
    ])
    const rows = (display?: Parameters<typeof UsagePeriodDialog>[0]['costDisplay']) => {
      const nodes = renderView(() => UsagePeriodDialog({
        period, summary: providerData, query: hourlyQuery, metric: 'cost',
        hiddenProviders: new Set<UsageProviderKind>(), costDisplay: display,
        onRefresh: vi.fn(), onSelectModel: vi.fn(), onClose: vi.fn()
      }))
      const table = nodes.find(({ type, props }) =>
        type === 'table' && props['aria-label'] === '按提供方统计')!
      return elements(table.props.children as ReactNode)
        .filter(({ type, props }) => type === 'tr' && props.className === 'model-row')
        .map((row) => textOf(row))
    }
    expect(rows()).toEqual(['Claude CodeUS$2.002K', 'CodexUS$1.002K'])
    expect(rows(costDisplay)).toEqual(['Claude Code¥14.502K', 'Codex¥7.252K'])
  })

  it('converts the period stats and hands the display to its bars and table', () => {
    stubWindow()
    const nodes = renderView(() => UsagePeriodDialog({
      period, summary: data, query: hourlyQuery, metric: 'cost',
      hiddenProviders: new Set<UsageProviderKind>(), costDisplay,
      onRefresh: vi.fn(), onSelectModel: vi.fn(), onClose: vi.fn()
    }))
    expect(nodes.filter(({ type }) => type === 'dd').map(({ props }) => props.children))
      .toEqual(['¥7.25', '2K', '¥3,625.00', '33.3%'])
    expect(nodes.find(({ props }) => props.label === '按费用类型统计')!.props.costDisplay).toBe(costDisplay)
    expect(byType(nodes, ModelBreakdownTable)!.props.costDisplay).toBe(costDisplay)
  })

  it('hands the display to the model stats, chart, share bar and switcher', () => {
    stubWindow()
    const nodes = renderView(() => UsageModelDialog({
      model: { provider: 'codex', model: 'gpt-5' },
      buckets: [bucket(), bucket({ model: 'other', costUsd: 0.5 })], query: dayQuery, metric: 'cost',
      hiddenProviders: new Set<UsageProviderKind>(), costDisplay,
      onRefresh: vi.fn(), onPrice: vi.fn(), onSelectModel: vi.fn(), onClose: vi.fn()
    }))
    expect(nodes.filter(({ type }) => type === 'dd').map(({ props }) => props.children)[0]).toBe('¥7.25')
    const chart = byType(nodes, UsageProviderChart)!
    expect(chart.props.costDisplay).toBe(costDisplay)
    expect(nodes.find(({ props }) => props.label === '按费用类型统计')!.props.costDisplay).toBe(costDisplay)
    const dialog = byType(nodes, UsageDialog)!
    const switcher = elements(dialog.props.title as ReactNode).find(({ type }) => type === ModelSwitcher)!
    expect(switcher.props.costDisplay).toBe(costDisplay)
  })
})

describe('model switcher interaction', () => {
  it('wraps keyboard navigation, closes only the menu on Escape, and selects an option in place', () => {
    const model = { provider: 'codex' as const, model: 'gpt-5' }
    const items = modelSwitcherItems([bucket(), bucket({ model: 'other', costUsd: 0.5 })], 'cost')
    const onSelect = vi.fn()
    const onOpenChange = vi.fn()
    const focus = vi.fn()
    const host = {}
    const triggerRef = { closest: () => host, focus }
    const mount = () => renderView(() => {
      const view = ModelSwitcher({ model, items, metric: 'cost', onSelect, onOpenChange })
      byClass(elements(view), 'model-switcher-trigger')!.props.ref!.current = triggerRef
      return view
    })
    const key = (key: string) => ({ key, preventDefault: vi.fn(), stopPropagation: vi.fn() })
    const first = mount()
    byClass(first, 'model-switcher-trigger')!.props.onKeyDown!(key('ArrowDown'))
    const opened = mount()
    expect(byClass(opened, 'model-switcher-trigger')!.props['aria-expanded']).toBe(true)
    expect(opened.filter(({ props }) => props.role === 'option').map(({ props }) => props['aria-selected']))
      .toEqual([true, false])
    byClass(opened, 'model-switcher-menu')!.props.onKeyDown!(key('ArrowUp'))
    const wrapped = mount()
    expect(wrapped.filter(({ props }) => props.role === 'option').map(({ props }) => props['data-active']))
      .toEqual([false, true])
    const escape = key('Escape')
    byClass(wrapped, 'model-switcher-menu')!.props.onKeyDown!(escape)
    expect(escape.preventDefault).toHaveBeenCalledOnce()
    expect(escape.stopPropagation).toHaveBeenCalledOnce()
    expect(onOpenChange).toHaveBeenLastCalledWith(false)
    expect(onSelect).not.toHaveBeenCalled()
    expect(focus).toHaveBeenCalledOnce()

    const closed = mount()
    byClass(closed, 'model-switcher-trigger')!.props.onClick!({ detail: 0 })
    // Native keyboard activation dispatches a click with detail 0.
    mount().filter(({ props }) => props.role === 'option')[1]!.props.onClick!({ detail: 0 })
    expect(onSelect).toHaveBeenCalledExactlyOnceWith({ provider: 'codex', model: 'other' })
    expect(onOpenChange).toHaveBeenLastCalledWith(false)
    expect(focus).toHaveBeenCalledTimes(2)
  })
})

describe('useUsageData startup and period refresh', () => {
  it('sends one initial query for the saved range after preferences become ready', async () => {
    const getSummary = vi.fn().mockResolvedValue(summary([bucket()]))
    stubWindow(getSummary)
    const waiting = renderHook(() => useUsageData('30d', false, false))
    expect(waiting.pending).toBe(true)
    await waiting.refresh()
    expect(getSummary).not.toHaveBeenCalled()
    renderHook(() => useUsageData('24h', false, true))
    await Promise.resolve()
    const ready = renderHook(() => useUsageData('24h', false, true))
    expect(ready.pending).toBe(false)
    // SPEC 022 §4.2: the first effective sync is a panel refresh for the saved range.
    expect(getSummary).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ resolution: 'hour' }), true)
  })

  it('keeps the rolling hour anchor, forces the scan once, and ignores reentry', async () => {
    const data = summary([bucket()])
    const getSummary = vi.fn().mockResolvedValue(data)
    stubWindow(getSummary)
    renderHook(() => useUsageData('24h'))
    await Promise.resolve()
    const hook = renderHook(() => useUsageData('24h'))
    const firstQuery = getSummary.mock.calls[0]![0] as UsageSummaryInput
    expect(firstQuery.resolution).toBe('hour')
    // SPEC 022 §4.2: the mount sync is a refresh, not a cached revalidation.
    expect(getSummary.mock.calls[0]![1]).toBe(true)

    const task = hook.refreshPeriod()
    void hook.refreshPeriod()
    expect(getSummary).toHaveBeenCalledTimes(2)
    expect(getSummary.mock.calls[1]![0]).toEqual(firstQuery)
    expect(getSummary.mock.calls[1]![1]).toBe(true)
    await task
    await Promise.resolve()
    renderHook(() => useUsageData('24h'))
  })

  it('reads the latest preserveHourlyAnchor flag for external refresh requests', async () => {
    const data = summary([bucket()])
    const getSummary = vi.fn().mockResolvedValue(data)
    const channel = stubWindow(getSummary)
    renderHook(() => useUsageData('24h', false))
    await Promise.resolve()
    // The flag turns on after subscribing, as when a period modal opens.
    renderHook(() => useUsageData('24h', true))
    const firstQuery = getSummary.mock.calls[0]![0] as UsageSummaryInput
    channel.requestRefresh()
    expect(getSummary).toHaveBeenCalledTimes(2)
    expect(getSummary.mock.calls[1]![0]).toEqual(firstQuery)
    expect(getSummary.mock.calls[1]![1]).toBe(true)
    await Promise.resolve()
  })
})

  it('advances 24h window on model and hourly period refresh, preserving anchor only when the opened hour rolls out', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date(2026, 11, 14, 10, 1, 0, 0))
      const data = summary([bucket()])
      const getSummary = vi.fn().mockResolvedValue(data)
      stubWindow(getSummary)
      renderHook(() => useUsageData('24h'))
      await Promise.resolve()

      const tenHour = new Date(2026, 11, 14, 10, 0, 0, 0).toISOString()
      const oldestHour = new Date(2026, 11, 13, 11, 0, 0, 0).toISOString()
      const firstQuery = getSummary.mock.calls[0]![0] as UsageSummaryInput

      // Advancing across an hour boundary: standalone model refresh advances the 24h window.
      vi.setSystemTime(new Date(2026, 11, 14, 11, 5, 0, 0))
      const modelHook = renderHook(() => useUsageData('24h'))
      await modelHook.refreshProvider('opencode')
      const nextEnd = new Date(2026, 11, 14, 12, 0, 0, 0).toISOString()
      expect((getSummary.mock.calls[1]![0] as UsageSummaryInput).untilTime).toBe(nextEnd)

      // Opening an hour modal never triggers an extra range fetch; refreshing an hour still inside the 24h window advances.
      const beforeOpenCalls = getSummary.mock.calls.length
      const insideHook = renderHook(() => useUsageData('24h', tenHour))
      expect(getSummary).toHaveBeenCalledTimes(beforeOpenCalls)
      await insideHook.refreshPeriod()
      expect((getSummary.mock.calls.at(-1)![0] as UsageSummaryInput).untilTime).toBe(nextEnd)

      // Opening the oldest hour that already rolled out keeps the prior anchor so the dialog stays populated.
      vi.setSystemTime(new Date(2026, 11, 14, 12, 5, 0, 0))
      const rolledOutHook = renderHook(() => useUsageData('24h', oldestHour))
      const anchorBeforeRollout = getSummary.mock.calls.at(-1)![0] as UsageSummaryInput
      await rolledOutHook.refreshPeriod()
      expect(getSummary.mock.calls.at(-1)![0]).toEqual(anchorBeforeRollout)
      expect(firstQuery.untilTime).toBe(new Date(2026, 11, 14, 11, 0, 0, 0).toISOString())
    } finally {
      vi.useRealTimers()
    }
  })

describe('day chart bins', () => {
  const pricing = {
    rates: new Map(), status: { status: 'unavailable', source: 'test', fetchedAt: null, knownModels: 0 }
  } as const
  const record = (timestamp: string): UsageRecord => ({
    provider: 'codex', model: 'test', timestampMs: Date.parse(timestamp), sessionId: 'test',
    speed: 'standard', dedupeKey: null, reportedCostUsd: 0.01,
    totals: { ...EMPTY_TOTALS, uncachedInputTokens: 10 }
  })

  it('keeps 24 / 23 / 25 columns aligned with the aggregation hour slots', () => {
    const query = dayHourlyQuery('2026-11-28', 'Asia/Shanghai')
    const buckets = aggregateUsage([record('2026-11-27T16:30:00.000Z'), record('2026-11-28T03:00:00.000Z')],
      query, pricing, {})
    const chart = buildUsageChartColumns(buckets, query, 'tokens')
    expect(chart.columns).toHaveLength(24)
    expect(buckets.map(({ hourStart }) => hourStart)).toEqual(
      chart.columns.filter(({ total }) => total > 0).map(({ period }) => period)
    )
    expect(chart.columns[0]!.period).toBe('2026-11-27T16:00:00.000Z')
    expect(buildUsageChartColumns([], dayHourlyQuery('2026-03-08', 'America/New_York'), 'cost').columns)
      .toHaveLength(23)
    expect(buildUsageChartColumns([], dayHourlyQuery('2026-11-01', 'America/New_York'), 'cost').columns)
      .toHaveLength(25)
  })
})
