import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AutomationHistoryEntry } from '../src/shared/automationTypes'
import { AutomationHistoryView } from '../src/renderer/components/AutomationSettings'

// Drive the page's own state without a DOM: the slot trick the settings dialog test
// uses, plus an effect queue that honours dependencies and cleanups, so a render can
// be repeated after a handler changed state and effects behave like a commit.
vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useState: (initial: unknown) => {
    const state = slot(() => ({ value: typeof initial === 'function' ? (initial as () => unknown)() : initial }))
    return [state.value, (next: unknown) => {
      state.value = typeof next === 'function' ? (next as (previous: unknown) => unknown)(state.value) : next
    }]
  },
  useId: () => slot(() => 'test-action-menu-id'),
  useRef: (current: unknown) => slot(() => ({ current })),
  useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
    pendingEffects.push({ effect, deps })
  }
}))

let cursor = 0
const slots: unknown[] = []
const pendingEffects: { effect: () => void | (() => void); deps?: readonly unknown[] }[] = []
const committedEffects: { deps?: readonly unknown[]; cleanup?: () => void }[] = []
const escapeListeners: { listener: (event: Record<string, unknown>) => void; capture: unknown }[] = []

function slot<T>(initialize: () => T): T {
  const index = cursor++
  if (!(index in slots)) slots[index] = initialize()
  return slots[index] as T
}

function sameDeps(a: readonly unknown[] | undefined, b: readonly unknown[] | undefined): boolean {
  if (!a || !b || a.length !== b.length) return false
  return a.every((value, index) => Object.is(value, b[index]))
}

function commitEffects() {
  for (const [index, entry] of pendingEffects.splice(0).entries()) {
    const previous = committedEffects[index]
    if (previous && sameDeps(previous.deps, entry.deps)) continue
    previous?.cleanup?.()
    const cleanup = entry.effect()
    committedEffects[index] = { deps: entry.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
  }
}

function elements(node: ReactNode): ReactElement<any>[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!isValidElement(node)) return []
  const element = node as ReactElement<any>
  return [element, ...elements(element.props.children), ...(
    typeof element.type === 'function' ? elements((element.type as (props: any) => ReactNode)(element.props)) : []
  )]
}

function text(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(text).join('')
  if (isValidElement(node)) return text((node as ReactElement<any>).props.children)
  return ''
}

const at = (year: number, month: number, day: number, hour = 10, minute = 0) =>
  new Date(year, month - 1, day, hour, minute).toISOString()

function entry(patch: Partial<AutomationHistoryEntry> = {}): AutomationHistoryEntry {
  return {
    id: 'history-1',
    timestamp: at(2026, 12, 8),
    kind: 'wakeup',
    provider: 'antigravity',
    displayName: 'user@example.com',
    targetLabel: 'Gemini · 5h',
    outcome: 'ok',
    ...patch
  }
}

type ViewProps = Parameters<typeof AutomationHistoryView>[0]

function view(overrides: Partial<ViewProps> = {}) {
  cursor = 0
  const props: ViewProps = {
    history: [],
    pendingCredits: [],
    cancelling: '',
    clearing: false,
    now: new Date(2026, 11, 8, 20, 0).getTime(),
    onCancelAutoRedeem: vi.fn(),
    onClear: vi.fn(),
    ...overrides
  }
  const nodes = elements(AutomationHistoryView(props))
  const refs = attachRefs(nodes)
  commitEffects()
  return { props, nodes, refs }
}

/** Stands in for React attaching the page's refs, so focus moves are observable. */
function attachRefs(nodes: ReactElement<any>[]) {
  const refs: Record<string, { focus: ReturnType<typeof vi.fn> }> = {}
  for (const node of nodes) {
    const ref = node.props.ref
    if (!ref || node.type !== 'button') continue
    const target = { focus: vi.fn() }
    if (typeof ref === 'function') ref(target)
    else ref.current = target
    refs[text(node.props.children).trim()] = target
  }
  return refs
}

/** Fires the Escape the page listens for on `document` while a clear is pending. */
function pressEscape() {
  const preventDefault = vi.fn()
  const stopPropagation = vi.fn()
  for (const { listener } of [...escapeListeners]) listener({ key: 'Escape', preventDefault, stopPropagation })
  return { preventDefault, stopPropagation }
}

