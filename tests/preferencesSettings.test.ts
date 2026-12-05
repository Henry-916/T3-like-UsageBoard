import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppPreferencesSnapshot } from '../src/shared/types'
import { PreferencesSettings, parseRateInput } from '../src/renderer/components/PreferencesSettings'

vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useState: (initial: unknown) => {
    const state = slot(() => ({ value: typeof initial === 'function' ? (initial as () => unknown)() : initial }))
    return [state.value, (value: unknown) => {
      state.value = typeof value === 'function' ? (value as (current: unknown) => unknown)(state.value) : value
    }]
  },
  useRef: (value: unknown) => slot(() => ({ current: value })),
  useId: () => `preferences-test-${cursor++}`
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

function snapshot(overrides: Partial<AppPreferencesSnapshot> = {}): AppPreferencesSnapshot {
  return {
    launchAtLogin: false,
    startToTray: true,
    showCurrencySwitch: true,
    currency: 'USD',
    customUsdToCnyRate: null,
    exchangeRate: { usdToCny: 7.25, source: 'live', fetchedAt: '2026-12-04T00:00:00.000Z' },
    ...overrides
  }
}

function setup(initial: AppPreferencesSnapshot | undefined) {
  let preferences = initial
  const onSave = vi.fn(async () => {})
  function render() {
    cursor = 0
    return elements(PreferencesSettings({ preferences, onSave }))
  }
  return {
    render,
    onSave,
    setPreferences: (next: AppPreferencesSnapshot | undefined) => { preferences = next }
  }
}

function rateInput(nodes: ReactElement<any>[]) {
  return nodes.find((node) => node.type === 'input' && node.props.className === 'preferences-rate-input')!
}

function phaseSwitch(nodes: ReactElement<any>[]) {
  return nodes.filter((node) => node.type === 'input' && node.props.role === 'switch')
}

function resetButton(nodes: ReactElement<any>[]) {
  return nodes.find((node) => node.type === 'button' && node.props['aria-label'] === '重置为默认汇率')
}

