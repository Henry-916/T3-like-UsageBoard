import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { AppModals, type AppModal } from '../src/renderer/AppModals'
import { PriceOverridesDialog } from '../src/renderer/components/PriceOverridesDialog'
import { SettingsDialog } from '../src/renderer/components/SettingsDialog'
import { UsageModelDialog } from '../src/renderer/components/UsageModelDialog'
import { UsagePeriodDialog } from '../src/renderer/components/UsagePeriodDialog'
import { EMPTY_TOTALS, type AppPreferencesSnapshot, type UsageSummary } from '../src/shared/types'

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
const costDisplay = { currency: 'CNY', usdToCny: 7.4 } as const
const appPreferences: AppPreferencesSnapshot = {
  currency: 'CNY', launchAtLogin: false, startToTray: true, customUsdToCnyRate: 7.4,
  exchangeRate: { source: 'fallback', usdToCny: 7.25, fetchedAt: null }
}

function render(modal: AppModal | null, onModal = vi.fn(), reprice = vi.fn().mockResolvedValue(undefined)) {
  const onSaveAppPreferences = vi.fn(async () => {})
  const onRefreshExchangeRate = vi.fn(async () => {})
  const nodes = elements(AppModals({
    modal, onModal, summary, query, metric: 'cost', hiddenProviders: new Set(),
    costDisplay, appPreferences, onSaveAppPreferences, onRefreshExchangeRate,
    seenModels: [], unpricedModels: new Set(), windowModelTokens: new Map(),
    refreshPeriod: vi.fn().mockResolvedValue(undefined),
    refreshProvider: vi.fn().mockResolvedValue(undefined), reprice,
    onAccountsChanged: vi.fn(),
    updates: { state: null, disabled: false, feedback: null, dismissFeedback: vi.fn(), run: vi.fn(async () => {}) }
  }))
  return { nodes, onModal, reprice, onSaveAppPreferences, onRefreshExchangeRate }
}

describe('app modal stack', () => {
  it('opens a model from the period with its period context', () => {
    const { nodes, onModal } = render({ kind: 'period', period })
    const dialog = byType(nodes, UsagePeriodDialog)!
    expect(dialog.props.active).toBe(true)
    dialog.props.onClose()
    expect(onModal).toHaveBeenLastCalledWith(null)
    dialog.props.onSelectModel(model)
    expect(onModal).toHaveBeenCalledWith({ kind: 'model', model, fromPeriod: period })
  })

  it('keeps the period underneath its model and returns to it on close', () => {
    const scopedModel = { kind: 'model' as const, model, fromPeriod: period }
    const { nodes, onModal } = render(scopedModel)
    const dialog = byType(nodes, UsageModelDialog)!
    expect(nodes[1]!.type).toBe(UsagePeriodDialog)
    expect(nodes[2]!.type).toBe(UsageModelDialog)
    expect(byType(nodes, UsagePeriodDialog)!.props).toMatchObject({ period, active: false, costDisplay })
    expect(dialog.props).toMatchObject({ period, active: true, stacked: true, costDisplay })
    dialog.props.onClose()
    expect(onModal).toHaveBeenLastCalledWith({ kind: 'period', period })
    dialog.props.onPrice()
    expect(onModal).toHaveBeenLastCalledWith({ kind: 'prices', model: 'gpt-5', returnTo: scopedModel })
  })

  it('closes a model opened directly from the main table', () => {
    const { nodes, onModal } = render({ kind: 'model', model })
    const dialog = byType(nodes, UsageModelDialog)!
    expect(dialog.props).toMatchObject({ active: true, stacked: false })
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

  it.each([undefined, period])('keeps the model underneath prices and restores it on close or save (%j)', async (fromPeriod) => {
    const scopedModel = { kind: 'model' as const, model, ...(fromPeriod ? { fromPeriod } : {}) }
    const order: string[] = []
    const onModal = vi.fn(() => { order.push('modal') })
    const reprice = vi.fn(async () => { order.push('reprice') })
    const { nodes } = render({ kind: 'prices', model: 'gpt-5', returnTo: scopedModel }, onModal, reprice)
    const dialog = byType(nodes, PriceOverridesDialog)!

    expect(nodes.slice(1).map(({ type }) => type)).toEqual([
      ...(fromPeriod ? [UsagePeriodDialog] : []), UsageModelDialog, PriceOverridesDialog
    ])
    if (fromPeriod) {
      expect(byType(nodes, UsagePeriodDialog)!.props).toMatchObject({ period: fromPeriod, active: false })
    }
    expect(byType(nodes, UsageModelDialog)!.props).toMatchObject({
      model, period: fromPeriod, active: false, stacked: !!fromPeriod
    })
    expect(dialog.props.stacked).toBe(true)
    dialog.props.onClose()
    expect(onModal).toHaveBeenLastCalledWith(scopedModel)

    order.length = 0
    await dialog.props.onSaved()
    expect(order).toEqual(['reprice', 'modal'])
    expect(onModal).toHaveBeenLastCalledWith(scopedModel)
  })

  it.each(['accounts', 'about', 'prices'] as const)('opens settings at %s and changes its section in place', (section) => {
    const { nodes, onModal, reprice } = render({ kind: 'settings', section })
    const dialog = byType(nodes, SettingsDialog)!
    expect(dialog.props).toMatchObject({ section, reprice })
    expect(byType(nodes, PriceOverridesDialog)).toBeUndefined()
    dialog.props.onSectionChange('automation-history')
    expect(onModal).toHaveBeenLastCalledWith({ kind: 'settings', section: 'automation-history' })
    dialog.props.onClose()
    expect(onModal).toHaveBeenLastCalledWith(null)
  })

  it('wires the shared preferences snapshot and actions into settings', () => {
    const { nodes, onSaveAppPreferences, onRefreshExchangeRate } = render({ kind: 'settings', section: 'preferences' })
    expect(byType(nodes, SettingsDialog)!.props).toMatchObject({
      section: 'preferences', appPreferences, onSaveAppPreferences, onRefreshExchangeRate
    })
  })
})
