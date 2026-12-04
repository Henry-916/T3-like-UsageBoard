import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { TopBar } from '../src/renderer/components/TopBar'

vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useRef: (value: unknown) => ({ current: value }),
  useState: (value: unknown) => [value, vi.fn()],
  useEffect: () => {}
}))

function children(node: ReactNode): ReactElement<{
  children?: ReactNode; 'aria-label'?: string; 'aria-pressed'?: boolean; className?: string; title?: string
  onClick?: () => void
}>[] {
  if (Array.isArray(node)) return node.flatMap(children)
  if (!isValidElement(node)) return []
  const element = node as ReturnType<typeof children>[number]
  return [element, ...children(element.props.children)]
}

const props: Parameters<typeof TopBar>[0] = {
  hiddenProviders: [], range: '30d', view: 'cost', refreshing: false, maximized: false,
  settingsAboutOpen: false,
  updates: { state: null, disabled: false, feedback: { text: '已是最新版本' }, dismissFeedback: vi.fn(), run: vi.fn(async () => {}) },
  onHiddenProviders: vi.fn(), onRange: vi.fn(), onView: vi.fn(), onRefresh: vi.fn(), onSettings: vi.fn(), onWindow: vi.fn()
}

describe('settings entry in the title bar', () => {
  it('calls onSettings directly without a settings popover', () => {
    children(TopBar(props)).find((node) => node.props['aria-label'] === '设置')!.props.onClick!()
    expect(props.onSettings).toHaveBeenCalledOnce()
    const html = renderToStaticMarkup(createElement(TopBar, props))
    expect(html).not.toContain('settings-panel')
    expect(html).toMatch(/aria-label="设置"[^>]*aria-haspopup="dialog"/)
  })

  it.each([true, false])('only suppresses update feedback on About (open=%s)', (settingsAboutOpen) => {
    const html = renderToStaticMarkup(createElement(TopBar, { ...props, settingsAboutOpen }))
    expect(html.includes('titlebar-update-feedback')).toBe(!settingsAboutOpen)
    expect(html.includes('已是最新版本')).toBe(!settingsAboutOpen)
  })

  it('keeps the available update capsule on About', () => {
    const updates = { ...props.updates, state: { mode: 'nsis', status: 'available', currentVersion: '0.7.0', latestVersion: '0.8.0' } } as const
    expect(renderToStaticMarkup(createElement(TopBar, { ...props, settingsAboutOpen: true, updates })))
      .toContain('titlebar-update')
  })
})

describe('currency toggle in the title bar', () => {
  it.each(['cost', 'tokens'] as const)('shows the current currency in the %s view', (view) => {
    const html = renderToStaticMarkup(createElement(TopBar, { ...props, view, currency: 'USD', usdToCny: 7.25, onToggleCurrency: vi.fn() }))
    expect(html).toContain('class="currency-toggle"')
    expect(html).toContain('aria-label="切换费用币种"')
    expect(html).toMatch(/aria-pressed="false"/)
    expect(html).toContain('切换为人民币估算（1 USD ≈ 7.25 CNY）')
    expect(html).toContain('>USD</button>')
  })

  it('stays hidden in the limits view', () => {
    const html = renderToStaticMarkup(createElement(TopBar, { ...props, view: 'limits', currency: 'USD' }))
    expect(html).not.toContain('currency-toggle')
  })

  it('shows the estimated CNY state and toggles on click', () => {
    const onToggleCurrency = vi.fn()
    const nodes = children(TopBar({ ...props, currency: 'CNY', usdToCny: 7.256, onToggleCurrency }))
    const button = nodes.find((node) => node.props.className === 'currency-toggle')!
    expect(button.props['aria-pressed']).toBe(true)
    expect(button.props.children).toBe('CNY')
    // One shared rate format with the preferences page, so the hint cannot drift.
    expect(button.props.title).toBe('按汇率估算（1 USD ≈ 7.26 CNY），点击切回 USD')
    button.props.onClick!()
    expect(onToggleCurrency).toHaveBeenCalledOnce()
  })
})
