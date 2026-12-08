import { readFileSync } from 'node:fs'
import { Ticket, Zap } from 'lucide-react'
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  automationSettingsSchema, type AutomationHistoryEntry, type AutomationSettings, type PendingAutoRedeem
} from '../src/shared/automationTypes'
import type { AccountView } from '../src/shared/limitsTypes'
import {
  AutomationHistoryView, AutomationRedeemView, AutomationSettingsPage, AutomationWakeupView,
  type AutomationSettingsController
} from '../src/renderer/components/AutomationSettings'
import {
  cancelExampleCredit, exampleAutomationFeed
} from '../src/renderer/components/AutomationHistoryPreview'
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
    onCancelAutoRedeem: vi.fn(),
    ...overrides
  }
  return {
    props,
    nodes: elements(AutomationHistoryView(props)),
    html: renderToStaticMarkup(createElement(AutomationHistoryView, props))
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
    error: '',
    retry: vi.fn(),
    retryAccounts: vi.fn(),
    applySettings: vi.fn(),
    cancelAutoRedeem: vi.fn(),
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

  it('renders up to 20 history rows with action and outcome labels, or an empty state', () => {
    const many: AutomationHistoryEntry[] = Array.from({ length: 22 }, (_, index) => ({
      ...history[0], id: `history-${index}`, timestamp: `2026-12-03T10:${String(index).padStart(2, '0')}:00.000Z`
    }))
    const { nodes, html } = renderHistory({ history: many })

    expect(html).toContain('自动重置')
    expect(html).toContain('成功')
    expect(html).toMatch(/\d{2}-\d{2} \d{2}:\d{2}/)
    expect(nodes.filter((node) => node.props.className === 'automation-status')).toHaveLength(20)
    expect(html).not.toContain('最近执行记录')

    const empty = renderHistory({ history: [] }).html
    expect(empty).toContain('暂无执行记录')
  })

  it('renders four cells per history row with the matching provider mark and plain outcome text', () => {
    const cases = [
      ['codex', 'codex_credit_redeem', 'ok', '自动重置', 'ok', '成功'],
      ['codex', 'codex_credit_remind', 'ok', '自动重置', 'reminded', '已提醒'],
      ['antigravity', 'wakeup', 'failed', '自动唤醒', 'failed', '失败'],
      ['claude', 'wakeup', 'failed', '自动唤醒', 'failed', '失败'],
      ['codex', 'codex_credit_remind', 'skipped', '自动重置', 'skipped', '已跳过'],
      ['codex', 'codex_credit_cancel', 'cancelled', '自动重置', 'cancelled', '已取消']
    ] as const
    const entries = cases.map(([provider, kind, outcome], index): AutomationHistoryEntry => ({
      ...history[0], id: `case-${index}`, provider, kind, outcome,
      displayName: `fixture-${provider}-long-identifier@example.com`
    }))
    const { nodes } = renderHistory({ history: entries })
    const rows = nodes.filter((node) => node.type === 'li')
    expect(rows).toHaveLength(cases.length)
    rows.forEach((row, index) => {
      const [provider, , , action, status, label] = cases[index]
      const cells = row.props.children
      expect(cells.map((cell: ReactElement) => cell.type)).toEqual(['time', 'span', 'span', 'span'])
      const [mark, name] = cells[1].props.children
      expect(mark.type).toBe(ProviderMark)
      expect(mark.props).toMatchObject({ provider, className: 'size-3.5 shrink-0' })
      expect(name.props).toMatchObject({ className: 'automation-account-name', children: entries[index].displayName })
      expect(cells[1].props.title).toBe(entries[index].displayName)
      const [actionIcon, actionLabel] = cells[2].props.children
      expect(actionIcon.type).toBe(entries[index].kind === 'wakeup' ? Zap : Ticket)
      expect(actionIcon.props).toMatchObject({ size: 13, strokeWidth: 1.6, 'aria-hidden': 'true' })
      expect(actionLabel.props).toMatchObject({ className: 'automation-action-label', children: action })
      expect(cells[3].props).toMatchObject({ className: 'automation-status', 'data-outcome': status, children: label })
    })
  })

  it('puts the pending redeem strip with a Codex mark at the top of the history page', () => {
    const onCancelAutoRedeem = vi.fn()
    const { nodes, html } = renderHistory({ history, pendingCredits: [pending], onCancelAutoRedeem })

    expect(html.indexOf('待自动使用')).toBeGreaterThan(-1)
    expect(html.indexOf('待自动使用')).toBeLessThan(html.indexOf('automation-history-action'))
    const account = nodes.find((node) => node.props.className === 'automation-pending-account')!
    const [mark, name] = account.props.children
    expect(mark.type).toBe(ProviderMark)
    expect(mark.props).toMatchObject({ provider: 'codex', className: 'size-3.5 shrink-0' })
    expect(name.props.children).toBe(pending.displayName)
    buttonByText(nodes, '取消本次')!.props.onClick()
    expect(onCancelAutoRedeem).toHaveBeenCalledWith(pending)
  })

  it('exposes pending credits while loading and routes every automation section', () => {
    const loading = controller({ settings: null, pendingCredits: [pending] })
    expect(loading.pendingCredits).toEqual([pending])
    expect(renderPage('automation-redeem', loading)).toContain('正在读取自动化设置')

    expect(renderPage('automation-wakeup', controller())).toContain('Antigravity')
    expect(renderPage('automation-redeem', controller())).toContain('Codex 自动重置')
    expect(renderPage('automation-history', controller())).toContain('暂无执行记录')

    const failed = renderPage('automation-wakeup', controller({ settings: null, failed: true }))
    expect(failed).toContain('无法读取自动化设置')
    expect(failed).toContain('重试')
  })
})

