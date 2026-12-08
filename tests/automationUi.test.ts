import { ChevronDown, Ticket, Zap } from 'lucide-react'
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  automationSettingsSchema, type AutomationHistoryEntry, type AutomationSettings, type PendingAutoRedeem
} from '../src/shared/automationTypes'
import type { AccountView } from '../src/shared/limitsTypes'
import {
  automationHistoryMatchesAction
} from '../src/renderer/automationPresentation'
import {
  AutomationHistoryRow, AutomationHistoryToolbar, AutomationHistoryView, AutomationRedeemView, AutomationSettingsPage,
  AutomationWakeupView, type AutomationSettingsController
} from '../src/renderer/components/AutomationSettings'
import { CreditReminderView } from '../src/renderer/components/CreditReminderPanel'
import { ProviderMark } from '../src/renderer/components/ProviderMark'
import {
  createCreditReminderWindow, creditReminderMaxHeight, creditReminderWidth
} from '../src/main/creditReminderWindow'

const mocks = vi.hoisted(() => ({ windows: [] as any[], screenOn: vi.fn(), screenOff: vi.fn() }))

vi.mock('electron', () => {
  class FakeBrowserWindow {
    options: any
    handlers = new Map<string, (...args: any[]) => void>()
    bounds: { x: number; y: number; width: number; height: number }
    visible = false
    shownInactive = 0
    hidden = 0
    destroyed = false
    loadUrl: string | undefined
    loadFileArgs: { file: string; options: any } | undefined
    webContents = {
      handlers: new Map<string, (...args: any[]) => void>(),
      setWindowOpenHandler: vi.fn(),
      send: vi.fn(),
      isDestroyed: () => false,
      on(name: string, handler: (...args: any[]) => void) { this.handlers.set(name, handler) }
    }

    constructor(options: any) {
      this.options = options
      this.bounds = { x: 0, y: 0, width: options.width, height: options.height }
      mocks.windows.push(this)
    }

    setBounds(next: typeof this.bounds) { this.bounds = { ...next } }
    getBounds() { return { ...this.bounds } }
    isVisible() { return this.visible }
    showInactive() { this.visible = true; this.shownInactive++ }
    hide() { this.visible = false; this.hidden++ }
    isDestroyed() { return this.destroyed }
    destroy() {
      if (this.destroyed) return
      this.destroyed = true
      this.handlers.get('closed')?.()
    }
    on(name: string, handler: (...args: any[]) => void) { this.handlers.set(name, handler) }
    once(name: string, handler: (...args: any[]) => void) { this.handlers.set(name, handler) }
    loadURL(url: string) { this.loadUrl = url; return Promise.resolve() }
    loadFile(file: string, options: any) { this.loadFileArgs = { file, options }; return Promise.resolve() }
    fire(name: string, ...args: any[]) { this.handlers.get(name)?.(...args) }
  }

  const display = {
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1040 }
  }
  return {
    BrowserWindow: FakeBrowserWindow,
    screen: {
      getPrimaryDisplay: () => display,
      on: mocks.screenOn,
      removeListener: mocks.screenOff
    }
  }
})

function elements(node: ReactNode): ReactElement<any>[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!isValidElement(node)) return []
  const element = node as ReactElement<any>
  const children = [element, ...elements(element.props.children)]
  // Expand hook-free function components (the dialog's chips/strip helpers)
  // so tests can drive their handlers without mounting a DOM.
  if (typeof element.type === 'function') {
    children.push(...elements((element.type as (props: any) => ReactNode)(element.props)))
  }
  return children
}

function inputs(nodes: ReactElement<any>[]) {
  return nodes.filter((node) => node.type === 'input')
}

function buttonByText(nodes: ReactElement<any>[], text: string) {
  return nodes.find((node) => node.type === 'button' && node.props.children === text)
}

const pending: PendingAutoRedeem = {
  accountId: 'codex-account-1',
  accountKey: 'codex:user@example.com',
  displayName: 'user@example.com',
  creditId: 'credit-1',
  expiresAt: '2026-12-03T12:58:00.000Z',
  autoRedeemAt: '2026-12-03T12:53:00.000Z'
}

const accounts: AccountView[] = [
  { id: 'agy-1', provider: 'antigravity', displayName: 'agy@example.com', origin: 'native', enabled: true, hasCredential: true },
  { id: 'codex-1', provider: 'codex', displayName: 'codex@example.com', origin: 'native', enabled: true, hasCredential: true },
  { id: 'codex-2', provider: 'codex', displayName: 'disabled@example.com', origin: 'native', enabled: false, hasCredential: true },
  { id: 'claude-1', provider: 'claude', displayName: 'claude@example.com', origin: 'native', enabled: true, hasCredential: true }
]

