import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AutomationHistoryEntry, PendingAutoRedeem } from '../src/shared/automationTypes'
import {
  AutomationHistoryPreview, type AutomationPreviewFeed
} from '../src/renderer/components/AutomationHistoryPreview'
import { AutomationHistoryView } from '../src/renderer/components/AutomationSettings'

/**
 * Minimal hook-slot stand-in for `useState`, so the preview component can be
 * rendered and re-rendered by hand (no DOM, no Testing Library). Each test
 * drives the real toggle/cancel handlers and redraws to observe the new state.
 */
const slots = vi.hoisted(() => ({ values: [] as unknown[], cursor: 0 }))

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  const useState = <T,>(initial: T | (() => T)) => {
    const index = slots.cursor++
    if (!(index in slots.values)) {
      slots.values[index] = typeof initial === 'function' ? (initial as () => T)() : initial
    }
    const setState = (next: T | ((previous: T) => T)) => {
      const previous = slots.values[index] as T
      slots.values[index] = typeof next === 'function' ? (next as (value: T) => T)(previous) : next
    }
    return [slots.values[index] as T, setState] as const
  }
  return { ...actual, useState: useState as unknown as typeof actual.useState }
})

type PreviewProps = Parameters<typeof AutomationHistoryPreview>[0]

function draw(props: PreviewProps): ReactElement<{ children: ReactNode[] }> {
  slots.cursor = 0
  return AutomationHistoryPreview(props) as ReactElement<{ children: ReactNode[] }>
}

/** Walk the rendered output, expanding hook-free function components. */
function collect(node: ReactNode, out: ReactElement<any>[] = []): ReactElement<any>[] {
  if (Array.isArray(node)) {
    for (const child of node) collect(child, out)
    return out
  }
  if (!isValidElement(node)) return out
  const element = node as ReactElement<any>
  out.push(element)
  if (typeof element.type === 'function') {
    collect((element.type as (props: any) => ReactNode)(element.props), out)
    return out
  }
  return collect(element.props?.children, out)
}

function button(root: ReactElement, label: string) {
  return collect(root).find((node) => node.type === 'button' && node.props.children === label)
}

function previewProps() {
  const liveCancel = vi.fn()
  const renderExample = (feed: AutomationPreviewFeed, cancel: (credit: PendingAutoRedeem) => void) =>
    createElement(AutomationHistoryView, {
      history: feed.history, pendingCredits: feed.pending, cancelling: '', onCancelAutoRedeem: cancel
    })
  const live = createElement(AutomationHistoryView, {
    history: [] as AutomationHistoryEntry[], pendingCredits: [] as PendingAutoRedeem[],
    cancelling: '', onCancelAutoRedeem: liveCancel
  })
  return { props: { renderExample, children: live }, live, liveCancel }
}

describe('history example preview switching', () => {
  beforeEach(() => {
    slots.values.length = 0
    slots.cursor = 0
  })

  it('toggles the sample data, cancels locally and restores the untouched live view', () => {
    const { props, live, liveCancel } = previewProps()

    let tree = draw(props)
    let html = renderToStaticMarkup(tree)
    expect(html).toContain('预览示例')
    expect(html).toContain('暂无执行记录')
    expect(html).not.toContain('@example.com')

    button(tree, '预览示例')!.props.onClick()
    tree = draw(props)
    html = renderToStaticMarkup(tree)
    expect(html).toContain('退出示例')
    expect(html).toContain('待自动使用')
    expect(html).toContain('preview@example.com')
    expect(html).toContain('已跳过')
    expect(html.match(/data-outcome="cancelled"/g)).toHaveLength(1)
    expect(button(tree, '取消本次')).toBeDefined()
    expect(liveCancel).not.toHaveBeenCalled()

    button(tree, '取消本次')!.props.onClick()
    tree = draw(props)
    html = renderToStaticMarkup(tree)
    expect(html).not.toContain('待自动使用')
    expect(html.match(/data-outcome="cancelled"/g)).toHaveLength(2)
    expect(collect(tree).filter((node) => node.props.className === 'automation-history-action')
      .slice(0, 2).map((node) => node.props.children)).toEqual(['自动重置', '自动唤醒'])
    expect(liveCancel).not.toHaveBeenCalled()

    button(tree, '退出示例')!.props.onClick()
    tree = draw(props)
    html = renderToStaticMarkup(tree)
    expect(html).toContain('预览示例')
    expect(html).toContain('暂无执行记录')
    expect(html).not.toContain('@example.com')
    // The live subtree and its real handler come back exactly as passed in.
    expect(tree.props.children[1]).toBe(live)
    expect(live.props.onCancelAutoRedeem).toBe(liveCancel)
  })
})
