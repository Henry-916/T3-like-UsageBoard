import { History, Info, LoaderCircle, SlidersHorizontal, Tag, Ticket, Users, Zap } from 'lucide-react'
import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsDialog, type SettingsSection } from '../src/renderer/components/SettingsDialog'
import { AccountsPanel } from '../src/renderer/components/AccountsDialog'
import { PreferencesSettings } from '../src/renderer/components/PreferencesSettings'
import { PriceOverridesPanel } from '../src/renderer/components/PriceOverridesDialog'
import { AutomationSettingsPage } from '../src/renderer/components/AutomationSettings'
import { ReleaseNotesDialog } from '../src/renderer/components/ReleaseNotesDialog'
import type { UpdateControls } from '../src/renderer/hooks/useUpdates'
import type { AppPreferencesSnapshot } from '../src/shared/types'

vi.mock('../src/renderer/components/AutomationSettings', () => ({
  useAutomationSettings: () => ({ pendingCredits: [] }),
  AutomationSettingsPage: () => null
}))

// Like the native dialog tests, drive element handlers without starting Electron.
vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useRef: (current: unknown) => slot(() => ({ current })),
  useState: (initial: unknown) => {
    const state = slot(() => ({ value: initial }))
    return [state.value, (value: unknown) => { state.value = value }]
  },
  useCallback: (callback: unknown) => callback,
  useLayoutEffect: () => {},
  useId: () => `settings-test-${cursor++}`
}))

let cursor = 0
const slots: unknown[] = []

function slot<T>(initialize: () => T): T {
  const index = cursor++
  if (!(index in slots)) slots[index] = initialize()
  return slots[index] as T
}

function elements(node: ReactNode): ReactElement<any>[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!isValidElement(node)) return []
  const element = node as ReactElement<any>
  return [element, ...elements(element.props.children)]
}

function mount(initial: SettingsSection, updateState: Partial<Pick<UpdateControls, 'state' | 'feedback'>> = {},
  preferences?: AppPreferencesSnapshot) {
  let section = initial
  const onSectionChange = vi.fn((next: SettingsSection) => { section = next })
  const onClose = vi.fn()
  const dismissFeedback = vi.fn()
  const onSaveAppPreferences = vi.fn(async () => {})
  const onRefreshExchangeRate = vi.fn(async () => {})
  function render() {
    cursor = 0
    const nodes = elements(SettingsDialog({
      section, onSectionChange, onClose, onAccountsChanged: vi.fn(), models: [], reprice: vi.fn(async () => {}),
      updates: { state: null, disabled: false, feedback: null, dismissFeedback, run: vi.fn(async () => {}), ...updateState },
      appPreferences: preferences, onSaveAppPreferences, onRefreshExchangeRate
    }))
    return {
      byType: (type: unknown) => nodes.find((element) => element.type === type)!,
      button: (label: string) => nodes.find((node) => node.type === 'button' &&
        (node.props['aria-label'] === label || [node.props.children].flat().includes(label)))!,
      nav: nodes.filter((node) => node.props.className === 'settings-nav-item'),
      groups: nodes.filter((node) => node.props.className === 'settings-nav-label')
    }
  }
  return { render, onSectionChange, onClose, dismissFeedback, onSaveAppPreferences, onRefreshExchangeRate }
}

type SettingsView = ReturnType<ReturnType<typeof mount>['render']>

function aboutElements(view: SettingsView) {
  const page = elements(view.byType('dialog')).find((node) => typeof node.type === 'function' && node.props.onReleaseNotes)!
  const renderPage = page.type as (props: { onReleaseNotes: () => void }) => ReactNode
  return elements(renderPage(page.props))
}

function escape(view: SettingsView) {
  const dialog = view.byType('dialog')
  const preventDefault = vi.fn()
  if (dialog.props.closedby === 'none') {
    dialog.props.onKeyDown({ key: 'Escape', currentTarget: dialog, target: { closest: () => dialog }, preventDefault })
  } else {
    dialog.props.onCancel({ target: dialog, currentTarget: dialog, preventDefault })
  }
  expect(preventDefault).toHaveBeenCalledOnce()
}

beforeEach(() => {
  slots.length = 0
  vi.stubGlobal('document', { activeElement: null })
  vi.stubGlobal('HTMLElement', class {})
})
afterEach(() => vi.unstubAllGlobals())

