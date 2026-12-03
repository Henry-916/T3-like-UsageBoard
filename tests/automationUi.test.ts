import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  automationSettingsSchema, type AutomationHistoryEntry, type AutomationSettings, type PendingAutoRedeem
} from '../src/shared/automationTypes'
import type { AccountView } from '../src/shared/limitsTypes'
import { AutomationDialogView } from '../src/renderer/components/AutomationDialog'
import { CreditReminderView } from '../src/renderer/components/CreditReminderPanel'
import { TopBar } from '../src/renderer/components/TopBar'
import type { UpdateControls } from '../src/renderer/hooks/useUpdates'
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

function renderDialog(overrides: Partial<Parameters<typeof AutomationDialogView>[0]> = {}) {
  const props: Parameters<typeof AutomationDialogView>[0] = {
    settings: settingsFrom({ resetWakeup: { providers: { codex: true } }, codexAutoRedeem: { enabled: true } }),
    accounts,
    pendingCredits: [],
    history: [],
    saving: false,
    cancelling: '',
    error: '',
    onSettings: vi.fn(),
    onCancelAutoRedeem: vi.fn(),
    ...overrides
  }
  const nodes = elements(AutomationDialogView(props))
  const html = renderToStaticMarkup(createElement(AutomationDialogView, props))
  return { props, nodes, html }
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

describe('automation settings dialog', () => {
  it('renders the three wakeup provider switches and the codex switch, all off by default', () => {
    const { nodes, html } = renderDialog({ settings: settingsFrom() })
    const switches = inputs(nodes).filter((node) => node.props.role === 'switch')

    expect(switches).toHaveLength(4)
    expect(switches.map((node) => node.props.checked)).toEqual([false, false, false, false])
    expect(html).toContain('Antigravity')
    expect(html).toContain('Claude Code')
    expect(html).toContain('额度重置后发送一条轻量消息刷新计时')
    expect(html).not.toContain('提前提醒')
  })

  it('associates each switch with a clickable native label', () => {
    const { nodes } = renderDialog()
    for (const provider of ['antigravity', 'codex', 'claude']) {
      const input = inputs(nodes).find((node) => node.props.id === `automation-wakeup-switch-${provider}`)!
      const label = nodes.find((node) => node.type === 'label' && node.props.htmlFor === `automation-wakeup-switch-${provider}`)!
      expect(input.props.role).toBe('switch')
      expect(input.props['aria-labelledby']).toBe(`automation-wakeup-${provider}`)
      expect(label.props.id).toBe(`automation-wakeup-${provider}`)
    }

    const codex = inputs(nodes).find((node) => node.props.id === 'automation-codex-switch')!
    const codexLabel = nodes.find((node) => node.type === 'label' && node.props.htmlFor === 'automation-codex-switch')!
    expect(codex.props.role).toBe('switch')
    expect(codexLabel.props.children).toBe('Codex 重置券即将过期时自动使用')
  })

  it('lists enabled accounts as exclusion chips, excluding disabled accounts', () => {
    const { nodes, html } = renderDialog()
    const chips = inputs(nodes)
      .filter((node) => node.props.type === 'checkbox' && !node.props.role)
      .map((node) => node.props.checked)

    // Codex is the only wakeup provider enabled, so one chip per account section.
    expect(chips).toEqual([true, true])
    expect(html).toContain('codex@example.com')
    expect(html).not.toContain('disabled@example.com')
  })

  it('shows the five lead times with 3 hours selected and cancels through the pending strip', () => {
    const onCancelAutoRedeem = vi.fn()
    const { nodes, html } = renderDialog({ pendingCredits: [pending], onCancelAutoRedeem })

    expect(html).toContain('提前提醒')
    for (const label of ['30 分钟', '1 小时', '3 小时', '5 小时', '1 天']) expect(html).toContain(label)

    const radios = inputs(nodes).filter((node) => node.props.type === 'radio')
    expect(radios).toHaveLength(5)
    expect(radios.filter((node) => node.props.checked).map((node) => node.props.value)).toEqual([180])

    expect(html).toContain('待自动使用')
    expect(html).toMatch(/预计 \d{2}:\d{2} 自动使用/)
    expect(html).not.toContain('立即使用')

    buttonByText(nodes, '取消本次')!.props.onClick()
    expect(onCancelAutoRedeem).toHaveBeenCalledWith(pending)
  })

  it('renders up to 20 history rows with action and outcome labels, or an empty state', () => {
    const many: AutomationHistoryEntry[] = Array.from({ length: 22 }, (_, index) => ({
      ...history[0], id: `history-${index}`, timestamp: `2026-12-03T10:${String(index).padStart(2, '0')}:00.000Z`
    }))
    const { nodes, html } = renderDialog({ history: many })
    expect(html).toContain('最近执行记录')
    expect(html).toContain('自动使用重置券')
    expect(html).toContain('成功')
    expect(html).toMatch(/\d{2}-\d{2} \d{2}:\d{2}/)
    expect(nodes.filter((node) => node.props.className === 'automation-status')).toHaveLength(20)

    const empty = renderDialog({ history: [] }).html
    expect(empty).toContain('暂无执行记录')
  })

  it('persists every switch, threshold and exclusion change immediately', () => {
    const onSettings = vi.fn()
    const { nodes } = renderDialog({ onSettings })

    const antigravity = inputs(nodes).find((node) => node.props['aria-labelledby'] === 'automation-wakeup-antigravity')!
    antigravity.props.onChange({ currentTarget: { checked: true } })
    expect(onSettings).toHaveBeenCalledTimes(1)
    expect((onSettings.mock.calls[0][0] as AutomationSettings).resetWakeup.providers.antigravity).toBe(true)

    const lead = inputs(nodes).find((node) => node.props.type === 'radio' && node.props.value === 60)!
    lead.props.onChange()
    expect((onSettings.mock.calls[1][0] as AutomationSettings).codexAutoRedeem.leadMinutes).toBe(60)

    const chips = inputs(nodes).filter((node) => node.props.type === 'checkbox' && !node.props.role)
    chips[0].props.onChange({ currentTarget: { checked: false } })
    expect((onSettings.mock.calls[2][0] as AutomationSettings).resetWakeup.excludedAccountIds).toContain('codex-1')
    chips[1].props.onChange({ currentTarget: { checked: false } })
    expect((onSettings.mock.calls[3][0] as AutomationSettings).codexAutoRedeem.excludedAccountIds).toContain('codex-1')
  })
})

describe('automation entry point', () => {
  it('places 自动化设置 between 自定义模型价格 and 检查更新', () => {
    const updates = {
      state: null, disabled: false, run: vi.fn(), feedback: null, dismissFeedback: vi.fn()
    } as unknown as UpdateControls
    const html = renderToStaticMarkup(createElement(TopBar, {
      hiddenProviders: [], range: '30d' as const, view: 'cost' as const, refreshing: false, maximized: false,
      updates, accountsOpen: false, onHiddenProviders: vi.fn(), onRange: vi.fn(), onView: vi.fn(),
      onRefresh: vi.fn(), onPrices: vi.fn(), onAccounts: vi.fn(), onAutomation: vi.fn(), onWindow: vi.fn()
    }))

    const prices = html.indexOf('自定义模型价格')
    const automation = html.indexOf('自动化设置')
    const update = html.indexOf('检查更新')
    expect(prices).toBeGreaterThan(-1)
    expect(automation).toBeGreaterThan(prices)
    expect(update).toBeGreaterThan(automation)
    expect(html).toMatch(/<button type="button" aria-haspopup="dialog">自动化设置<\/button>/)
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