const history: AutomationHistoryEntry[] = [{
  id: 'history-1',
  timestamp: '2026-12-03T10:30:00.000Z',
  kind: 'codex_credit_redeem',
  provider: 'codex',
  displayName: 'codex@example.com',
  targetLabel: 'Codex 5-Hour',
  outcome: 'ok'
}]

/** A local wall-clock moment, so the day labels hold in every timezone. */
const at = (year: number, month: number, day: number, hour = 9, minute = 0, second = 0) =>
  new Date(year, month - 1, day, hour, minute, second).toISOString()

const historyNow = new Date(2026, 11, 8, 20, 0).getTime()

function historyEntry(patch: Partial<AutomationHistoryEntry> = {}): AutomationHistoryEntry {
  return { ...history[0], ...patch }
}

function settingsFrom(patch: Record<string, unknown> = {}): AutomationSettings {
  return automationSettingsSchema.parse(patch)
}

type WakeupProps = Parameters<typeof AutomationWakeupView>[0]
type RedeemProps = Parameters<typeof AutomationRedeemView>[0]
type HistoryProps = Parameters<typeof AutomationHistoryView>[0]

function renderWakeup(overrides: Partial<WakeupProps> = {}) {
  const props: WakeupProps = {
    settings: settingsFrom(),
    accounts,
    saving: false,
    onSettings: vi.fn(),
    ...overrides
  }
  return {
    props,
    nodes: elements(AutomationWakeupView(props)),
    html: renderToStaticMarkup(createElement(AutomationWakeupView, props))
  }
}

function renderRedeem(overrides: Partial<RedeemProps> = {}) {
  const props: RedeemProps = {
    settings: settingsFrom({ codexAutoRedeem: { enabled: true } }),
    accounts,
    pendingCredits: [],
    saving: false,
    cancelling: '',
    onSettings: vi.fn(),
    onCancelAutoRedeem: vi.fn(),
    ...overrides
  }
  return {
    props,
    nodes: elements(AutomationRedeemView(props)),
    html: renderToStaticMarkup(createElement(AutomationRedeemView, props))
  }
}

function renderHistory(overrides: Partial<HistoryProps> = {}) {
  const props: HistoryProps = {
    history: [],
    pendingCredits: [],
    cancelling: '',
    clearing: false,
    now: historyNow,
    onCancelAutoRedeem: vi.fn(),
    onClear: vi.fn(),
    ...overrides
  }
  return { props, html: renderToStaticMarkup(createElement(AutomationHistoryView, props)) }
}

function renderToolbar(overrides: Partial<Parameters<typeof AutomationHistoryToolbar>[0]> = {}) {
  const props: Parameters<typeof AutomationHistoryToolbar>[0] = {
    filter: 'all',
    action: 'all',
    confirming: false,
    busy: false,
    triggerRef: { current: null },
    cancelRef: { current: null },
    onFilter: vi.fn(),
    onAction: vi.fn(),
    onClearRequest: vi.fn(),
    onConfirmClear: vi.fn(),
    onCancelClear: vi.fn(),
    ...overrides
  }
  return {
    props,
    nodes: elements(AutomationHistoryToolbar(props)),
    html: renderToStaticMarkup(createElement(AutomationHistoryToolbar, props))
  }
}

function renderRow(entry: AutomationHistoryEntry, expanded = false) {
  const onToggle = vi.fn()
  const props = { entry, expanded, onToggle }
  return {
    onToggle,
    entry,
    nodes: elements(AutomationHistoryRow(props)),
    html: renderToStaticMarkup(createElement(AutomationHistoryRow, props))
  }
}

function controller(overrides: Partial<AutomationSettingsController> = {}): AutomationSettingsController {
  return {
    settings: settingsFrom(),
    pendingCredits: [],
    history: [],
    accounts,
    failed: false,
    accountsFailed: false,
    saving: false,
    cancelling: '',
    clearing: false,
    error: '',
    retry: vi.fn(),
    retryAccounts: vi.fn(),
    applySettings: vi.fn(),
    cancelAutoRedeem: vi.fn(),
    clearHistory: vi.fn(),
    ...overrides
  }
}

function renderPage(section: Parameters<typeof AutomationSettingsPage>[0]['section'], automation: AutomationSettingsController) {
  return renderToStaticMarkup(createElement(AutomationSettingsPage, { section, automation }))
}