describe('SettingsDialog navigation and leave protection', () => {
  it('groups seven pages and updates the detail and aria-current after navigation', () => {
    const { render } = mount('accounts')
    const first = render()
    expect(first.nav.map((button) => button.props.children[1])).toEqual([
      '账号', '模型价格', '偏好设置', '自动唤醒', '自动重置', '执行记录', '关于与更新'
    ])
    expect(first.groups.map((element) => element.props.children)).toEqual(['通用', '自动化', '系统'])
    expect(first.nav.map((button) => button.props.children[0].type)).toEqual([
      Users, Tag, SlidersHorizontal, Zap, Ticket, History, Info
    ])
    for (const button of first.nav) {
      expect(button.props.children[0].props).toMatchObject({ size: 14, strokeWidth: 1.6, 'aria-hidden': 'true' })
    }
    expect(first.button('账号').props['aria-current']).toBe('page')
    first.button('执行记录').props.onClick()
    const next = render()
    expect(next.button('账号').props['aria-current']).toBeUndefined()
    expect(next.button('执行记录').props['aria-current']).toBe('page')
    expect(next.byType('h3').props.children).toBe('执行记录')
    expect(next.byType(AutomationSettingsPage).props.section).toBe('automation-history')
  })

  it('opens the preferences page with the app snapshot and its writers', () => {
    const preferences: AppPreferencesSnapshot = {
      launchAtLogin: false,
      startToTray: true,
      currency: 'USD',
      customUsdToCnyRate: null,
      exchangeRate: { usdToCny: 7.25, source: 'live', fetchedAt: null }
    }
    const { render, onSaveAppPreferences, onRefreshExchangeRate } = mount('preferences', {}, preferences)
    const view = render()
    expect(view.byType('h3').props.children).toBe('偏好设置')
    expect(view.button('偏好设置').props['aria-current']).toBe('page')
    expect(view.byType(PreferencesSettings).props).toMatchObject({
      preferences,
      onSave: onSaveAppPreferences,
      onRefreshRate: onRefreshExchangeRate
    })
  })

  it('shows the short wakeup subtitle directly after its heading and only on that page', () => {
    const { render } = mount('automation-wakeup')
    const header = elements(render().byType('header'))
    const heading = header.find((node) => node.props.className === 'settings-heading')!
    expect(heading.props.children[0].type).toBe('h3')
    expect(heading.props.children[1]).toMatchObject({
      type: 'p',
      props: { className: 'settings-subtitle', children: '额度重置后自动发一条短消息，开启新一轮倒计时' }
    })
    render().button('自动重置').props.onClick()
    expect(render().byType('h3').props.children).toBe('自动重置')
    expect(elements(render().byType('header')).some((node) => node.props.className === 'settings-subtitle')).toBe(false)
  })

  it('moves focus without selecting a section using ArrowUp / ArrowDown / Home / End', () => {
    const { render, onSectionChange } = mount('accounts')
    const items = Array.from({ length: 7 }, () => ({ focus: vi.fn() }))
    const handler = render().byType('nav').props.onKeyDown
    const currentTarget = { querySelectorAll: () => items }
    for (const [key, current, next] of [['ArrowUp', 0, 6], ['ArrowDown', 6, 0], ['Home', 4, 0], ['End', 1, 6]] as const) {
      const preventDefault = vi.fn()
      handler({ key, currentTarget, target: items[current], preventDefault })
      expect(preventDefault).toHaveBeenCalledOnce()
      expect(items[next].focus).toHaveBeenCalled()
      items[next].focus.mockClear()
    }
    expect(onSectionChange).not.toHaveBeenCalled()
  })

  it('keeps a price draft when continuing, then discards only for the requested destination', () => {
    const { render, onSectionChange } = mount('prices')
    render().byType(PriceOverridesPanel).props.onStatusChange({ changed: true, saving: false })
    render().button('自动唤醒').props.onClick()
    expect(onSectionChange).not.toHaveBeenCalled()
    expect(render().button('继续编辑').props['aria-describedby']).toBeTruthy()
    render().button('继续编辑').props.onClick()
    expect(render().button('放弃并离开')).toBeUndefined()
    render().button('关于与更新').props.onClick()
    render().button('放弃并离开').props.onClick()
    expect(onSectionChange).toHaveBeenCalledExactlyOnceWith('about')
  })

  it.each(['esc', 'button'])('does not close a dirty price page on %s until discard', (via) => {
    const { render, onClose } = mount('prices')
    render().byType(PriceOverridesPanel).props.onStatusChange({ changed: true, saving: false })
    if (via === 'esc') escape(render())
    else render().button('关闭弹窗').props.onClick()
    expect(onClose).not.toHaveBeenCalled()
    render().button('放弃并离开').props.onClick()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('locks both navigation and close while an account write is in flight', () => {
    const { render, onClose, onSectionChange } = mount('accounts')
    const panel = render().byType(AccountsPanel)
    const prepareLeave = vi.fn()
    panel.props.guardRef.current = { prepareLeave }
    panel.props.onLockedChange(true)
    const view = render()
    expect(view.button('模型价格').props.disabled).toBe(true)
    expect(view.button('关闭弹窗').props.disabled).toBe(true)
    escape(view)
    view.button('模型价格').props.onClick()
    expect(prepareLeave).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(onSectionChange).not.toHaveBeenCalled()
  })

  it.each(['section', 'close'])('awaits the OAuth cancellation guard before leaving by %s', async (via) => {
    const { render, onSectionChange, onClose } = mount('accounts')
    const guard = render().byType(AccountsPanel).props.guardRef
    let resolveCancellation!: (ok: boolean) => void
    const cancellation = new Promise<boolean>((resolve) => { resolveCancellation = resolve })
    const prepareLeave = vi.fn().mockResolvedValueOnce(false).mockReturnValueOnce(cancellation)
    guard.current = { prepareLeave }
    const request = () => via === 'section' ? render().button('模型价格').props.onClick() : escape(render())
    request()
    await Promise.resolve()
    expect(onSectionChange).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    request()
    request()
    expect(prepareLeave).toHaveBeenCalledTimes(2)
    expect(onSectionChange).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    resolveCancellation(true)
    await Promise.resolve()
    if (via === 'section') expect(onSectionChange).toHaveBeenCalledExactlyOnceWith('prices')
    else expect(onClose).toHaveBeenCalledOnce()
  })

  it('opens release notes as a new layer and leaves About selected after closing it', () => {
    const { render, onClose, onSectionChange, dismissFeedback } = mount('about')
    // Render the hook-free About page to drive its actual button.
    const about = render().byType('h3')
    expect(about.props.children).toBe('关于与更新')
    const action = aboutElements(render())
      .find((node) => node.props.children === '查看更新日志')!
    action.props.onClick()
    const note = render().byType(ReleaseNotesDialog)
    expect(note.props.stacked).toBe(true)
    note.props.onClose()
    expect(render().byType(ReleaseNotesDialog)).toBeUndefined()
    expect(render().button('关于与更新').props['aria-current']).toBe('page')
    expect(onClose).not.toHaveBeenCalled()
    expect(onSectionChange).not.toHaveBeenCalled()
    expect(dismissFeedback).not.toHaveBeenCalled()
    escape(render())
    expect(onClose).toHaveBeenCalledOnce()
  })
})

describe('SettingsDialog update feedback', () => {
  const feedback = { text: '已是最新版本' }

  it('dismisses displayed feedback before changing sections from About', () => {
    const { render, onSectionChange, dismissFeedback } = mount('about', { feedback })
    expect(dismissFeedback).not.toHaveBeenCalled()
    render().button('执行记录').props.onClick()
    expect(dismissFeedback).toHaveBeenCalledOnce()
    expect(onSectionChange).toHaveBeenCalledExactlyOnceWith('automation-history')
    expect(dismissFeedback.mock.invocationCallOrder[0]!).toBeLessThan(onSectionChange.mock.invocationCallOrder[0]!)
  })

  it.each(['esc', 'button'])('dismisses displayed feedback when closing About via %s', (via) => {
    const { render, onClose, dismissFeedback } = mount('about', { feedback })
    if (via === 'esc') escape(render())
    else render().button('关闭弹窗').props.onClick()
    expect(dismissFeedback).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it.each(['accounts', 'prices', 'automation-history'] as const)('preserves unread feedback when closing %s', (section) => {
    const { render, onClose, dismissFeedback } = mount(section, { feedback })
    render().button('关闭弹窗').props.onClick()
    expect(onClose).toHaveBeenCalledOnce()
    expect(dismissFeedback).not.toHaveBeenCalled()
  })

  it.each([
    ['checking', '检查中…', true],
    ['downloading', '下载中…', true],
    ['available', '下载更新', false]
  ] as const)('renders a decorative spinner only during an update in progress (%s)', (status, label, spinning) => {
    const { render } = mount('about', { state: { mode: 'nsis', currentVersion: '0.7.0', status } })
    const button = aboutElements(render()).find((node) =>
      node.type === 'button' && [node.props.children].flat().includes(label))!
    const icon = elements(button.props.children).find((node) => node.type === LoaderCircle)
    if (spinning) expect(icon?.props).toMatchObject({ size: 13, className: 'motion-safe:animate-spin', 'aria-hidden': 'true' })
    else expect(icon).toBeUndefined()
  })
})
