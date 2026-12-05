import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { Segmented, TopBar } from '../src/renderer/components/TopBar'

vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useRef: (value: unknown) => ({ current: value }),
  useState: (value: unknown) => [value, vi.fn()],
  useEffect: () => {}
}))

function children(node: ReactNode): ReactElement<any>[] {
  if (Array.isArray(node)) return node.flatMap(children)
  if (!isValidElement(node)) return []
  const element = node as ReactElement<any>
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

describe('currency switch in the title bar', () => {
  it.each(['cost', 'tokens'] as const)('shows the USD | CNY segmented control before the range in the %s view', (view) => {
    const html = renderToStaticMarkup(createElement(TopBar, {
      ...props, view, currency: 'USD', showCurrencySwitch: true, usdToCny: 7.256
    }))
    expect(html).toContain('aria-label="显示币种"')
    expect(html).not.toContain('currency-toggle')
    expect(html).toContain('title="美元（USD）"')
    expect(html).toContain('title="人民币估算（1 USD ≈ 7.26 CNY）"')
    expect(html).toContain('>USD</button>')
    expect(html).toContain('>CNY</button>')
    // The currency control sits left of the time-range control.
    expect(html.indexOf('aria-label="显示币种"')).toBeLessThan(html.indexOf('aria-label="时间范围"'))
  })

  it('pads the automatic rate to two digits without truncating a manual rate', () => {
    const automatic = renderToStaticMarkup(createElement(TopBar, { ...props, usdToCny: 6.7 }))
    expect(automatic).toContain('1 USD ≈ 6.70 CNY')
    const manual = renderToStaticMarkup(createElement(TopBar, { ...props, usdToCny: 6.685123, manualExchangeRate: true }))
    expect(manual).toContain('1 USD ≈ 6.685123 CNY')
  })

  it('stays hidden in the limits view', () => {
    const html = renderToStaticMarkup(createElement(TopBar, { ...props, view: 'limits', currency: 'USD', showCurrencySwitch: true }))
    expect(html).not.toContain('aria-label="显示币种"')
  })

  it('stays hidden when the preference turns the switch off', () => {
    const html = renderToStaticMarkup(createElement(TopBar, { ...props, view: 'cost', showCurrencySwitch: false }))
    expect(html).not.toContain('aria-label="显示币种"')
  })

  it('marks the active currency and reports the chosen one', () => {
    const onCurrency = vi.fn()
    const nodes = children(TopBar({ ...props, currency: 'CNY', showCurrencySwitch: true, usdToCny: 7.256, onCurrency }))
    const control = nodes.find((node) => node.type === Segmented && node.props.label === '显示币种')!
    expect(control.props.value).toBe('CNY')
    expect(control.props.options).toEqual([
      { value: 'USD', label: 'USD', title: '美元（USD）' },
      { value: 'CNY', label: 'CNY', title: '人民币估算（1 USD ≈ 7.26 CNY）' }
    ])
    control.props.onChange('USD')
    expect(onCurrency).toHaveBeenCalledExactlyOnceWith('USD')
    control.props.onChange('CNY')
    expect(onCurrency).toHaveBeenLastCalledWith('CNY')
  })
})