describe('credit reminder card', () => {
  it('shows the account, countdown, auto-redeem time and only the cancel action', () => {
    const onCancel = vi.fn()
    const onDismiss = vi.fn()
    const props = {
      credits: [pending], now: Date.parse('2026-12-03T10:00:00.000Z'), loading: false,
      cancelling: '', dismissing: false, error: '', onCancel, onDismiss
    }
    const nodes = elements(CreditReminderView(props))
    const html = renderToStaticMarkup(createElement(CreditReminderView, props))

    expect(html).toContain('Codex 重置券即将过期')
    expect(html).toContain('user@example.com')
    expect(html).toContain('剩余 2小时58分钟')
    expect(html).toMatch(/将于 \d{2}:\d{2} 自动使用（到期前 5 分钟）/)
    expect(nodes.filter((node) => node.type === 'button' && node.props.children === '取消本次')).toHaveLength(1)
    expect(html).not.toContain('立即使用')

    buttonByText(nodes, '取消本次')!.props.onClick()
    expect(onCancel).toHaveBeenCalledWith(pending)
  })

  it('uses the × button only to hide the card, not to cancel the redemption', () => {
    const onCancel = vi.fn()
    const onDismiss = vi.fn()
    const nodes = elements(CreditReminderView({
      credits: [pending], now: Date.parse('2026-12-03T10:00:00.000Z'), loading: false,
      cancelling: '', dismissing: false, error: '', onCancel, onDismiss
    }))
    const close = nodes.find((node) => node.type === 'button' && node.props['aria-label'] === '暂时关闭（不取消自动使用）')!

    expect(close.props.title).toBe('暂时关闭（不取消自动使用）')
    close.props.onClick()
    expect(onDismiss).toHaveBeenCalledTimes(1)
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('shows the actual scheduled time without a five-minute claim for a late reminder', () => {
    const html = renderToStaticMarkup(createElement(CreditReminderView, {
      credits: [{ ...pending, autoRedeemAt: '2026-12-03T12:57:00.000Z' }],
      now: Date.parse('2026-12-03T12:56:00.000Z'), loading: false,
      cancelling: '', dismissing: false, error: '', onCancel: vi.fn(), onDismiss: vi.fn()
    }))
    expect(html).toMatch(/将于 \d{2}:\d{2} 自动使用/)
    expect(html).not.toContain('到期前 5 分钟')
  })

  it('disables the cancel action for the credit that is already submitting', () => {
    const props = {
      credits: [pending], now: Date.parse('2026-12-03T10:00:00.000Z'), loading: false,
      cancelling: `${pending.accountKey}:${pending.creditId}`, dismissing: false, error: '',
      onCancel: vi.fn(), onDismiss: vi.fn()
    }
    const nodes = elements(CreditReminderView(props))
    const cancel = nodes.find((node) => node.type === 'button' && node.props.children === '正在取消…')!
    expect(cancel.props.disabled).toBe(true)
    expect(cancel.props['aria-busy']).toBe(true)
  })
})

describe('automation settings pages', () => {
  it('renders two wakeup provider switches without the old folded explanation', () => {
    const { nodes, html } = renderWakeup({ settings: settingsFrom() })
    const switches = inputs(nodes).filter((node) => node.props.role === 'switch')

    expect(switches).toHaveLength(2)
    expect(switches.map((node) => node.props.checked)).toEqual([false, false])
    expect(html).toContain('Antigravity')
    expect(html).not.toContain('Claude Code')
    expect(html).not.toContain('仅对当前活跃账号生效')
    expect(html).not.toContain('额度重置后发送一条轻量消息刷新计时')
    expect(html).not.toContain('已满额且未消耗的窗口不会触发')
    expect(html).not.toContain('提前提醒')
  })

  it('offers every enabled Antigravity account as a chip without an active-only note', () => {
    const { html } = renderWakeup({
      settings: settingsFrom({ resetWakeup: { providers: { antigravity: true } } })
    })
    expect(html).not.toContain('仅对当前活跃账号生效')
    expect(html).toContain('agy@example.com')
  })

  it('associates each wakeup switch with a clickable native label', () => {
    const { nodes } = renderWakeup()
    for (const provider of ['antigravity', 'codex']) {
      const input = inputs(nodes).find((node) => node.props.id === `automation-wakeup-switch-${provider}`)!
      const label = nodes.find((node) => node.type === 'label' && node.props.htmlFor === `automation-wakeup-switch-${provider}`)!
      expect(input.props.role).toBe('switch')
      expect(input.props['aria-labelledby']).toBe(`automation-wakeup-${provider}`)
      expect(label.props.id).toBe(`automation-wakeup-${provider}`)
    }
  })

  it('nests enabled-account chips under an active provider and skips disabled accounts', () => {    const onSettings = vi.fn()
    const { nodes, html } = renderWakeup({
      settings: settingsFrom({ resetWakeup: { providers: { codex: true } } }),
      onSettings
    })
    const chips = inputs(nodes).filter((node) => node.props.type === 'checkbox' && !node.props.role)

    expect(chips).toHaveLength(1)
    expect(chips[0].props.checked).toBe(true)
    const legend = nodes.find((node) => node.type === 'legend')!
    expect(legend.props.className).toBe('sr-only')
    expect(legend.props.children).toBe('参与账号')
    expect(html).toContain('<legend class="sr-only">参与账号</legend>')
    expect(html).toContain('codex@example.com')
    expect(html).not.toContain('disabled@example.com')
    expect(html).not.toContain('agy@example.com')

    chips[0].props.onChange({ currentTarget: { checked: false } })
    expect((onSettings.mock.calls[0][0] as AutomationSettings).resetWakeup.excludedAccountIds).toContain('codex-1')
  })

  it('shows the empty account hint for an active provider with no enabled accounts', () => {
    const { html } = renderWakeup({
      settings: settingsFrom({ resetWakeup: { providers: { antigravity: true } } }),
      accounts: []
    })
    expect(html).toContain('暂无已启用账号')
  })

  it('persists a provider switch change immediately', () => {
    const onSettings = vi.fn()
    const { nodes } = renderWakeup({ onSettings })
    const antigravity = inputs(nodes).find((node) => node.props['aria-labelledby'] === 'automation-wakeup-antigravity')!

    antigravity.props.onChange({ currentTarget: { checked: true } })
    expect(onSettings).toHaveBeenCalledTimes(1)
    expect((onSettings.mock.calls[0][0] as AutomationSettings).resetWakeup.providers.antigravity).toBe(true)
  })

  it('keeps the pending redeem strip visible even when auto-redeem is off', () => {
    const onCancelAutoRedeem = vi.fn()
    const { nodes, html } = renderRedeem({
      settings: settingsFrom({ codexAutoRedeem: { enabled: false } }),
      pendingCredits: [pending],
      onCancelAutoRedeem
    })
    const switches = inputs(nodes).filter((node) => node.props.role === 'switch')

    expect(switches).toHaveLength(1)
    expect(switches[0].props.checked).toBe(false)
    expect(html).toContain('Codex 自动重置')
    expect(html).toContain('待自动使用')
    expect(html).not.toContain('提前提醒')

    buttonByText(nodes, '取消本次')!.props.onClick()
    expect(onCancelAutoRedeem).toHaveBeenCalledWith(pending)
  })

  it('shows six lead times, Codex account chips and the master switch when enabled', () => {
    const onSettings = vi.fn()
    const { nodes, html } = renderRedeem({ onSettings })

    expect(html).toContain('提前提醒')
    for (const label of ['无', '30 分钟', '1 小时', '3 小时', '5 小时', '1 天']) expect(html).toContain(label)
    expect(html).toContain('重置券到期前 5 分钟自动使用')
    expect(html).not.toContain('到期前 5 分钟自动使用，期间可随时取消')
    const legend = nodes.find((node) => node.type === 'legend' && node.props.children === '参与账号')!
    expect(legend.props.className).toBe('sr-only')
    expect(html).toContain('codex@example.com')
    expect(html).not.toContain('disabled@example.com')

    const radios = inputs(nodes).filter((node) => node.props.type === 'radio')
    expect(radios).toHaveLength(6)
    expect(radios.filter((node) => node.props.checked).map((node) => node.props.value)).toEqual([180])

    const lead = inputs(nodes).find((node) => node.props.type === 'radio' && node.props.value === 60)!
    lead.props.onChange()
    expect((onSettings.mock.calls[0][0] as AutomationSettings).codexAutoRedeem.leadMinutes).toBe(60)

    const chips = inputs(nodes).filter((node) => node.props.type === 'checkbox' && !node.props.role)
    expect(chips).toHaveLength(1)
    chips[0].props.onChange({ currentTarget: { checked: false } })
    expect((onSettings.mock.calls[1][0] as AutomationSettings).codexAutoRedeem.excludedAccountIds).toContain('codex-1')

    const master = inputs(nodes).find((node) => node.props.role === 'switch')!
    master.props.onChange({ currentTarget: { checked: false } })
    expect((onSettings.mock.calls[2][0] as AutomationSettings).codexAutoRedeem.enabled).toBe(false)
  })

  it('offers a quiet no-reminder lead option and saves it like any other', () => {
    const onSettings = vi.fn()
    const { nodes, html } = renderRedeem({ onSettings })
    const radios = inputs(nodes).filter((node) => node.props.type === 'radio')

    expect(html).toContain('无')
    expect(radios).toHaveLength(6)
    expect(radios.filter((node) => node.props.checked).map((node) => node.props.value)).toEqual([180])

    radios.find((node) => node.props.value === 0)!.props.onChange()
    expect((onSettings.mock.calls[0][0] as AutomationSettings).codexAutoRedeem.leadMinutes).toBe(0)

    const stored = renderRedeem({
      settings: settingsFrom({ codexAutoRedeem: { enabled: true, leadMinutes: 0 } })
    })
    const selected = inputs(stored.nodes).filter((node) => node.props.type === 'radio' && node.props.checked)
    expect(selected.map((node) => node.props.value)).toEqual([0])
  })

  it('lists every stored run under day headers and keeps the pending strip on top', () => {
    const many: AutomationHistoryEntry[] = Array.from({ length: 120 }, (_, index) =>
      historyEntry({ id: `history-${index}`, timestamp: at(2026, 12, 8, 10, 0, index % 60) }))
    const { html } = renderHistory({ history: many, pendingCredits: [pending] })

    expect(html.match(/automation-history-row-main/g) ?? []).toHaveLength(120)
    expect(html).toContain('今天')
    expect(html).not.toContain('automation-history-count')
    expect(html).toContain('automation-pending-account')
    expect(html.indexOf('待自动使用')).toBeLessThan(html.indexOf('automation-history-row-main'))
    expect(renderHistory({ history: [] }).html).toContain('暂无执行记录')
  })

  it('heads each day newest first with icon-only toggles and no per-day count', () => {
    const entries = [
      historyEntry({ id: 'a', timestamp: at(2026, 12, 8, 19, 0) }),
      historyEntry({ id: 'b', timestamp: at(2026, 12, 8, 18, 0), outcome: 'failed', detail: '登录已失效' }),
      historyEntry({ id: 'c', timestamp: at(2026, 12, 7, 12, 0) })
    ]
    const { html } = renderHistory({ history: entries })

    expect(html).not.toContain('automation-history-count')
    expect(html.indexOf('今天')).toBeLessThan(html.indexOf('昨天'))
    const toggles = html.match(/<button type="button" class="automation-history-group-toggle"[^>]*>.*?<\/button>/g) ?? []
    expect(toggles).toHaveLength(2)
    expect(toggles[0]).toContain('aria-label="收起今天的执行记录"')
    expect(toggles[1]).toContain('aria-label="收起昨天的执行记录"')
    for (const toggle of toggles) {
      expect(toggle).toContain('aria-expanded="true"')
      expect(toggle).toContain('lucide-chevron-down')
      expect(toggle).toContain('aria-hidden="true"')
      expect(toggle).toMatch(/^<button[^>]*><svg\b[^>]*>.*<\/svg><\/button>$/)
    }
  })

  it('renders four quiet cells: window in column 3, pure status dot and chevron in column 4', () => {
    const cases = [
      ['codex', 'codex_credit_redeem', 'ok', '自动重置', 'ok', '成功'],
      ['codex', 'codex_credit_remind', 'ok', '到期提醒', 'reminded', '已提醒'],
      ['antigravity', 'wakeup', 'failed', 'Gemini · Weekly', 'failed', '失败'],
      ['claude', 'wakeup', 'skipped', 'Claude · Weekly', 'skipped', '已跳过'],
      ['codex', 'codex_credit_cancel', 'cancelled', '自动重置', 'cancelled', '已取消']
    ] as const
    for (const [provider, kind, outcome, windowLabel, status, ariaLabel] of cases) {
      const entry = historyEntry({
        provider, kind, outcome, windowLabel, detail: '登录已失效', durationMs: 18_400,
        displayName: `fixture-${provider}@example.com`
      })
      const { nodes, html, onToggle } = renderRow(entry)
      const main = nodes.find((node) => node.props.className === 'automation-history-row-main')!

      expect(main.type).toBe('button')
      expect(main.props['aria-expanded']).toBe(false)
      const cells = main.props.children
      expect(cells.map((cell: ReactElement) => cell.type)).toEqual(['time', 'span', 'span', 'span'])
      const [mark, name] = cells[1].props.children
      expect(mark.type).toBe(ProviderMark)
      expect(mark.props).toMatchObject({ provider, className: 'size-3.5 shrink-0' })
      expect(cells[1].props.title).toBe(entry.displayName)
      expect(name.props).toMatchObject({ className: 'automation-account-name', children: entry.displayName })
      const actionLabel = cells[2].props.children
      const [actionIcon, windowLabelSpan] = actionLabel.props.children
      expect(actionLabel.props.className).toBe('automation-history-label')
      expect(actionIcon.type).toBe(kind === 'wakeup' ? Zap : Ticket)
      expect(actionIcon.props).toMatchObject({ size: 12, strokeWidth: 1.6, 'aria-hidden': 'true' })
      expect(windowLabelSpan.props).toMatchObject({ className: 'automation-history-window', children: windowLabel })
      expect(cells[3].props).toMatchObject({ className: 'automation-status', 'data-outcome': status, 'aria-label': ariaLabel })
      expect(cells[3].props.children[0].props).toMatchObject({ className: 'automation-status-dot', 'aria-hidden': 'true' })
      expect(cells[3].props.children[1].type).toBe(ChevronDown)
      expect(html).toContain(`>${windowLabel}<`)
      expect(html).not.toContain('automation-history-detail')
      expect(html).not.toContain('登录已失效')
      expect(html).not.toContain('18.4s')
      expect(html).not.toContain('>成功<')
      expect(html).not.toContain('>失败<')

      main.props.onClick()
      expect(onToggle).toHaveBeenCalledWith(entry.id)
    }
  })

  it('keeps retry tag inline while tucking failure reason and duration into the expanded detail', () => {
    const failed = renderRow(historyEntry({ outcome: 'failed', detail: '发送消息超时', windowLabel: 'Gemini · Weekly' })).html
    expect(failed).toContain('automation-status-dot')
    expect(failed).not.toContain('发送消息超时')

    const done = renderRow(historyEntry({ outcome: 'ok', durationMs: 18_400, windowLabel: 'Gemini · Weekly' })).html
    expect(done).toContain('automation-status-dot')
    expect(done).not.toContain('18.4s')

    expect(renderRow(historyEntry({ kind: 'wakeup', trigger: 'retry' })).html).toContain('· 重试')
  })

  it('expands in place into label/value facts and skips the fields without a value', () => {
    const failed = historyEntry({
      kind: 'wakeup', provider: 'antigravity', outcome: 'failed', detail: '登录已失效', windowLabel: 'Gemini · 5h',
      trigger: 'retry', model: 'gemini-3-pro', durationMs: 18_400, failureCount: 2,
      nextRetryAt: at(2026, 12, 8, 19, 0), timestamp: at(2026, 12, 8, 19, 4, 5)
    })
    const { nodes, html } = renderRow(failed, true)
    const main = nodes.find((node) => node.props.className === 'automation-history-row-main')!

    expect(main.props['aria-expanded']).toBe(true)
    expect(html).toContain('automation-history-detail')
    expect(html).toContain('data-failed="true"')
    expect(html).toContain('自动唤醒 · 重试')
    expect(html).toContain('gemini-3-pro')
    expect(html).toContain('18.4 秒')
    expect(html).toContain('登录已失效（连续失败 2 次，19:00 后恢复）')
    expect(html).toContain('2026-12-08 19:04:05')
    for (const label of ['动作', '模型', '耗时', '说明', '时间']) expect(html).toContain(`<dt>${label}</dt>`)
    expect(html).not.toContain('<dd>无</dd>')

    const bare = renderRow(historyEntry({ outcome: 'ok' }), true).html
    expect(bare).toContain('<dt>动作</dt>')
    expect(bare).not.toContain('<dt>模型</dt>')
    expect(bare).not.toContain('<dt>耗时</dt>')
    expect(bare).not.toContain('<dt>说明</dt>')
  })

  it('offers three status filters, an icon-labeled action menu, and a quiet clear action', () => {
    const { props, nodes, html } = renderToolbar()
    const filters = nodes.filter((node) => node.type === 'button' && node.props['aria-pressed'] !== undefined)
    expect(filters.map((node) => node.props.children)).toEqual(['全部', '成功', '失败'])
    expect(filters.map((node) => node.props['aria-pressed'])).toEqual([true, false, false])
    expect(html).toContain('class="segmented"')
    filters[2].props.onClick()
    expect(props.onFilter).toHaveBeenCalledWith('failed')

    const actionTrigger = nodes.find((node) => node.props.className === 'automation-history-action-trigger')!
    expect(actionTrigger.props['aria-label']).toBe('按动作筛选')
    expect(actionTrigger.props['aria-haspopup']).toBe('menu')
    expect(actionTrigger.props.command).toBe('toggle-popover')
    expect(html).toContain('全部动作')
    expect(html).toContain('自动重置')
    expect(html).toContain('Weekly')
    expect(html).toContain('Gemini · Weekly')
    expect(html).toContain('Claude &amp; GPT · Weekly')

    const items = nodes.filter((node) => node.type === 'button' && node.props.role === 'menuitemradio')
    expect(items).toHaveLength(5)
    expect(items.map((node) => node.props['aria-checked'])).toEqual([true, false, false, false, false])
    const itemProviders = items.map((item) => elements(item.props.children).find((child) => child.type === ProviderMark)?.props.provider)
    expect(itemProviders).toEqual([undefined, 'codex', 'codex', 'antigravity', 'antigravity'])
    items[3].props.onClick()
    expect(props.onAction).toHaveBeenCalledWith('antigravity-gemini')

    const selected = renderToolbar({ action: 'codex-weekly' })
    const selectedTrigger = selected.nodes.find((node) => node.props.className === 'automation-history-action-trigger')!
    expect(selectedTrigger.props['data-active']).toBe(true)
    expect(elements(selectedTrigger.props.children).find((child) => child.type === ProviderMark)?.props.provider).toBe('codex')

    const clear = nodes.find((node) => node.type === 'button' && node.props.children === '清空')!
    clear.props.onClick()
    expect(props.onClearRequest).toHaveBeenCalledOnce()
    expect(html).not.toContain('确认清空')
  })

  it('matches every concrete action category cleanly', () => {
    const redeem = historyEntry({ kind: 'codex_credit_redeem', provider: 'codex', windowLabel: '自动重置' })
    const remind = historyEntry({ kind: 'codex_credit_remind', provider: 'codex', windowLabel: '自动重置' })
    const codexWeekly = historyEntry({ kind: 'wakeup', provider: 'codex', windowLabel: 'Weekly' })
    const geminiWeekly = historyEntry({ kind: 'wakeup', provider: 'antigravity', windowLabel: 'Gemini · Weekly' })
    const claudeGptWeekly = historyEntry({ kind: 'wakeup', provider: 'antigravity', windowLabel: 'Claude & GPT · Weekly' })
    const all = [redeem, remind, codexWeekly, geminiWeekly, claudeGptWeekly]

    expect(all.filter((entry) => automationHistoryMatchesAction(entry, 'all'))).toHaveLength(5)
    expect(all.filter((entry) => automationHistoryMatchesAction(entry, 'codex-redeem'))).toEqual([redeem, remind])
    expect(all.filter((entry) => automationHistoryMatchesAction(entry, 'codex-weekly'))).toEqual([codexWeekly])
    expect(all.filter((entry) => automationHistoryMatchesAction(entry, 'antigravity-gemini'))).toEqual([geminiWeekly])
    expect(all.filter((entry) => automationHistoryMatchesAction(entry, 'antigravity-claude-gpt'))).toEqual([claudeGptWeekly])
  })

  it('swaps the clear action for a danger confirm plus cancel', () => {
    const { props, nodes, html } = renderToolbar({ confirming: true })
    expect(html).toContain('确认清空')
    expect(nodes.find((node) => node.type === 'button' && node.props.children === '清空')).toBeUndefined()

    const confirm = nodes.find((node) => node.type === 'button' && node.props.children === '确认清空')!
    expect(confirm.props['data-tone']).toBe('danger')
    confirm.props.onClick()
    expect(props.onConfirmClear).toHaveBeenCalledOnce()

    const cancel = nodes.find((node) => node.type === 'button' && node.props.children === '取消')!
    cancel.props.onClick()
    expect(props.onCancelClear).toHaveBeenCalledOnce()
  })

  it('keeps the history page free of save, account and clear error copy', () => {
    const error = '无法保存自动化设置，请重试。'
    const accountsError = '无法读取账号列表，账号排除项可能不完整。'
    const page = renderPage('automation-history', controller({ history, error, accountsFailed: true }))
    expect(page).not.toContain(error)
    expect(page).not.toContain(accountsError)
    expect(renderPage('automation-wakeup', controller({ error, accountsFailed: true }))).toContain(error)
    expect(renderPage('automation-wakeup', controller({ error, accountsFailed: true }))).toContain(accountsError)
  })

  it('exposes pending credits while loading and routes every automation section', () => {
    const loading = controller({ settings: null, pendingCredits: [pending] })
    expect(loading.pendingCredits).toEqual([pending])
    expect(renderPage('automation-redeem', loading)).toContain('正在读取自动化设置')

    expect(renderPage('automation-wakeup', controller())).toContain('Antigravity')
    expect(renderPage('automation-redeem', controller())).toContain('Codex 自动重置')
    expect(renderPage('automation-history', controller())).toContain('暂无执行记录')
    expect(renderPage('automation-history', controller())).not.toContain('预览示例')

    const failed = renderPage('automation-wakeup', controller({ settings: null, failed: true }))
    expect(failed).toContain('无法读取自动化设置')
    expect(failed).toContain('重试')
    expect(failed).not.toContain('预览示例')
  })
})

describe('credit reminder window', () => {
  beforeEach(() => {
    mocks.windows.length = 0
    mocks.screenOn.mockClear()
    mocks.screenOff.mockClear()
    ;(globalThis as any).__dirname = process.cwd()
  })

  it('creates a sandboxed frameless card that shows without focus and never hides on blur', async () => {
    const controller = createCreditReminderWindow({ iconPath: 'icon.png', rendererUrl: 'http://localhost/' })
    controller.show()
    const window = mocks.windows.at(-1)!

    expect(window.options).toMatchObject({
      width: creditReminderWidth, frame: false, resizable: false, skipTaskbar: true, alwaysOnTop: true,
      show: false, paintWhenInitiallyHidden: false, backgroundColor: '#111111', roundedCorners: true
    })
    expect(window.options.webPreferences).toMatchObject({
      sandbox: true, contextIsolation: true, nodeIntegration: false
    })
    expect(window.loadUrl).toBe('http://localhost/?view=reminder')
    expect(window.shownInactive).toBe(0)

    await Promise.resolve()
    expect(window.shownInactive).toBe(1)
    expect(window.handlers.has('blur')).toBe(false)
  })

  it('loads the packaged reminder view through the query parameter', () => {
    const controller = createCreditReminderWindow({ iconPath: 'icon.png' })
    controller.show()
    const window = mocks.windows.at(-1)!

    expect(window.loadUrl).toBeUndefined()
    expect(window.loadFileArgs!.file).toMatch(/renderer[\\/]index\.html$/)
    expect(window.loadFileArgs!.options).toEqual({ query: { view: 'reminder' } })
  })

  it('anchors to the primary work area corner and follows the tray-style resize contract', async () => {
    const controller = createCreditReminderWindow({ iconPath: 'icon.png', rendererUrl: 'http://localhost/' })
    controller.show()
    const window = mocks.windows.at(-1)!
    await Promise.resolve()

    expect(window.bounds).toEqual({
      x: 1920 - creditReminderWidth - 12, y: 1040 - 236 - 12, width: creditReminderWidth, height: 236
    })

    controller.resize(180)
    expect(window.bounds).toEqual({
      x: 1920 - creditReminderWidth - 12, y: 1040 - 180 - 12, width: creditReminderWidth, height: 180
    })

    controller.resize(-1)
    controller.resize(Number.NaN)
    expect(window.bounds.height).toBe(180)

    controller.resize(9999)
    expect(window.bounds.height).toBe(creditReminderMaxHeight)
    expect(window.bounds.y).toBe(1040 - creditReminderMaxHeight - 12)
  })

  it('hides without destroying immediately, reuses the renderer, and tears everything down on quit', async () => {
    const controller = createCreditReminderWindow({ iconPath: 'icon.png', rendererUrl: 'http://localhost/' })
    controller.show()
    const window = mocks.windows.at(-1)!
    await Promise.resolve()

    controller.hide()
    expect(window.hidden).toBe(1)
    controller.show()
    expect(mocks.windows).toHaveLength(1)
    expect(window.shownInactive).toBe(2)

    controller.destroy()
    expect(window.destroyed).toBe(true)
    expect(controller.getWindow()).toBeUndefined()
    expect(mocks.screenOff).toHaveBeenCalledWith('display-metrics-changed', expect.any(Function))
    expect(mocks.screenOff).toHaveBeenCalledWith('display-added', expect.any(Function))
    expect(mocks.screenOff).toHaveBeenCalledWith('display-removed', expect.any(Function))
  })
})
