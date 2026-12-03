import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { AppModals, type AppModal } from '../src/renderer/AppModals'
import { PriceOverridesDialog } from '../src/renderer/components/PriceOverridesDialog'
import { UsageModelDialog } from '../src/renderer/components/UsageModelDialog'
import { UsagePeriodDialog } from '../src/renderer/components/UsagePeriodDialog'
import { EMPTY_TOTALS, type UsageSummary } from '../src/shared/types'

vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useRef: <T,>(current: T) => ({ current })
}))

function elements(node: ReactNode): ReactElement<any>[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!isValidElement(node)) return []
  const element = node as ReactElement<any>
  return [element, ...elements(element.props.children)]
}

function byType(nodes: ReactElement<any>[], type: unknown) {
  return nodes.find((node) => node.type === type)
}

const period = { kind: 'hour' as const, hourStart: '2026-11-28T06:53:00.000Z' }
const model = { provider: 'codex' as const, model: 'gpt-5' }
const summary: UsageSummary = {
  readAt: '2026-11-28T08:00:00.000Z', timeZone: 'Asia/Shanghai',
  sinceDay: '2026-11-28', untilDay: '2026-11-28', scanDurationMs: 1,
  buckets: [{
    day: '2026-11-28', hourStart: period.hourStart, provider: 'codex', model: 'gpt-5',
    costUsd: 1, cacheSavingsUsd: 0, costSource: 'modelPriced',
    totals: { ...EMPTY_TOTALS, uncachedInputTokens: 10 }, unpricedRecords: 0, records: 1, sessions: 1,
    categoryCostUsd: { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 }
  }],
  modelPrices: {}, pricing: { status: 'fresh', source: 'test', fetchedAt: null, knownModels: 1 },
  sources: [{ provider: 'codex', status: 'ok', distinctSessions: 1, scannedFiles: 0, skippedFiles: 0 }]
}
const query = { sinceDay: '2026-11-28', untilDay: '2026-11-28', timeZone: 'Asia/Shanghai', resolution: 'hour' as const }

function render(modal: AppModal | null, onModal = vi.fn(), reprice = vi.fn().mockResolvedValue(undefined)) {
  const nodes = elements(AppModals({
    modal, onModal, summary, query, metric: 'cost', hiddenProviders: new Set(),
    seenModels: [], unpricedModels: new Set(), windowModelTokens: new Map(),
    refreshPeriod: vi.fn().mockResolvedValue(undefined),
    refreshProvider: vi.fn().mockResolvedValue(undefined), reprice
  }))
  return { nodes, onModal, reprice }
}

describe('app modal stack', () => {
  it('opens a model from the period with its period context', () => {
    const { nodes, onModal } = render({ kind: 'period', period })
    expect(byType(nodes, UsagePeriodDialog)!.props.active).toBe(true)
    byType(nodes, UsagePeriodDialog)!.props.onSelectModel(model)
    expect(onModal).toHaveBeenCalledWith({ kind: 'model', model, fromPeriod: period })
  })

  it('keeps the period underneath its model and distinguishes back from close', () => {
    const scopedModel = { kind: 'model' as const, model, fromPeriod: period }
    const { nodes, onModal } = render(scopedModel)
    const dialog = byType(nodes, UsageModelDialog)!
    expect(nodes[1]!.type).toBe(UsagePeriodDialog)
    expect(nodes[2]!.type).toBe(UsageModelDialog)
    expect(byType(nodes, UsagePeriodDialog)!.props).toMatchObject({ period, active: false })
    expect(dialog.props).toMatchObject({ period, active: true })
    dialog.props.onBack()
    expect(onModal).toHaveBeenLastCalledWith({ kind: 'period', period })
    dialog.props.onClose()
    expect(onModal).toHaveBeenLastCalledWith(null)
    dialog.props.onPrice()
    expect(onModal).toHaveBeenLastCalledWith({ kind: 'prices', model: 'gpt-5', returnTo: scopedModel })
  })

  it('closes a model opened directly from the main table', () => {
    const { nodes, onModal } = render({ kind: 'model', model })
    const dialog = byType(nodes, UsageModelDialog)!
    expect(dialog.props.onBack).toBeUndefined()
    expect(byType(nodes, UsagePeriodDialog)).toBeUndefined()
    dialog.props.onClose()
    expect(onModal).toHaveBeenCalledWith(null)
    dialog.props.onPrice()
    expect(onModal).toHaveBeenLastCalledWith({ kind: 'prices', model: 'gpt-5', returnTo: { kind: 'model', model } })
  })

  it.each([undefined, period])('switches models in place without losing period context (%j)', (fromPeriod) => {
    const scopedModel = { kind: 'model' as const, model, ...(fromPeriod ? { fromPeriod } : {}) }
    const next = { provider: 'claude', model: 'claude-sonnet' }
    const { nodes, onModal } = render(scopedModel)
    byType(nodes, UsageModelDialog)!.props.onSelectModel(next)
    expect(onModal).toHaveBeenCalledWith({ ...scopedModel, model: next })
  })

  it('keeps period and model underneath prices; back and save restore the model, X clears the stack', async () => {
    const scopedModel = { kind: 'model' as const, model, fromPeriod: period }
    const order: string[] = []
    const onModal = vi.fn(() => { order.push('modal') })
    const reprice = vi.fn(async () => { order.push('reprice') })
    const { nodes } = render({ kind: 'prices', model: 'gpt-5', returnTo: scopedModel }, onModal, reprice)
    const dialog = byType(nodes, PriceOverridesDialog)!

    expect(nodes.slice(1).map(({ type }) => type)).toEqual([UsagePeriodDialog, UsageModelDialog, PriceOverridesDialog])
    expect(byType(nodes, UsagePeriodDialog)!.props).toMatchObject({ period, active: false })
    expect(byType(nodes, UsageModelDialog)!.props).toMatchObject({ model, period, active: false })
    dialog.props.onBack()
    expect(onModal).toHaveBeenLastCalledWith(scopedModel)
    const nativeCloseOrder: string[] = []
    nodes[0]!.props.ref.current = {
      querySelectorAll: () => ['period', 'model', 'prices'].map((name) => ({
        close: () => nativeCloseOrder.push(name)
      }))
    }
    dialog.props.onClose()
    expect(onModal).toHaveBeenLastCalledWith(null)
    expect(nativeCloseOrder).toEqual(['prices', 'model', 'period'])

    order.length = 0
    await dialog.props.onSaved()
    expect(order).toEqual(['reprice', 'modal'])
    expect(onModal).toHaveBeenLastCalledWith(scopedModel)
  })

  it('returns to the main view after saving prices opened from the top bar', async () => {
    const order: string[] = []
    const onModal = vi.fn(() => { order.push('modal') })
    const reprice = vi.fn(async () => { order.push('reprice') })
    const { nodes } = render({ kind: 'prices' }, onModal, reprice)
    const dialog = byType(nodes, PriceOverridesDialog)!
    expect(dialog.props.onBack).toBeUndefined()
    expect(nodes.slice(1).map(({ type }) => type)).toEqual([PriceOverridesDialog])

    dialog.props.onClose()
    expect(onModal).toHaveBeenCalledWith(null)

    order.length = 0
    await dialog.props.onSaved()
    expect(order).toEqual(['reprice', 'modal'])
    expect(onModal).toHaveBeenLastCalledWith(null)
  })
})