function buttonsOf(nodes: ReactElement<any>[]) {
  return nodes.filter((node) => node.type === 'button')
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

beforeEach(() => {
  slots.length = 0
  cursor = 0
})

describe('rate input parsing', () => {
  it.each([
    ['', { kind: 'auto' }],
    ['  ', { kind: 'auto' }],
    ['7.25', { kind: 'value', value: 7.25 }],
    [' 0.0004 ', { kind: 'value', value: 0.0004 }],
    ['1000', { kind: 'value', value: 1000 }],
    ['0', { kind: 'invalid' }],
    ['-3', { kind: 'invalid' }],
    ['1000.01', { kind: 'invalid' }],
    ['abc', { kind: 'invalid' }]
  ] as const)('parses %j', (input, expected) => {
    expect(parseRateInput(input)).toEqual(expected)
  })
})

describe('PreferencesSettings', () => {
  it('splits startup and cost display into two compact labelled blocks', () => {
    const { render } = setup(snapshot())
    const nodes = render()
    expect(nodes.filter((node) => node.props.className === 'preferences-group-title').map((node) => node.props.children))
      .toEqual(['启动', '费用显示'])
    expect(phaseSwitch(nodes).map((node) => node.props.checked)).toEqual([false, true, true])
    const labels = nodes.filter((node) => node.type === 'label' && node.props.className === 'preferences-label')
    expect(labels.map((node) => node.props.children)).toEqual(['开机自启', '启动到托盘', '显示币种切换', '自定义汇率'])
  })

  it('keeps only the label, the field and reset, with the automatic rate as the placeholder', () => {
    const { render } = setup(snapshot({
      exchangeRate: { usdToCny: 6.68063, source: 'live', fetchedAt: '2026-12-04T00:00:00.000Z' }
    }))
    const nodes = render()
    const row = nodes.find((node) => node.props.className?.includes('preferences-rate-row'))!
    expect(row.props.children).toHaveLength(2)
    expect(row.props.children[0].type).toBe('label')
    expect(row.props.children[1].props.className).toBe('preferences-rate-actions')
    expect(nodes.some((node) => node.props.className === 'preferences-rate-value')).toBe(false)
    expect(nodes.some((node) => node.props.className === 'preferences-rate-source')).toBe(false)
    expect(nodes.some((node) => typeof node.props.children === 'string' && node.props.children.includes('USD ≈'))).toBe(false)
    const input = rateInput(nodes)
    expect(input.props.placeholder).toBe('6.68')
    expect(input.props['aria-label']).toBe('自定义汇率（手动 USD 到 CNY）')
    expect(input.props.value).toBe('')
  })

  it('shows a manual rate in the field and keeps the automatic rate in the placeholder', () => {
    const { render } = setup(snapshot({ customUsdToCnyRate: 0.0004 }))
    const nodes = render()
    const input = rateInput(nodes)
    expect(input.props.value).toBe('0.0004')
    expect(input.props.placeholder).toBe('7.25')
  })

  it('saves each switch with a focused patch', async () => {
    const { render, onSave } = setup(snapshot())
    const switches = phaseSwitch(render())
    switches[0].props.onChange({ currentTarget: { checked: true } })
    expect(onSave).toHaveBeenNthCalledWith(1, { launchAtLogin: true })
    await settle()
    switches[1].props.onChange({ currentTarget: { checked: false } })
    expect(onSave).toHaveBeenNthCalledWith(2, { startToTray: false })
    await settle()
    switches[2].props.onChange({ currentTarget: { checked: false } })
    expect(onSave).toHaveBeenNthCalledWith(3, { showCurrencySwitch: false })
  })

  it('commits a manual rate on Enter and on blur', async () => {
    const { render, onSave } = setup(snapshot())
    const input = rateInput(render())
    const preventDefault = vi.fn()
    input.props.onChange({ currentTarget: { value: '7.4' } })
    rateInput(render()).props.onKeyDown({ key: 'Enter', preventDefault, nativeEvent: {} })
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(onSave).toHaveBeenCalledExactlyOnceWith({ customUsdToCnyRate: 7.4 })
    await settle()

    onSave.mockClear()
    const renamed = rateInput(render())
    renamed.props.onChange({ currentTarget: { value: '7.5' } })
    rateInput(render()).props.onBlur()
    expect(onSave).toHaveBeenCalledExactlyOnceWith({ customUsdToCnyRate: 7.5 })
  })

  it('rejects an out-of-range rate, keeps the text and describes the error', () => {
    const { render, onSave } = setup(snapshot())
    rateInput(render()).props.onChange({ currentTarget: { value: '0' } })
    const input = rateInput(render())
    input.props.onKeyDown({ key: 'Enter', preventDefault: vi.fn(), nativeEvent: {} })
    expect(onSave).not.toHaveBeenCalled()
    const nodes = render()
    const error = nodes.find((node) => node.props.role === 'alert')
    expect(error?.props.children).toBe('请输入大于 0 且不超过 1000 的汇率')
    const described = rateInput(nodes)
    expect(described.props['aria-invalid']).toBe(true)
    expect(described.props['aria-describedby']).toBe(error?.props.id)
    expect(described.props.value).toBe('0')
  })

  it('treats an emptied manual rate as automatic', () => {
    const { render, onSave } = setup(snapshot({ customUsdToCnyRate: 7.4 }))
    rateInput(render()).props.onChange({ currentTarget: { value: '' } })
    rateInput(render()).props.onBlur()
    expect(onSave).toHaveBeenCalledExactlyOnceWith({ customUsdToCnyRate: null })
  })

  it('disables reset while on the automatic rate with no draft', () => {
    const { render } = setup(snapshot())
    const reset = resetButton(render())
    expect(reset?.props.disabled).toBe(true)
    expect(reset?.props.title).toBe('重置为默认汇率')
    expect(buttonsOf(render()).some((node) => node.props['aria-label'] === '刷新汇率')).toBe(false)
  })

  it('resets a manual rate back to the automatic one', async () => {
    const s = setup(snapshot({ customUsdToCnyRate: 7.4 }))
    s.onSave.mockImplementationOnce(async () => { s.setPreferences(snapshot()) })
    const reset = resetButton(s.render())!
    expect(reset.props.disabled).toBe(false)
    const preventDefault = vi.fn()
    reset.props.onMouseDown({ preventDefault })
    expect(preventDefault).toHaveBeenCalledOnce()
    reset.props.onClick()
    expect(s.onSave).toHaveBeenCalledExactlyOnceWith({ customUsdToCnyRate: null })
    await settle()
    expect(rateInput(s.render()).props.value).toBe('')
  })

  it('clears an uncommitted draft without writing it', () => {
    const { render, onSave } = setup(snapshot())
    rateInput(render()).props.onChange({ currentTarget: { value: '8.1' } })
    const nodes = render()
    const reset = resetButton(nodes)!
    expect(reset.props.disabled).toBe(false)
    reset.props.onClick()
    expect(onSave).not.toHaveBeenCalled()
    expect(rateInput(render()).props.value).toBe('')
  })

  it('queues a reset behind a manual write that is still in flight', async () => {
    const { render, onSave } = setup(snapshot())
    let release!: () => void
    onSave.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve }))
    rateInput(render()).props.onChange({ currentTarget: { value: '8.1' } })
    rateInput(render()).props.onKeyDown({ key: 'Enter', preventDefault: vi.fn(), nativeEvent: {} })
    expect(onSave).toHaveBeenCalledExactlyOnceWith({ customUsdToCnyRate: 8.1 })
    const reset = resetButton(render())!
    expect(reset.props.disabled).toBe(false)
    // The snapshot is still automatic, yet reset still cancels the pending write.
    reset.props.onClick()
    expect(onSave).toHaveBeenCalledOnce()
    release()
    await settle()
    await settle()
    expect(onSave).toHaveBeenNthCalledWith(2, { customUsdToCnyRate: null })
  })

  it('keeps a newer draft when an earlier rate write settles', async () => {
    const { render, onSave } = setup(snapshot())
    let release!: () => void
    onSave.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve }))
    rateInput(render()).props.onChange({ currentTarget: { value: '7.4' } })
    rateInput(render()).props.onBlur()
    expect(onSave).toHaveBeenCalledExactlyOnceWith({ customUsdToCnyRate: 7.4 })
    rateInput(render()).props.onChange({ currentTarget: { value: '7.5' } })
    release()
    await settle()
    expect(rateInput(render()).props.value).toBe('7.5')
  })

  it('commits on blur even when focus moves straight to reset', () => {
    const { render, onSave } = setup(snapshot())
    rateInput(render()).props.onChange({ currentTarget: { value: '7.5' } })
    rateInput(render()).props.onBlur({ relatedTarget: resetButton(render())! })
    expect(onSave).toHaveBeenCalledExactlyOnceWith({ customUsdToCnyRate: 7.5 })
  })

  it('queues a following switch write behind a rate write instead of dropping it', async () => {
    const { render, onSave } = setup(snapshot())
    let release!: () => void
    onSave.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve }))
    rateInput(render()).props.onChange({ currentTarget: { value: '7.4' } })
    rateInput(render()).props.onBlur()
    expect(onSave).toHaveBeenCalledExactlyOnceWith({ customUsdToCnyRate: 7.4 })
    const launchSwitch = phaseSwitch(render())[0]
    expect(launchSwitch.props.disabled).toBeUndefined()
    launchSwitch.props.onChange({ currentTarget: { checked: true } })
    expect(onSave).toHaveBeenCalledOnce()
    release()
    await settle()
    expect(onSave).toHaveBeenNthCalledWith(2, { launchAtLogin: true })
  })

  it('keeps the typed rate when the write fails', async () => {
    const { render, onSave } = setup(snapshot())
    onSave.mockRejectedValueOnce(new Error('offline'))
    rateInput(render()).props.onChange({ currentTarget: { value: '7.6' } })
    rateInput(render()).props.onKeyDown({ key: 'Enter', preventDefault: vi.fn(), nativeEvent: {} })
    await settle()
    const nodes = render()
    expect(rateInput(nodes).props.value).toBe('7.6')
    expect(nodes.find((node) => node.props.role === 'alert')?.props.children).toBe('无法保存偏好设置，请重试。')
  })

  it('shows a loading line until the snapshot arrives', () => {
    const { render } = setup(undefined)
    const nodes = render()
    const status = nodes.find((node) => node.props.role === 'status')!
    expect(status.props.children).toBe('正在读取偏好设置…')
    expect(nodes.some((node) => node.type === 'input')).toBe(false)
  })
})