describe('automation history example preview (DEV only)', () => {
  it('offers the toggle on the history page, including the failed snapshot state', () => {
    expect(renderPage('automation-history', controller())).toContain('预览示例')
    expect(renderPage('automation-history', controller({ settings: null, failed: true }))).toContain('预览示例')
    expect(renderPage('automation-wakeup', controller())).not.toContain('预览示例')
    expect(renderPage('automation-redeem', controller())).not.toContain('预览示例')
  })

  it('ships one pending credit and six runs covering every action and outcome', () => {
    const feed = exampleAutomationFeed(Date.parse('2026-12-04T09:00:00.000Z'))

    expect(feed.pending).toHaveLength(1)
    expect(feed.history).toHaveLength(6)
    expect(new Set(feed.history.map((entry) => entry.kind))).toEqual(
      new Set(['wakeup', 'codex_credit_remind', 'codex_credit_redeem', 'codex_credit_cancel'])
    )
    expect(new Set(feed.history.map((entry) => entry.outcome))).toEqual(
      new Set(['ok', 'skipped', 'cancelled', 'failed'])
    )
    for (const entry of [...feed.history, ...feed.pending]) expect(entry.displayName).toMatch(/@example\.com$/)
  })

  it('cancels an example credit locally without touching the original feed', () => {
    const feed = exampleAutomationFeed(Date.parse('2026-12-04T09:00:00.000Z'))
    const next = cancelExampleCredit(feed, feed.pending[0], Date.parse('2026-12-04T09:01:00.000Z'))

    expect(next.pending).toEqual([])
    expect(next.history).toHaveLength(7)
    expect(next.history[0]).toMatchObject({
      kind: 'codex_credit_cancel', outcome: 'cancelled', displayName: 'preview@example.com'
    })
    expect(feed.pending).toHaveLength(1)
    expect(feed.history).toHaveLength(6)

    // A second click on the same strip is a no-op rather than a duplicate row.
    const repeated = cancelExampleCredit(next, feed.pending[0], Date.parse('2026-12-04T09:02:00.000Z'))
    expect(repeated).toBe(next)
    expect(repeated.history).toHaveLength(7)
  })

  it('keeps the preview module free of IPC, persistence and host writes', () => {
    const source = readFileSync(new URL('../src/renderer/components/AutomationHistoryPreview.tsx', import.meta.url), 'utf8')
    expect(source).not.toMatch(/usageApi|ipcRenderer|ipcMain|automation-state|writeFile/)
  })
})

describe('credit reminder window', () => {
  beforeEach(() => {
    mocks.windows.length = 0
    mocks.screenOn.mockClear()
    mocks.screenOff.mockClear()
    ;(globalThis as any).__dirname = process.cwd()
  })

  it('creates a sandboxed frameless card that shows without focus and never hides on blur', () => {
    const controller = createCreditReminderWindow({ iconPath: 'icon.png', rendererUrl: 'http://localhost/' })
    controller.show()
    const window = mocks.windows.at(-1)!

    expect(window.options).toMatchObject({
      width: creditReminderWidth, frame: false, resizable: false, skipTaskbar: true, alwaysOnTop: true,
      show: false, backgroundColor: '#111111', roundedCorners: true
    })
    expect(window.options.webPreferences).toMatchObject({
      sandbox: true, contextIsolation: true, nodeIntegration: false
    })
    expect(window.loadUrl).toBe('http://localhost/?view=reminder')
    expect(window.shownInactive).toBe(0)

    window.fire('ready-to-show')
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

  it('anchors to the primary work area corner and follows the tray-style resize contract', () => {
    const controller = createCreditReminderWindow({ iconPath: 'icon.png', rendererUrl: 'http://localhost/' })
    controller.show()
    const window = mocks.windows.at(-1)!
    window.fire('ready-to-show')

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

  it('hides without destroying, reuses the renderer, and tears everything down on quit', () => {
    const controller = createCreditReminderWindow({ iconPath: 'icon.png', rendererUrl: 'http://localhost/' })
    controller.show()
    const window = mocks.windows.at(-1)!
    window.fire('ready-to-show')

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
