import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppPreferencesSnapshot } from '../src/shared/types'
import { PreferencesSettings, parseRateInput, rateSourceLabel } from '../src/renderer/components/PreferencesSettings'
import { Segmented } from '../src/renderer/components/TopBar'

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
    currency: 'USD',
    customUsdToCnyRate: null,
    exchangeRate: { usdToCny: 7.25, source: 'live', fetchedAt: '2026-12-04T00:00:00.000Z' },
    ...overrides
  }
}

function setup(initial: AppPreferencesSnapshot | undefined) {
  let preferences = initial
  const onSave = vi.fn(async () => {})
  const onRefreshRate = vi.fn(async () => {})
  function render() {
    cursor = 0
    return elements(PreferencesSettings({ preferences, onSave, onRefreshRate }))
  }
  return {
    render,
    onSave,
    onRefreshRate,
    setPreferences: (next: AppPreferencesSnapshot | undefined) => { preferences = next }
  }
}

function rateInput(nodes: ReactElement<any>[]) {
  return nodes.find((node) => node.type === 'input' && node.props.className === 'preferences-rate-input')!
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

  it('names the source used by the shown rate', () => {
    expect(rateSourceLabel(snapshot())).toBe('自动')
    expect(rateSourceLabel(snapshot({ exchangeRate: { usdToCny: 7.25, source: 'fallback', fetchedAt: null } }))).toBe('离线默认')
    expect(rateSourceLabel(snapshot({ customUsdToCnyRate: 7.4 }))).toBe('手动')
  })
})

describe('PreferencesSettings', () => {
  it('splits startup and cost display into two compact labelled blocks', () => {
    const { render } = setup(snapshot())
    const nodes = render()
    expect(nodes.filter((node) => node.props.className === 'preferences-group-title').map((node) => node.props.children))
      .toEqual(['启动', '费用显示'])
    const switches = nodes.filter((node) => node.type === 'input' && node.props.role === 'switch')
    expect(switches.map((node) => node.props.checked)).toEqual([false, true])
    const labels = nodes.filter((node) => node.type === 'label' && node.props.className === 'preferences-label')
    expect(labels.map((node) => node.props.children)).toEqual(['开机自启', '启动到托盘', '参考汇率'])
    const currency = nodes.find((node) => node.type === Segmented)!
    expect(currency.props).toMatchObject({ label: '显示币种', value: 'USD' })
  })

  it('shows the effective rate with its source and the automatic rate as the placeholder', () => {
    const { render } = setup(snapshot())
    const nodes = render()
    const value = nodes.find((node) => node.props.className === 'preferences-rate-value')!
    expect([value.props.children].flat()).toContain('1 USD ≈ 7.25 CNY')
    expect(value.props.children[1].props.children).toBe('自动')
    expect(rateInput(nodes).props.placeholder).toBe('7.25')
  })

  it('keeps significant digits for a tiny manual rate instead of showing zero', () => {
    const { render } = setup(snapshot({ customUsdToCnyRate: 0.0004 }))
    const nodes = render()
    const value = nodes.find((node) => node.props.className === 'preferences-rate-value')!
    expect([value.props.children].flat()).toContain('1 USD ≈ 0.0004 CNY')
    expect([value.props.children].flat()).not.toContain('1 USD ≈ 0.00 CNY')
    expect(rateInput(nodes).props.value).toBe('0.0004')
  })

  it('saves each switch with a focused patch', async () => {
    const { render, onSave } = setup(snapshot())
    const switches = render().filter((node) => node.type === 'input' && node.props.role === 'switch')
    switches[0].props.onChange({ currentTarget: { checked: true } })
    expect(onSave).toHaveBeenNthCalledWith(1, { launchAtLogin: true })
    await settle()
    switches[1].props.onChange({ currentTarget: { checked: false } })
    expect(onSave).toHaveBeenNthCalledWith(2, { startToTray: false })
  })

  it('saves the currency from the segmented control only when it changes', () => {
    const { render, onSave } = setup(snapshot())
    const currency = render().find((node) => node.type === Segmented)!
    currency.props.onChange('USD')
    expect(onSave).not.toHaveBeenCalled()
    currency.props.onChange('CNY')
    expect(onSave).toHaveBeenCalledExactlyOnceWith({ currency: 'CNY' })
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

  it('restores the automatic rate without committing the edited draft first', () => {
    const { render, onSave } = setup(snapshot({ customUsdToCnyRate: 7.4 }))
    rateInput(render()).props.onChange({ currentTarget: { value: '8.1' } })
    const nodes = render()
    const restore = buttonsOf(nodes).find((node) => node.props.children === '恢复自动')!
    const preventDefault = vi.fn()
    restore.props.onMouseDown({ preventDefault })
    expect(preventDefault).toHaveBeenCalledOnce()
    // The mousedown must not reach the input's blur, so no manual 8.1 write happens.
    expect(onSave).not.toHaveBeenCalled()
    restore.props.onClick()
    expect(onSave).toHaveBeenCalledExactlyOnceWith({ customUsdToCnyRate: null })
  })

  it('offers a refresh only in automatic mode and calls it', async () => {
    const automatic = setup(snapshot())
    const refresh = buttonsOf(automatic.render()).find((node) => node.props['aria-label'] === '刷新汇率')!
    expect(refresh).toBeDefined()
    refresh.props.onClick()
    expect(automatic.onRefreshRate).toHaveBeenCalledOnce()
    await settle()

    const manual = setup(snapshot({ customUsdToCnyRate: 7.4 }))
    expect(buttonsOf(manual.render()).some((node) => node.props['aria-label'] === '刷新汇率')).toBe(false)
  })

  it('queues a following switch write behind a rate write instead of dropping it', async () => {
    const { render, onSave } = setup(snapshot())
    let release!: () => void
    onSave.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve }))
    rateInput(render()).props.onChange({ currentTarget: { value: '7.4' } })
    rateInput(render()).props.onBlur()
    expect(onSave).toHaveBeenCalledExactlyOnceWith({ customUsdToCnyRate: 7.4 })
    const launchSwitch = render().filter((node) => node.type === 'input' && node.props.role === 'switch')[0]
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
