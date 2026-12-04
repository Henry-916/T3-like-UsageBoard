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

function children(node: ReactNode): ReactElement<{ children?: ReactNode; 'aria-label'?: string; onClick?: () => void }>[] {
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