function pageNode(nodes: ReactElement<any>[]) {
  return nodes.find((node) => node.props.className === 'automation-history-page')
}

function button(nodes: ReactElement<any>[], label: string) {
  return nodes.find((node) => node.type === 'button' &&
    (node.props.children === label || [node.props.children].flat().includes(label)))
}

function outcomes(nodes: ReactElement<any>[]) {
  return nodes
    .filter((node) => node.props.className === 'automation-status')
    .map((node) => node.props['data-outcome'] as string)
}

function accountNames(nodes: ReactElement<any>[]) {
  return nodes.filter((node) => node.props.className === 'automation-account-name').map((node) => node.props.children)
}

function windowLabels(nodes: ReactElement<any>[]) {
  return nodes.filter((node) => node.props.className === 'automation-history-window').map((node) => node.props.children)
}

function detailNodes(nodes: ReactElement<any>[]) {
  return nodes.filter((node) => node.props.className === 'automation-history-detail')
}

beforeEach(() => {
  slots.length = 0
  pendingEffects.length = 0
  committedEffects.length = 0
  escapeListeners.length = 0
  vi.stubGlobal('document', {
    addEventListener: (type: string, listener: (event: Record<string, unknown>) => void, capture?: unknown) => {
      if (type === 'keydown') escapeListeners.push({ listener, capture })
    },
    removeEventListener: (type: string, listener: (event: Record<string, unknown>) => void) => {
      const index = escapeListeners.findIndex((entry) => entry.listener === listener)
      if (index >= 0) escapeListeners.splice(index, 1)
    }
  })
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('execution history interactions', () => {
  it('defaults to successes, filters to all or failures, and says so when nothing matches', () => {
    const history = [
      entry({ id: 'ok', outcome: 'ok' }),
      entry({ id: 'failed', outcome: 'failed', detail: '登录已失效' }),
      entry({ id: 'skipped', outcome: 'skipped', detail: '剩余时间不足，已跳过' })
    ]
    const first = view({ history })
    expect(outcomes(first.nodes)).toEqual(['ok'])

    button(first.nodes, '全部')!.props.onClick()
    expect(outcomes(view({ history }).nodes)).toEqual(['ok', 'failed', 'skipped'])

    button(view({ history }).nodes, '失败')!.props.onClick()
    expect(outcomes(view({ history }).nodes)).toEqual(['failed'])

    // Only a successful run is left, so the failure filter matches nothing.
    const none = view({ history: [history[0]] })
    expect(outcomes(none.nodes)).toEqual([])
    expect(text(none.nodes)).toContain('没有符合条件的记录')
  })

  it('filters runs by action category and collapses any expanded row on switch', () => {
    const history = [
      entry({ id: 'redeem', kind: 'codex_credit_redeem', provider: 'codex', displayName: 'codex@example.com', windowLabel: '自动重置', model: 'm-redeem' }),
      entry({ id: 'codex-wk', kind: 'wakeup', provider: 'codex', displayName: 'codex@example.com', windowLabel: 'Weekly', model: 'm-codex' }),
      entry({ id: 'gemini-wk', kind: 'wakeup', provider: 'antigravity', displayName: 'agy@example.com', windowLabel: 'Gemini · Weekly', model: 'm-gemini' }),
      entry({ id: 'claude-wk', kind: 'wakeup', provider: 'antigravity', displayName: 'agy@example.com', windowLabel: 'Claude & GPT · Weekly', model: 'm-claude' })
    ]
    const first = view({ history })
    const trigger = first.nodes.find((node) => node.props.className === 'automation-history-action-trigger')!
    expect(text(trigger.props.children)).toContain('全部动作')
    expect(accountNames(first.nodes)).toEqual(['codex@example.com', 'codex@example.com', 'agy@example.com', 'agy@example.com'])

    // Open a row detail, then switch action filter: only matching runs remain and the open detail collapses.
    const rows = first.nodes.filter((node) => node.props.className === 'automation-history-row-main')
    rows[0].props.onClick()
    expect(text(view({ history }).nodes)).toContain('m-redeem')

    const items = (nodes: ReactElement<any>[]) =>
      nodes.filter((node) => node.type === 'button' && node.props.role === 'menuitemradio')
    // SPEC 023 §2.1: the Antigravity filters are gone, so Weekly now means the Codex wakeup.
    items(view({ history }).nodes).find((item) => text(item.props.children).includes('Weekly'))!.props.onClick()
    const weeklyOnly = view({ history })
    expect(text(weeklyOnly.nodes)).not.toContain('m-redeem')
    expect(accountNames(weeklyOnly.nodes)).toEqual(['codex@example.com'])
    expect(text(weeklyOnly.nodes.find((node) => node.props.className === 'automation-history-action-trigger')!.props.children))
      .toContain('Weekly')

    items(weeklyOnly.nodes).find((item) => text(item.props.children).includes('自动重置'))!.props.onClick()
    const redeemOnly = view({ history })
    expect(accountNames(redeemOnly.nodes)).toEqual(['codex@example.com'])
    expect(windowLabels(redeemOnly.nodes)).toEqual(['自动重置'])
  })

  it('expands only one run at a time, collapsing the previous row when another is opened', () => {
    const history = [
      entry({ id: 'a', outcome: 'ok', model: 'model-a', windowLabel: 'Gemini · Weekly' }),
      entry({ id: 'b', outcome: 'ok', model: 'model-b', windowLabel: 'Weekly' })
    ]
    const collapsed = view({ history })
    const rows = collapsed.nodes.filter((node) => node.props.className === 'automation-history-row-main')
    expect(rows.map((row) => row.props['aria-expanded'])).toEqual([false, false])
    expect(detailNodes(collapsed.nodes)).toHaveLength(0)

    rows[0].props.onClick()
    const firstOpen = view({ history })
    const rowsAfterFirst = firstOpen.nodes.filter((node) => node.props.className === 'automation-history-row-main')
    expect(rowsAfterFirst.map((row) => row.props['aria-expanded'])).toEqual([true, false])
    expect(text(firstOpen.nodes)).toContain('model-a')
    expect(text(firstOpen.nodes)).not.toContain('model-b')

    rowsAfterFirst[1].props.onClick()
    const secondOpen = view({ history })
    const rowsAfterSecond = secondOpen.nodes.filter((node) => node.props.className === 'automation-history-row-main')
    expect(rowsAfterSecond.map((row) => row.props['aria-expanded'])).toEqual([false, true])
    expect(text(secondOpen.nodes)).not.toContain('model-a')
    expect(text(secondOpen.nodes)).toContain('model-b')

    rowsAfterSecond[1].props.onClick()
    expect(detailNodes(view({ history }).nodes)).toHaveLength(0)

    // Switching the status filter (e.g. from 全部 to 成功) collapses any open detail.
    button(view({ history }).nodes, '全部')!.props.onClick()
    const allRows = view({ history }).nodes.filter((node) => node.props.className === 'automation-history-row-main')
    allRows[0].props.onClick()
    expect(text(view({ history }).nodes)).toContain('model-a')

    button(view({ history }).nodes, '成功')!.props.onClick()
    const afterSwitch = view({ history })
    expect(detailNodes(afterSwitch.nodes)).toHaveLength(0)
    expect(
      afterSwitch.nodes
        .filter((node) => node.props.className === 'automation-history-row-main')
        .every((row) => row.props['aria-expanded'] === false)
    ).toBe(true)
  })

  it('toggles only the selected date with an icon-only button and renders no day count', () => {
    const history = [
      entry({ id: 'today-ok' }),
      entry({ id: 'today-failed', outcome: 'failed' }),
      entry({ id: 'yesterday', timestamp: at(2026, 12, 7) })
    ]
    // Switch to 全部 so both today's ok and failed rows are present.
    button(view({ history }).nodes, '全部')!.props.onClick()

    const days = () => view({ history }).nodes
      .filter((node) => node.props.className === 'automation-history-group')
      .map((group) => {
        const nodes = elements(group.props.children)
        const toggle = nodes.find((node) => node.props.className === 'automation-history-group-toggle')!
        return {
          toggle,
          label: toggle.props['aria-label'],
          visibleText: text(toggle.props.children),
          expanded: toggle.props['aria-expanded'],
          count: nodes.find((node) => node.props.className === 'automation-history-count'),
          list: nodes.find((node) => node.type === 'ul' && node.props.className === 'automation-history'),
          rows: outcomes(nodes)
        }
      })

    const [today, yesterday] = days()
    expect(today).toMatchObject({
      label: '收起今天的执行记录', visibleText: '', expanded: true, count: undefined, rows: ['ok', 'failed']
    })
    expect(yesterday).toMatchObject({
      label: '收起昨天的执行记录', visibleText: '', expanded: true, count: undefined, rows: ['ok']
    })

    today.toggle.props.onClick()
    const [closed, unaffected] = days()
    expect(closed).toMatchObject({
      label: '展开今天的执行记录', visibleText: '', expanded: false, count: undefined, rows: []
    })
    expect(closed.list).toBeUndefined()
    expect(unaffected).toMatchObject({ label: '收起昨天的执行记录', expanded: true, count: undefined, rows: ['ok'] })

    closed.toggle.props.onClick()
    expect(days()[0]).toMatchObject({ label: '收起今天的执行记录', visibleText: '', expanded: true, rows: ['ok', 'failed'] })
  })

  it('turns clear into a confirm that focuses cancel, and Escape backs out from anywhere', () => {
    const history = [entry({ id: 'a' })]
    const onClear = vi.fn()
    const first = view({ history, onClear })
    expect(button(first.nodes, '清空')).toBeTruthy()
    expect(button(first.nodes, '确认清空')).toBeUndefined()
    expect(first.refs['清空'].focus).not.toHaveBeenCalled()
    button(first.nodes, '清空')!.props.onClick()

    const confirming = view({ history, onClear })
    expect(button(confirming.nodes, '清空')).toBeUndefined()
    expect(confirming.refs['取消'].focus).toHaveBeenCalledOnce()

    // Escape is captured on `document` for the whole page, so it works even when focus
    // sits on a row, and must not bubble on to the dialog's own Escape handling.
    expect(escapeListeners.map((entry) => entry.capture)).toEqual([true])
    const { preventDefault, stopPropagation } = pressEscape()
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(stopPropagation).toHaveBeenCalledOnce()

    const reset = view({ history, onClear })
    expect(button(reset.nodes, '确认清空')).toBeUndefined()
    expect(button(reset.nodes, '清空')).toBeTruthy()
    expect(reset.refs['清空'].focus).toHaveBeenCalledOnce()
    expect(onClear).not.toHaveBeenCalled()

    const idle = view({ history, onClear })
    expect(pressEscape().preventDefault).not.toHaveBeenCalled()

    button(idle.nodes, '清空')!.props.onClick()
    button(view({ history, onClear }).nodes, '确认清空')!.props.onClick()
    expect(onClear).toHaveBeenCalledOnce()
  })

  it('keeps the records and offers the confirm again when a clear is rejected', () => {
    const history = [entry({ id: 'a' })]
    const onClear = vi.fn()
    button(view({ history, onClear }).nodes, '清空')!.props.onClick()
    button(view({ history, onClear }).nodes, '确认清空')!.props.onClick()
    expect(onClear).toHaveBeenCalledOnce()

    // The parent keeps the list after a rejected clear; the page adds no error copy.
    const retry = view({ history, onClear })
    expect(button(retry.nodes, '清空')).toBeTruthy()
    expect(text(retry.nodes)).not.toContain('请重试')
  })

  it('puts the clear action and its focus back after four seconds without a click', () => {
    vi.useFakeTimers()
    const history = [entry({ id: 'a' })]
    button(view({ history }).nodes, '清空')!.props.onClick()
    const confirming = view({ history })
    expect(button(confirming.nodes, '确认清空')).toBeTruthy()
    expect(confirming.refs['取消'].focus).toHaveBeenCalledOnce()

    vi.advanceTimersByTime(4_000)
    const reset = view({ history })
    expect(button(reset.nodes, '确认清空')).toBeUndefined()
    expect(button(reset.nodes, '清空')).toBeTruthy()
    expect(reset.refs['清空'].focus).toHaveBeenCalledOnce()
  })

  it('hides the filter row entirely until there is something to show', () => {
    const empty = view({ history: [] })
    expect(pageNode(empty.nodes)).toBeTruthy()
    expect(empty.nodes.find((node) => node.props.className === 'automation-history-toolbar')).toBeUndefined()
    expect(text(empty.nodes)).toContain('暂无执行记录')
  })
})
