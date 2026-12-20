import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { filterPricePresets, filterModelCandidates, parseRows, applyPresetToRow, PriceOverridesDialog, PriceOverridesPanel } from '../src/renderer/components/PriceOverridesDialog'
import type { PriceRow, PriceTierDraft } from '../src/renderer/components/PriceOverridesDialog'
import { UsageDialog } from '../src/renderer/components/UsageDialog'
import type { PricePreset, PricingSettings } from '../src/shared/types'

// No DOM environment is installed; run the component's callbacks and commit
// the option ref before layout effects, as the renderer would.
vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useState: <T,>(initial: T) => {
    const slot = useSlot(() => ({ value: initial }))
    return [slot.value, (next: T | ((value: T) => T)) => {
      slot.value = typeof next === 'function' ? (next as (value: T) => T)(slot.value) : next
    }]
  },
  useRef: <T,>(current: T) => useSlot(() => ({ current })),
  useId: () => `test-${cursor++}`,
  useCallback: <T,>(callback: T) => callback,
  useEffectEvent: <T,>(callback: (event: T) => void) => {
    const slot = useSlot(() => ({ current: callback, invoke: (event: T) => slot.current(event) }))
    slot.current = callback
    return slot.invoke
  },
  useMemo: <T,>(compute: () => T, deps: readonly unknown[]) => {
    const slot = useSlot(() => ({ value: compute(), deps }))
    if (depsChanged(slot.deps, deps)) {
      slot.value = compute()
      slot.deps = deps
    }
    return slot.value
  },
  useEffect: (effect: () => void, deps: readonly unknown[]) => queueEffect(effects, effect, deps),
  useLayoutEffect: (effect: () => void, deps: readonly unknown[]) => queueEffect(layoutEffects, effect, deps)
}))
// The settings page portals its fixed action bar into the host footer.
vi.mock('react-dom', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-dom')>(),
  createPortal: (children: ReactNode) => children
}))

let cursor = 0
const slots: unknown[] = []
const effects: (() => void)[] = []
const layoutEffects: (() => void)[] = []

function useSlot<T>(init: () => T): T {
  const index = cursor++
  if (!(index in slots)) slots[index] = init()
  return slots[index] as T
}

function depsChanged(previous: readonly unknown[], next: readonly unknown[]) {
  return next.length !== previous.length || next.some((dep, index) => !Object.is(dep, previous[index]))
}

function queueEffect(queue: (() => void)[], effect: () => void, deps: readonly unknown[]) {
  const slot = useSlot(() => ({ deps: undefined as readonly unknown[] | undefined }))
  if (!slot.deps || depsChanged(slot.deps, deps)) {
    slot.deps = deps
    queue.push(effect)
  }
}

type TestProps = {
  children?: ReactNode
  className?: string
  role?: string
  title?: string
  id?: string
  popover?: string
  placeholder?: string
  spellCheck?: boolean
  autoComplete?: string
  'aria-label'?: string
  'aria-hidden'?: boolean
  'aria-selected'?: boolean
  'aria-activedescendant'?: string
  'aria-checked'?: boolean
  'aria-expanded'?: boolean
  'aria-autocomplete'?: string
  'aria-controls'?: string
  size?: number
  'data-placement'?: string
  disabled?: boolean
  tabIndex?: number
  value?: string
  list?: string
  colSpan?: number
  inputMode?: string
  style?: Record<string, unknown>
  ref?: { current: unknown } | ((node: unknown) => void)
  onChange?: (event: { target: { value: string } }) => void
  onClick?: (event: { currentTarget: HTMLButtonElement }) => void
  onFocus?: (event: { currentTarget: HTMLButtonElement }) => void
  onBlur?: (event?: { relatedTarget?: unknown }) => void
  onPointerDown?: (event: { preventDefault: () => void }) => void
  onKeyDown?: (event: {
    key: string
    preventDefault: () => void
    stopPropagation?: () => void
    nativeEvent?: { isComposing?: boolean }
  }) => void
  onKeyDownCapture?: (event: {
    key: string
    preventDefault: () => void
    stopPropagation?: () => void
  }) => void
  onScroll?: () => void
  onPointerLeave?: () => void
  onPointerEnter?: (event: {
    stopPropagation?: () => void
    target?: unknown
    currentTarget: {
      getBoundingClientRect: () => { left: number; right?: number; top: number; bottom: number; width?: number }
      querySelector?: (selector: string) => { scrollWidth: number; clientWidth: number } | null
    }
  }) => void
}

function elements(node: ReactNode): ReactElement<TestProps>[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!isValidElement<TestProps>(node)) return []
  return [node, ...elements(node.props.children)]
}

type DialogProps = Parameters<typeof PriceOverridesDialog>[0]

function render(commit?: (nodes: ReactElement<TestProps>[]) => void, props: Partial<DialogProps> = {}) {
  cursor = 0
  const nodes = elements(PriceOverridesDialog({ models: [], onClose: vi.fn(), onSaved: vi.fn(), ...props }))
  commit?.(nodes)
  layoutEffects.splice(0).forEach((effect) => effect())
  effects.splice(0).forEach((effect) => effect())
  return nodes
}

const settings = { priceOverrides: { custom: { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2 } } }
const presets: PricePreset[] = Array.from({ length: 10 }, (_, index) => ({
  id: `preset-${index}`, modelId: `provider/model-${index}`, label: `Preset ${index}`,
  source: 'models.dev', providerLabel: 'Provider',
  inputCostPerMillionTokens: 3, outputCostPerMillionTokens: 4
}))

function mockApi(presetResult: Promise<PricePreset[]>, settingsValue: PricingSettings = settings,
  savePricingSettings = vi.fn<(value: PricingSettings) => Promise<void>>(() => Promise.resolve())) {
  vi.stubGlobal('window', {
    usageApi: {
      getPricingSettings: () => Promise.resolve(settingsValue),
      getPricePresets: () => presetResult,
      savePricingSettings
    }
  })
  return savePricingSettings
}

function openPicker(nodes: ReactElement<TestProps>[], anchor = {} as HTMLButtonElement) {
  nodes.find(({ props }) => props.className === 'price-preset-trigger')!
    .props.onClick!({ currentTarget: anchor })
}

function press(nodes: ReactElement<TestProps>[], key: string) {
  const preventDefault = vi.fn()
  nodes.find(({ props }) => props.className === 'preset-picker-menu')!.props.onKeyDown!({ key, preventDefault })
  return preventDefault
}

afterEach(() => {
  slots.length = 0
  vi.unstubAllGlobals()
})

describe('PriceOverridesDialog preset picker', () => {
  it('puts the preset column after all four rates and before removal', async () => {
    mockApi(Promise.resolve(presets))
    render()
    await Promise.resolve()
    const nodes = render()
    expect(nodes.filter(({ type }) => type === 'col').map(({ props }) => props.className)).toEqual([
      'price-model-col', undefined, undefined, undefined, undefined, 'price-preset-col', 'price-delete-col'
    ])
    expect(nodes.filter(({ type }) => type === 'th').map(({ props }) =>
      typeof props.children === 'string' ? props.children : elements(props.children)[0]?.props.children
    )).toEqual(['模型 ID', '输入', '输出', '缓存读取', '缓存创建', '预设', '移除模型'])
    expect(nodes.filter(({ type }) => type === 'td').map(({ props }) => {
      const child = elements(props.children)[0]?.props
      if (child?.className === 'price-model-line') {
        const inner = elements(child.children)[0]?.props
        return inner?.['aria-label'] ?? inner?.children
      }
      return child?.['aria-label'] ?? (child?.className === 'price-preset-trigger' ? 'preset' : child?.children)
    })).toEqual(['custom', 'custom 输入单价', 'custom 输出单价', 'custom 缓存读取单价',
      'custom 缓存创建单价', 'preset', '移除 custom'])
    expect(elements(nodes.find(({ props }) => props.className === 'price-preset-trigger')!.props.children)[0]!
      .props.children).toBe('选择预设')
  })

  it('only fills the four rates and never overwrites the model id', () => {
    const preset = { ...presets[0]!, cacheReadCostPerMillionTokens: 0.5, cacheWriteCostPerMillionTokens: 0.75 }
    expect(applyPresetToRow({ id: 1, model: '', rates: {}, isNew: true }, preset)).toEqual({
      id: 1, model: '', isNew: true,
      rates: {
        inputCostPerMillionTokens: '3', outputCostPerMillionTokens: '4',
        cacheReadCostPerMillionTokens: '0.5', cacheWriteCostPerMillionTokens: '0.75'
      }
    })
    expect(applyPresetToRow({ id: 2, model: 'private/relay', rates: {} }, preset).model).toBe('private/relay')
  })

  it('carries peak multipliers from a preset and clears them when a fixed preset is chosen', () => {
    const multipliers = [{
      when: { utc_hours: { gte: '14:00' } },
      factor: 0.5
    }]
    const row = applyPresetToRow({ id: 3, model: 'custom/deepseek', rates: {} }, {
      ...presets[0]!, multipliers
    })
    expect(row).toMatchObject({ multipliers, multipliersEnabled: true })
    expect(applyPresetToRow(row, presets[1]!)).toEqual({
      id: 3, model: 'custom/deepseek',
      rates: {
        inputCostPerMillionTokens: '3', outputCostPerMillionTokens: '4',
        cacheReadCostPerMillionTokens: '', cacheWriteCostPerMillionTokens: ''
      }
    })
  })

  it('renders each preset option as a single provider/model line', async () => {
    mockApi(Promise.resolve(presets))
    render()
    await Promise.resolve()
    openPicker(render())
    render().find(({ props }) => props.className?.split(' ').includes('preset-picker-search'))!
      .props.onChange!({ target: { value: '' } })
    const nodes = render()
    const mains = nodes.filter(({ props }) => props.className === 'preset-option-main')
    expect(mains).toHaveLength(presets.length)
    for (const [index, main] of mains.entries()) {
      const children = elements(main.props.children)
      expect(children).toHaveLength(1)
      expect(children[0]!.type).toBe('strong')
      expect(children[0]!.props.children).toBe(presets[index]!.modelId)
    }
  })

  it('aligns the popover to the trigger right edge, expands downward, and snaps height to whole rows', async () => {
    mockApi(Promise.resolve(presets))
    let reposition: (() => void) | undefined
    Object.assign(window, {
      innerWidth: 800, innerHeight: 600,
      addEventListener: vi.fn((type: string, listener: () => void) => {
        if (type === 'resize') reposition = listener
      })
    })
    render()
    await Promise.resolve()
    let anchorRect = { left: 604, right: 700, top: 40, bottom: 70 }
    openPicker(render(), {
      getBoundingClientRect: () => anchorRect
    } as HTMLButtonElement)
    const listStyle = { maxHeight: '' }
    const panel = {
      style: { width: '', maxHeight: '', left: '', top: '' },
      matches: vi.fn(() => true),
      querySelector: () => ({ style: listStyle }),
      getBoundingClientRect: () => ({ height: 200 })
    }
    render((nodes) => {
      const menu = nodes.find(({ props }) => props.className === 'preset-picker-menu')!
      Object.assign(menu.props.ref!, { current: panel })
    })
    expect(panel.style).toEqual({ width: '560px', maxHeight: '342px', left: '140px', top: '74px' })
    expect(listStyle.maxHeight).toBe('286px')
    anchorRect = { left: 204, right: 300, top: 40, bottom: 70 }
    reposition!()
    expect(panel.style.left).toBe('8px')

    // Even when remaining height below (<360px) is smaller than space above, keep expanding downward.
    Object.assign(window, { innerHeight: 727 })
    anchorRect = { left: 604, right: 700, top: 375, bottom: 405 }
    reposition!()
    // 310px is exactly eight 30px rows plus seven 2px gaps and the 56px chrome.
    expect(panel.style).toEqual({ width: '560px', maxHeight: '310px', left: '140px', top: '409px' })
    expect(listStyle.maxHeight).toBe('254px')

    // A short viewport keeps at least three whole rows and lifts the menu upward.
    Object.assign(window, { innerHeight: 400 })
    anchorRect = { left: 604, right: 700, top: 300, bottom: 330 }
    reposition!()
    expect(panel.style).toEqual({ width: '560px', maxHeight: '150px', left: '140px', top: '242px' })
    expect(listStyle.maxHeight).toBe('94px')
    expect((Number.parseInt(panel.style.maxHeight, 10) - 56 + 2) % 32).toBe(0)

    // Below 166px the menu still clamps inside the viewport instead of overflowing.
    Object.assign(window, { innerHeight: 150 })
    reposition!()
    expect(panel.style.maxHeight).toBe('134px')
    expect(listStyle.maxHeight).toBe('78px')
    expect(Number.parseInt(panel.style.maxHeight, 10)).toBeLessThanOrEqual(150 - 16)
  })

  it('finds aliases in a normal search', () => {
    const official: PricePreset = {
      ...presets[0], modelId: 'deepseek/deepseek-v4.1-flash-1017',
      label: 'DeepSeek V4.1 Flash', providerLabel: 'DeepSeek', aliases: ['deepseek-flash']
    }
    const choices = [presets[1], official]
    expect(filterPricePresets(choices, 'DEEPSEEK-FLASH DeepSeek')).toEqual([official])
  })

  it('prefills the row model and selects it only once when the picker opens', async () => {
    mockApi(Promise.resolve(presets))
    Object.assign(window, {
      innerWidth: 800, innerHeight: 600, addEventListener: vi.fn(), removeEventListener: vi.fn()
    })
    render()
    await Promise.resolve()
    const input = { focus: vi.fn(), select: vi.fn() }
    const menu = {
      style: { width: '', maxHeight: '', left: '', top: '' },
      matches: vi.fn(() => true),
      showPopover: vi.fn(),
      hidePopover: vi.fn()
    }
    const commit = (nodes: ReactElement<TestProps>[]) => {
      const menuNode = nodes.find(({ props }) => props.className === 'preset-picker-menu')
      if (menuNode) Object.assign(menuNode.props.ref!, { current: menu })
      const search = nodes.find(({ props }) => props.className?.split(' ').includes('preset-picker-search'))
      if (search) Object.assign(search.props.ref!, { current: input })
    }
    openPicker(render(), {
      getBoundingClientRect: () => ({ left: 604, right: 700, top: 40, bottom: 70 })
    } as HTMLButtonElement)
    let nodes = render(commit)
    const search = () => nodes.find(({ props }) => props.className?.split(' ').includes('preset-picker-search'))!
    expect(search().props.value).toBe('custom')
    expect(input.focus).toHaveBeenCalledOnce()
    expect(input.select).toHaveBeenCalledOnce()

    // Typing changes the filtered list but must not repeat focus() or select().
    search().props.onChange!({ target: { value: 'model-1' } })
    nodes = render(commit)
    expect(search().props.value).toBe('model-1')
    expect(input.focus).toHaveBeenCalledOnce()
    expect(input.select).toHaveBeenCalledOnce()
  })

  it('renders a custom clear button only for a non-empty search and keeps the input focused', async () => {
    mockApi(Promise.resolve(presets))
    Object.assign(window, {
      innerWidth: 800, innerHeight: 600, addEventListener: vi.fn(), removeEventListener: vi.fn()
    })
    render()
    await Promise.resolve()
    const input = { focus: vi.fn(), select: vi.fn() }
    const menu = {
      style: { width: '', maxHeight: '', left: '', top: '' },
      matches: vi.fn(() => true),
      showPopover: vi.fn(),
      hidePopover: vi.fn()
    }
    const commit = (nodes: ReactElement<TestProps>[]) => {
      const menuNode = nodes.find(({ props }) => props.className === 'preset-picker-menu')
      if (menuNode) Object.assign(menuNode.props.ref!, { current: menu })
      const search = nodes.find(({ props }) => props.className?.split(' ').includes('preset-picker-search'))
      if (search) Object.assign(search.props.ref!, { current: input })
    }
    openPicker(render(), {
      getBoundingClientRect: () => ({ left: 604, right: 700, top: 40, bottom: 70 })
    } as HTMLButtonElement)
    let nodes = render(commit)
    const clear = () => nodes.find(({ props }) => props.className === 'preset-picker-clear')

    // The prefilled row model renders the custom hit area inside the search wrapper.
    expect(nodes.some(({ props }) => props.className === 'preset-picker-search-wrap')).toBe(true)
    expect(clear()?.props['aria-label']).toBe('清空搜索')
    expect(clear()?.props.tabIndex).toBe(-1)
    const icon = elements(clear()!.props.children)[0]!
    expect(icon.props.size).toBe(14)
    expect(icon.props['aria-hidden']).toBeTruthy()

    // Pointer down must not blur the input before the click clears it.
    const preventDefault = vi.fn()
    clear()!.props.onPointerDown!({ preventDefault })
    expect(preventDefault).toHaveBeenCalledOnce()

    clear()!.props.onClick!({} as { currentTarget: HTMLButtonElement })
    nodes = render(commit)
    expect(nodes.find(({ props }) => props.className?.split(' ').includes('preset-picker-search'))!.props.value).toBe('')
    expect(clear()).toBeUndefined()
    expect(nodes.some(({ props }) => props.className === 'preset-picker-empty')).toBe(false)
    expect(input.focus).toHaveBeenCalledTimes(2)
    expect(input.select).toHaveBeenCalledOnce()
  })

  it('cancels Enter on an empty search instead of submitting the form', async () => {
    mockApi(Promise.resolve(presets))
    render()
    await Promise.resolve()
    openPicker(render())
    render().find(({ props }) => props.className?.split(' ').includes('preset-picker-search'))!
      .props.onChange!({ target: { value: 'no-match' } })
    const nodes = render()
    expect(nodes.some(({ props }) => props.className === 'preset-picker-empty')).toBe(true)
    expect(press(nodes, 'Enter')).toHaveBeenCalledOnce()
  })

  it('keeps options out of the tab order and scrolls the selected option on arrow navigation', async () => {
    mockApi(Promise.resolve(presets))
    render()
    await Promise.resolve()
    openPicker(render())
    render().find(({ props }) => props.className?.split(' ').includes('preset-picker-search'))!
      .props.onChange!({ target: { value: '' } })
    const options = presets.map(() => ({ scrollIntoView: vi.fn() }))
    const commit = (nodes: ReactElement<TestProps>[]) => {
      const candidates = nodes.filter(({ props }) => props.role === 'option')
      expect(candidates.map(({ props }) => props.tabIndex)).toEqual(presets.map(() => -1))
      const index = candidates.findIndex(({ props }) => props['aria-selected'])
      const ref = candidates[index]?.props.ref
      if (ref && typeof ref !== 'function') ref.current = options[index]!
    }
    let nodes = render(commit)
    for (let index = 1; index <= 8; index++) {
      expect(press(nodes, 'ArrowDown')).toHaveBeenCalledOnce()
      nodes = render(commit)
      expect(options[index]!.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
    }
    options[7]!.scrollIntoView.mockClear()
    expect(press(nodes, 'ArrowUp')).toHaveBeenCalledOnce()
    render(commit)
    expect(options[7]!.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
  })

  it('allows manual edits before presets finish and preserves those edits when presets arrive', async () => {
    let resolvePresets!: (loaded: PricePreset[]) => void
    mockApi(new Promise((resolve) => { resolvePresets = resolve }))
    render()
    await Promise.resolve()
    const rate = (nodes: ReactElement<TestProps>[]) => nodes.find(({ props }) => props['aria-label'] === 'custom 输入单价')!.props
    const trigger = (nodes: ReactElement<TestProps>[]) => nodes.find(({ props }) => props.className === 'price-preset-trigger')!.props
    let nodes = render()
    expect(trigger(nodes).disabled).toBe(true)
    expect(rate(nodes)).toMatchObject({ disabled: false, value: '1' })
    rate(nodes).onChange!({ target: { value: '5' } })
    nodes = render()
    expect(nodes.find(({ type, props }) => type === 'button' && props.className?.includes('primary-action'))?.props.disabled).toBe(false)

    resolvePresets(presets)
    await Promise.resolve()
    nodes = render()
    expect(trigger(nodes).disabled).toBe(false)
    expect(rate(nodes).value).toBe('5')
  })

  function choice(overrides: Partial<PricePreset> & Pick<PricePreset, 'modelId'>): PricePreset {
    return {
      id: `models.dev:${overrides.modelId}`,
      label: overrides.modelId,
      providerLabel: 'Provider',
      source: 'models.dev',
      inputCostPerMillionTokens: 1,
      outputCostPerMillionTokens: 2,
      ...overrides
    }
  }

  const channels: PricePreset[] = [
    choice({ modelId: 'moonshotai/kimi-k3', providerId: 'moonshotai', providerRank: 5,
      popularity: 9, primary: true, isCanonicalOwner: true, canonicalId: 'moonshotai/kimi-k3' }),
    choice({ modelId: 'alibaba-cn/kimi-k3', providerId: 'alibaba-cn', providerRank: 16,
      popularity: 8, primary: false, canonicalId: 'moonshotai/kimi-k3' }),
    choice({ modelId: 'openrouter/kimi-k3', providerId: 'openrouter', providerRank: 23,
      popularity: 10, primary: false, canonicalId: 'moonshotai/kimi-k3' }),
    choice({ modelId: 'deepseek/deepseek-v4.1-flash-1017', providerId: 'deepseek', providerRank: 3,
      popularity: 9.5, primary: true, isCanonicalOwner: true, canonicalId: 'deepseek/deepseek-v4.1-flash-1017' }),
    choice({ modelId: 'alibaba-cn/deepseek-v4.1-flash', providerId: 'alibaba-cn', providerRank: 16,
      popularity: 9.4, primary: false, canonicalId: 'deepseek/deepseek-v4.1-flash' })
  ]

  it('collapses to primary representatives and sorts them by popularity on an empty row', () => {
    expect(filterPricePresets(channels, '').map(({ modelId }) => modelId)).toEqual([
      'deepseek/deepseek-v4.1-flash-1017', 'moonshotai/kimi-k3'
    ])
  })

  it('round-robins the first two non-derived flagships of headline vendors on an empty row', () => {
    const browse = [
      choice({ modelId: 'openai/gpt-a', providerId: 'openai', providerRank: 0,
        popularity: 10, primary: true, isCanonicalOwner: true }),
      choice({ modelId: 'openai/gpt-b', providerId: 'openai', providerRank: 0,
        popularity: 9, primary: true, isCanonicalOwner: true }),
      choice({ modelId: 'openai/gpt-a-free', providerId: 'openai', providerRank: 0,
        popularity: 99, primary: true, isCanonicalOwner: true, derived: true }),
      choice({ modelId: 'anthropic/claude-a', providerId: 'anthropic', providerRank: 1,
        popularity: 1, primary: true, isCanonicalOwner: true }),
      choice({ modelId: 'anthropic/claude-b', providerId: 'anthropic', providerRank: 1,
        popularity: 0.5, primary: true, isCanonicalOwner: true }),
      choice({ modelId: 'google/gemini-a', providerId: 'google', providerRank: 2,
        popularity: 5, primary: true, isCanonicalOwner: true }),
      choice({ modelId: 'siliconflow/some-model', providerId: 'siliconflow', providerRank: 18,
        popularity: 100, primary: true }),
    ]
    expect(filterPricePresets(browse, '').map(({ modelId }) => modelId)).toEqual([
      'openai/gpt-a', 'anthropic/claude-a', 'google/gemini-a',
      'openai/gpt-b', 'anthropic/claude-b',
      'openai/gpt-a-free', 'siliconflow/some-model'
    ])
  })

  it('matches across separators and ranks exact ids ahead of their variants', () => {
    const search = [
      choice({ modelId: 'zai/glm-5.3-flash', providerId: 'zai', providerRank: 6,
        popularity: 20, primary: true }),
      choice({ modelId: 'zai/glm-5.3', providerId: 'zai', providerRank: 6,
        popularity: 5, primary: true }),
      choice({ modelId: 'zai/glm-5.3-flashx', providerId: 'zai', providerRank: 6,
        popularity: 30, primary: true, derived: true }),
      choice({ modelId: 'anthropic/claude-opus-5-5', providerId: 'anthropic', providerRank: 1,
        popularity: 1, primary: true }),
      choice({ modelId: 'anthropic/claude-opus-5-5-fast', providerId: 'anthropic', providerRank: 1,
        popularity: 0.5, primary: true }),
      choice({ modelId: 'openai/gpt-6.2', providerId: 'openai', providerRank: 0,
        popularity: 1, primary: true }),
    ]
    expect(filterPricePresets(search, 'glm-5.3').map(({ modelId }) => modelId)).toEqual([
      'zai/glm-5.3', 'zai/glm-5.3-flash', 'zai/glm-5.3-flashx'
    ])
    expect(filterPricePresets(search, 'glm53').map(({ modelId }) => modelId)).toEqual([
      'zai/glm-5.3-flash', 'zai/glm-5.3', 'zai/glm-5.3-flashx'
    ])
    expect(filterPricePresets(search, 'opus 5.5')[0]?.modelId).toBe('anthropic/claude-opus-5-5')
    expect(filterPricePresets(search, 'opus55')[0]?.modelId).toBe('anthropic/claude-opus-5-5')
    expect(filterPricePresets(search, 'gpt6.2')[0]?.modelId).toBe('openai/gpt-6.2')
  })

  it('recalls slash queries by model name and ranks same-channel matches first', () => {
    expect(filterPricePresets(channels, 'alibaba-cn/kimi-k3').map(({ modelId }) => modelId)).toEqual([
      'alibaba-cn/kimi-k3', 'moonshotai/kimi-k3', 'openrouter/kimi-k3'
    ])
    expect(filterPricePresets(channels, 'opencsg/kimi-k3').map(({ modelId }) => modelId)).toEqual([
      'moonshotai/kimi-k3', 'alibaba-cn/kimi-k3', 'openrouter/kimi-k3'
    ])
    expect(filterPricePresets(channels, 'alibaba-cn/deepseek-v4.1-flash-1017').map(({ modelId }) => modelId)).toEqual([
      'alibaba-cn/deepseek-v4.1-flash', 'deepseek/deepseek-v4.1-flash-1017'
    ])
  })

  it('reuses indexed preset fields across ordinary and qualified searches for the same array', () => {
    const aliases = vi.fn(() => ['alias-model'])
    const preset = choice({ modelId: 'example/example-model', providerId: 'example' })
    Object.defineProperty(preset, 'aliases', { get: aliases })
    const items = [preset]
    expect(filterPricePresets(items, 'alias')).toEqual([preset])
    const indexedReads = aliases.mock.calls.length
    expect(indexedReads).toBeGreaterThan(0)
    expect(filterPricePresets(items, 'example/alias-model')).toEqual([preset])
    expect(aliases).toHaveBeenCalledTimes(indexedReads)
    filterPricePresets([...items], 'alias')
    expect(aliases.mock.calls.length).toBeGreaterThan(indexedReads)
  })

  it('strips snapshot and -free suffixes when recalling a channel model', () => {
    const picks = [
      choice({ modelId: 'opencode/deepseek-v4.1-flash', providerId: 'opencode', providerRank: 24,
        popularity: 4, primary: false, canonicalId: 'deepseek/deepseek-v4.1-flash' }),
      choice({ modelId: 'deepseek/deepseek-v4.1-flash-1017', providerId: 'deepseek', providerRank: 3,
        popularity: 9.5, primary: true, isCanonicalOwner: true, canonicalId: 'deepseek/deepseek-v4.1-flash-1017' })
    ]
    expect(filterPricePresets(picks, 'opencode/deepseek-v4.1-flash-free').map(({ modelId }) => modelId)).toEqual([
      'opencode/deepseek-v4.1-flash', 'deepseek/deepseek-v4.1-flash-1017'
    ])
  })

  it('prefers primary models for a bare search and narrows a named channel', () => {
    expect(filterPricePresets(channels, 'kimi').map(({ modelId }) => modelId)).toEqual([
      'moonshotai/kimi-k3', 'openrouter/kimi-k3', 'alibaba-cn/kimi-k3'
    ])
    expect(filterPricePresets(channels, 'openrouter kimi').map(({ modelId }) => modelId)).toEqual([
      'openrouter/kimi-k3'
    ])
    expect(filterPricePresets(channels, 'alibaba-cn kimi').map(({ modelId }) => modelId)).toEqual([
      'alibaba-cn/kimi-k3'
    ])

    // Searching a token that also appears inside a gateway id (e.g. "code" in "opencode")
    // must not demote primary models below third-party resales.
    const mixed = [
      choice({ modelId: 'opencode/kimi-k3', providerId: 'opencode', providerRank: 24,
        popularity: 50, primary: false, canonicalId: 'moonshotai/kimi-k3' }),
      choice({ modelId: 'moonshotai/kimi-k2.7-code', providerId: 'moonshotai', providerRank: 5,
        popularity: 6, primary: true, isCanonicalOwner: true, canonicalId: 'moonshotai/kimi-k2.7-code' })
    ]
    expect(filterPricePresets(mixed, 'code').map(({ modelId }) => modelId)).toEqual([
      'moonshotai/kimi-k2.7-code', 'opencode/kimi-k3'
    ])
  })

  it('shows a Clock marker left of the rates for a peak preset and a switch pill on the row', async () => {
    const multipliers = [{ when: { utc_hours: { gte: '14:00' } }, factor: 0.5 }]
    const peakPreset = { ...presets[0]!, modelId: 'deepseek/deepseek-flash', multipliers }
    mockApi(Promise.resolve([peakPreset]), {
      priceOverrides: {
        'custom/deepseek': {
          inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2,
          multipliers, multipliersEnabled: false
        }
      }
    })
    render()
    await Promise.resolve()
    Object.assign(window, {
      innerWidth: 800, innerHeight: 600,
      addEventListener: vi.fn(), removeEventListener: vi.fn()
    })
    let nodes = render()
    const rowSwitch = nodes.find(({ props }) => props.role === 'switch')
    expect(rowSwitch?.props.className).toBe('price-peak-pill')
    expect(rowSwitch?.props['aria-checked']).toBe(false)
    expect(elements(rowSwitch!.props.children)[0]!.props.size).toBe(11)
    const line = nodes.find(({ props }) => props.className === 'price-model-line')!
    expect(elements(line.props.children)[0]!.props.children).toBe('custom/deepseek')

    // Disabled switch relies on pill dimming alone and does not append `已关闭` inside the tooltip.
    rowSwitch!.props.onPointerEnter!({
      currentTarget: { getBoundingClientRect: () => ({ left: 10, top: 100, bottom: 120 }) }
    })
    nodes = render()
    const offTipLines = elements(nodes.find(({ props }) => props.className === 'price-peak-tip')!.props.children)
      .map(({ props }) => props.children).filter((child): child is string => typeof child === 'string')
    expect(offTipLines[0]).toBe('低谷期（0.5x）')
    expect(offTipLines).not.toContain('已关闭')

    // Toggling back on is a real change the form will save.
    rowSwitch!.props.onClick!({
      currentTarget: { getBoundingClientRect: () => ({ left: 10, top: 10, bottom: 30 }) }
    } as unknown as { currentTarget: HTMLButtonElement })
    nodes = render()
    expect(nodes.find(({ props }) => props.role === 'switch')?.props['aria-checked']).toBe(true)
    expect(nodes.find(({ type, props }) => type === 'button' && props.className?.includes('primary-action'))?.props.disabled).toBe(false)

    // Editing custom rates recalculates the row pill tooltip with prices placed above schedule.
    nodes.find(({ props }) => props['aria-label'] === 'custom/deepseek 输入单价')!
      .props.onChange!({ target: { value: '10' } })
    nodes = render()
    nodes.find(({ props }) => props.role === 'switch')!.props.onPointerEnter!({
      currentTarget: { getBoundingClientRect: () => ({ left: 10, top: 100, bottom: 120 }) }
    })
    nodes = render()
    const rowTipLines = elements(nodes.find(({ props }) => props.className === 'price-peak-tip')!.props.children)
      .map(({ props }) => props.children).filter((child): child is string => typeof child === 'string')
    expect(rowTipLines[0]).toBe('低谷期（0.5x）')
    expect(rowTipLines[1]).toBe('入 $5 · 出 $1')
    expect(rowTipLines).not.toContain('已关闭')

    openPicker(nodes)
    nodes = render()
    nodes.find(({ props }) => props.className?.split(' ').includes('preset-picker-search'))!
      .props.onChange!({ target: { value: '' } })
    nodes = render()
    const option = nodes.find(({ props }) => props.role === 'option')!
    const rates = elements(option.props.children).find(({ props }) => props.className === 'preset-option-rates')!
    const parts = elements(rates.props.children)
    expect(parts[0]!.props.className).toBe('preset-peak-mark')
    expect(elements(parts[0]!.props.children)[0]!.props.size).toBe(12)
    expect(parts.some(({ props }) =>
      typeof props.children === 'string' && props.children.includes('入 $3'))).toBe(true)

    parts[0]!.props.onPointerEnter!({
      stopPropagation: vi.fn(),
      currentTarget: { getBoundingClientRect: () => ({ left: 320, top: 140, bottom: 156 }) }
    })
    nodes = render()
    const presetTipLines = elements(nodes.find(({ props }) => props.className === 'preset-picker-tip')!.props.children)
      .map(({ props }) => props.children).filter((child): child is string => typeof child === 'string')
    expect(presetTipLines[0]).toBe('低谷期（0.5x）')
    expect(presetTipLines[1]).toBe('入 $1.5 · 出 $2')
    expect(presetTipLines[2]).toBeTruthy()
  })

  it('does not mark service-tier or date presets as peak or show a row switch', async () => {
    const multipliers = [
      { when: { service_tier: { equals: 'priority' } }, factor: 2 },
      { when: { date: { gte: '2026-01-01' } }, factor: 1.1 }
    ]
    mockApi(Promise.resolve([{
      ...presets[0]!, modelId: 'openai/gpt-6.2-sol', multipliers
    }]), {
      priceOverrides: {
        'openai/gpt-6.2-sol': {
          inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2,
          multipliers, multipliersEnabled: true
        }
      }
    })
    render()
    await Promise.resolve()
    let nodes = render()
    expect(nodes.some(({ props }) => props.role === 'switch')).toBe(false)
    openPicker(nodes)
    nodes = render()
    nodes.find(({ props }) => props.className?.split(' ').includes('preset-picker-search'))!
      .props.onChange!({ target: { value: '' } })
    nodes = render()
    expect(nodes.some(({ props }) => props.role === 'option')).toBe(true)
    expect(nodes.some(({ props }) => props.className === 'preset-peak-mark')).toBe(false)
  })

  it('shows the full model id only for a truncated option and clears it again', async () => {
    mockApi(Promise.resolve(presets))
    Object.assign(window, { innerWidth: 800, innerHeight: 600 })
    render()
    await Promise.resolve()
    openPicker(render())
    render().find(({ props }) => props.className?.split(' ').includes('preset-picker-search'))!
      .props.onChange!({ target: { value: '' } })
    let nodes = render()
    const tipBox = { offsetWidth: 200, offsetHeight: 18 }
    const commit = (list: ReactElement<TestProps>[]) => {
      const tip = list.find(({ props }) => props.className === 'preset-picker-tip')
      if (tip) Object.assign(tip.props.ref!, { current: tipBox })
    }
    const option = () => nodes.find(({ props }) => props.role === 'option')!
    const target = (scrollWidth: number, clientWidth: number,
      rect = { left: 20, right: 300, top: 100, bottom: 130 }) => ({
      getBoundingClientRect: () => rect,
      querySelector: () => ({ scrollWidth, clientWidth })
    })

    expect(option().props.title).toBeUndefined()
    option().props.onPointerEnter!({ currentTarget: target(900, 320) })
    nodes = render(commit)
    nodes = render(commit)
    const tip = nodes.find(({ props }) => props.className === 'preset-picker-tip')!
    expect(tip.props.role).toBe('tooltip')
    expect(tip.props.children).toBe(presets[0]!.modelId)
    expect(tip.props.style?.visibility).toBe('visible')
    // Above the option: rect.top - tipHeight - 4 = 100 - 18 - 4.
    expect(tip.props.style?.top).toBe(78)
    expect(tip.props['data-placement']).toBe('above')

    nodes.find(({ props }) => props.className === 'preset-picker-list')!.props.onScroll!()
    nodes = render()
    expect(nodes.some(({ props }) => props.className === 'preset-picker-tip')).toBe(false)

    option().props.onPointerEnter!({ currentTarget: target(900, 320) })
    nodes = render(commit)
    nodes = render(commit)
    expect(nodes.some(({ props }) => props.className === 'preset-picker-tip')).toBe(true)

    // Too close to the viewport top: flip below the option, rect.bottom + 4.
    option().props.onPointerEnter!({
      currentTarget: target(900, 320, { left: 20, right: 300, top: 10, bottom: 40 })
    })
    nodes = render(commit)
    nodes = render(commit)
    const flipped = nodes.find(({ props }) => props.className === 'preset-picker-tip')!
    expect(flipped.props.style?.top).toBe(44)
    expect(flipped.props['data-placement']).toBe('below')

    option().props.onPointerLeave!()
    nodes = render()
    expect(nodes.some(({ props }) => props.className === 'preset-picker-tip')).toBe(false)

    // A fully visible id must not show a redundant bubble.
    option().props.onPointerEnter!({ currentTarget: target(300, 300) })
    nodes = render(commit)
    nodes = render(commit)
    expect(nodes.some(({ props }) => props.className === 'preset-picker-tip')).toBe(false)
  })
})

const seenModels = ['zai/glm-5.3', 'openai/gpt-6.2', 'aaa/first', 'zai/glm-5.3', '  aaa/first  ']

function modelInput(nodes: ReactElement<TestProps>[]) {
  return nodes.find(({ type, props }) => type === 'input' && props['aria-label'] === '模型 ID')!
}

function modelWrapper(nodes: ReactElement<TestProps>[]) {
  return nodes.find(({ props }) => props.className === 'price-model-combobox')!
}

function addModelRow(nodes: ReactElement<TestProps>[]) {
  const button = nodes.find(({ type, props }) => type === 'button' &&
    (Array.isArray(props.children) ? props.children : [props.children]).includes('添加模型'))!
  button.props.onClick!({ currentTarget: {} as HTMLButtonElement })
}

function optionNames(nodes: ReactElement<TestProps>[]) {
  return nodes
    .filter(({ props }) => props.role === 'option' && props.className === 'model-picker-option')
    .map(({ props }) => elements(props.children)
      .find((child) => child.props.className === 'model-picker-name')!.props.children)
}

function modelMenuPanel() {
  const listStyle = { maxHeight: '' }
  let open = false
  const panel = {
    style: { width: '', maxHeight: '', left: '', top: '' },
    offsetHeight: 0,
    matches: vi.fn(() => open),
    showPopover: vi.fn(() => { open = true }),
    hidePopover: vi.fn(() => { open = false }),
    querySelector: () => ({ style: listStyle })
  }
  return { panel, listStyle }
}

function commitPanel(panel: unknown) {
  return (nodes: ReactElement<TestProps>[]) => {
    const menu = nodes.find(({ props }) => props.className === 'model-picker-menu')
    if (menu) Object.assign(menu.props.ref as object, { current: panel })
  }
}

function fakeModelInput() {
  const ownerDocument = { activeElement: null as unknown }
  const wrapper = {}
  const input = {
    value: '',
    ownerDocument,
    closest: () => wrapper,
    focus: vi.fn(() => { ownerDocument.activeElement = input }),
    setSelectionRange: vi.fn(),
    getBoundingClientRect: () => ({ left: 100, right: 340, top: 200, bottom: 230, width: 240 })
  }
  return input
}

describe('filterModelCandidates', () => {
  it('dedupes seen models case-insensitively and keeps the first spelling', () => {
    expect(filterModelCandidates([' B/M ', 'b/m', '', 'B/M'], [], null, '')).toEqual(['B/M'])
  })

  it("leaves out models another row already claims but keeps the current row's own id", () => {
    const rows = [{ id: 1, model: '' }, { id: 2, model: 'AAA/first ' }]
    expect(filterModelCandidates(seenModels, rows, 1, ''))
      .toEqual(['openai/gpt-6.2', 'zai/glm-5.3'])
    // The id the row itself carries stays selectable.
    expect(filterModelCandidates(seenModels, rows, 2, ''))
      .toEqual(['aaa/first', 'openai/gpt-6.2', 'zai/glm-5.3'])
  })

  it('lifts unpriced models above the alphabetical rest', () => {
    const unpriced = new Set(['zai/glm-5.3'])
    expect(filterModelCandidates(seenModels, [], null, '', unpriced))
      .toEqual(['zai/glm-5.3', 'aaa/first', 'openai/gpt-6.2'])
  })

  it('filters by separator-insensitive tokens while keeping unpriced models first', () => {
    const pool = ['openai/gpt-6.2', 'flash/model', 'zai/flash']
    expect(filterModelCandidates(pool, [], null, 'flash'))
      .toEqual(['flash/model', 'zai/flash'])
    expect(filterModelCandidates(pool, [], null, 'flash', new Set(['zai/flash'])))
      .toEqual(['zai/flash', 'flash/model'])
    expect(filterModelCandidates(pool, [], null, 'openai/gpt-6.2')[0]).toBe('openai/gpt-6.2')
    // "gpt6.2" ignores the separator, "gpt 6.2" splits into two tokens.
    expect(filterModelCandidates(pool, [], null, 'gpt6.2')).toEqual(['openai/gpt-6.2'])
    expect(filterModelCandidates(pool, [], null, 'openai 6.2')).toEqual(['openai/gpt-6.2'])
    expect(filterModelCandidates(pool, [], null, 'nope')).toEqual([])
  })

  it('applies window priority, unpriced, range token volume and name to every query', () => {
    const pool = [
      'deepseek/deepseek-v4-pro',
      'opencsg/deepseek-v4.1-flash',
      'deepseek/deepseek-v4.1-flash',
      'opencsg/deepseek-v4.1-mini'
    ]
    const windowTokens = new Map([
      ['opencsg/deepseek-v4.1-flash', 4_000],
      ['opencsg/deepseek-v4.1-mini', 100]
    ])
    const seenTokens = {
      'deepseek/deepseek-v4-pro': 90_000,
      'deepseek/deepseek-v4.1-flash': 10_000
    }
    const unpriced = new Set(['deepseek/deepseek-v4.1-flash'])
    expect(filterModelCandidates(pool, [], null, '', unpriced, windowTokens, seenTokens)).toEqual([
      'opencsg/deepseek-v4.1-flash', 'opencsg/deepseek-v4.1-mini',
      'deepseek/deepseek-v4.1-flash', 'deepseek/deepseek-v4-pro'
    ])
    // Searching "deepsee" keeps the same four-level order, not prefix relevance.
    expect(filterModelCandidates(pool, [], null, 'deepsee', unpriced, windowTokens, seenTokens)).toEqual([
      'opencsg/deepseek-v4.1-flash', 'opencsg/deepseek-v4.1-mini',
      'deepseek/deepseek-v4.1-flash', 'deepseek/deepseek-v4-pro'
    ])
    // Case-insensitive lookups still resolve the window and retained totals.
    expect(filterModelCandidates(
      ['DEEPSEEK/DEEPSEEK-V4.1-FLASH', 'deepseek/other'], [], null, '',
      new Set(), new Map([['deepseek/deepseek-v4.1-flash', 10]]),
      { 'DeepSeek/Other': 5 }
    )).toEqual(['DEEPSEEK/DEEPSEEK-V4.1-FLASH', 'deepseek/other'])
  })
})

describe('parseRows model validation', () => {
  const rates = { inputCostPerMillionTokens: '1', outputCostPerMillionTokens: '2' }

  it('refuses a brand-new row whose model never appeared in the usage records', () => {
    expect(parseRows([{ id: 0, model: 'ghost/model', rates, isNew: true }], seenModels))
      .toEqual({ error: '模型 ghost/model 未在用量记录中出现，请从下拉列表选择。' })
  })

  it('canonicalizes a new row to the recorded spelling before saving', () => {
    expect(parseRows([{ id: 0, model: 'OpenAI/GPT-6.2', rates, isNew: true }], seenModels))
      .toEqual({
        settings: {
          priceOverrides: {
            'openai/gpt-6.2': { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2 }
          }
        }
      })
  })

  it('still saves rows that were stored before the model went quiet', () => {
    expect(parseRows([{ id: 0, model: 'legacy/model', rates }], []))
      .toEqual({
        settings: {
          priceOverrides: {
            'legacy/model': { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2 }
          }
        }
      })
  })

  it('treats rows that differ only by case as the same model', () => {
    expect(parseRows([
      { id: 0, model: 'OpenAI/GPT-6.2', rates, isNew: true },
      { id: 1, model: 'openai/gpt-6.2', rates, isNew: true }
    ], seenModels)).toEqual({ error: '模型 openai/gpt-6.2 重复。' })

    // A legacy saved spelling still blocks a new row that names the same model.
    expect(parseRows([
      { id: 0, model: 'OpenAI/GPT-6.2', rates },
      { id: 1, model: 'openai/gpt-6.2', rates, isNew: true }
    ], seenModels)).toEqual({ error: '模型 openai/gpt-6.2 重复。' })
  })
})

describe('PriceOverridesDialog model picker', () => {
  it('opens on focus, filters by the field text, and keeps the caret after Enter', async () => {
    mockApi(Promise.resolve(presets), { priceOverrides: {} })
    Object.assign(window, {
      innerWidth: 800, innerHeight: 600, addEventListener: vi.fn(), removeEventListener: vi.fn()
    })
    const props = { initialModel: 'openai/gpt-6.2', models: seenModels }
    render(undefined, props)
    await Promise.resolve()
    const input = fakeModelInput()
    const rateField = {}
    input.ownerDocument.activeElement = rateField
    const { panel } = modelMenuPanel()
    let field: TestProps
    input.focus.mockImplementation(() => {
      if (input.ownerDocument.activeElement === input) return
      input.ownerDocument.activeElement = input
      field.onFocus!({ currentTarget: input as unknown as HTMLButtonElement })
    })
    const commit = (nodes: ReactElement<TestProps>[]) => {
      commitPanel(panel)(nodes)
      field = modelInput(nodes).props
      input.value = field.value ?? ''
      ;(field.ref as (node: unknown) => void)(input)
    }
    let nodes = render(commit, props)
    modelInput(nodes).props.onFocus!({ currentTarget: {} as HTMLButtonElement })
    nodes = render(commit, props)
    expect(modelInput(nodes).props['aria-expanded']).toBe(true)
    // A filled field narrows the list; clearing it reveals every candidate.
    expect(optionNames(nodes)).toEqual(['openai/gpt-6.2'])
    modelInput(nodes).props.onChange!({ target: { value: '' } })
    nodes = render(commit, props)
    expect(optionNames(nodes)).toEqual(['aaa/first', 'openai/gpt-6.2', 'zai/glm-5.3'])
    modelInput(nodes).props.onKeyDown!({ key: 'ArrowDown', preventDefault: vi.fn() })
    nodes = render(commit, props)
    const option = nodes.find(({ props }) => props.className === 'model-picker-option' && props['aria-selected'])!
    expect(elements(option.props.children).find(({ props }) => props.className === 'model-picker-name')!.props.children)
      .toBe('openai/gpt-6.2')

    // Selection happens while the rate field has focus, so the caret restore is observable.
    input.ownerDocument.activeElement = rateField
    option.props.onClick!({ currentTarget: {} as HTMLButtonElement })
    render(commit, props)
    nodes = render(commit, props)
    expect(modelInput(nodes).props.value).toBe('openai/gpt-6.2')
    expect(input.ownerDocument.activeElement).toBe(input)
    expect(input.setSelectionRange).toHaveBeenLastCalledWith(14, 14)
    expect(modelInput(nodes).props['aria-expanded']).toBe(false)
    expect(panel.matches()).toBe(false)
    expect(panel.showPopover).toHaveBeenCalledOnce()
  })

  it('opens the whole list on focus for a new empty row', async () => {
    mockApi(Promise.resolve(presets), { priceOverrides: {} })
    Object.assign(window, {
      innerWidth: 800, innerHeight: 600, addEventListener: vi.fn(), removeEventListener: vi.fn()
    })
    const props = { models: seenModels }
    render(undefined, props)
    await Promise.resolve()
    addModelRow(render(undefined, props))
    const { panel } = modelMenuPanel()
    const input = fakeModelInput()
    const attach = (nodes: ReactElement<TestProps>[]) => {
      commitPanel(panel)(nodes)
      ;(modelInput(nodes).props.ref as (node: unknown) => void)(input)
    }
    render(attach, props)
    let nodes = render(commitPanel(panel), props)
    modelInput(nodes).props.onFocus!({ currentTarget: {} as HTMLButtonElement })
    nodes = render(commitPanel(panel), props)
    expect(modelInput(nodes).props['aria-expanded']).toBe(true)
    expect(optionNames(nodes)).toEqual(['aaa/first', 'openai/gpt-6.2', 'zai/glm-5.3'])
  })

  it('dismisses and validates on outside pointerdown even without an input blur', async () => {
    mockApi(Promise.resolve(presets), { priceOverrides: {} })
    const addEventListener = vi.fn<(type: string, listener: (event: { composedPath: () => unknown[] }) => void) => void>()
    Object.assign(window, { innerWidth: 800, innerHeight: 600, addEventListener, removeEventListener: vi.fn() })
    const props = { models: seenModels }
    render(undefined, props)
    await Promise.resolve()
    addModelRow(render(undefined, props))
    const { panel } = modelMenuPanel()
    let nodes = render(commitPanel(panel), props)
    const input = fakeModelInput()
    ;(modelInput(nodes).props.ref as (node: unknown) => void)(input)
    modelInput(nodes).props.onChange!({ target: { value: 'ghost/model' } })
    nodes = render(commitPanel(panel), props)
    const dismiss = addEventListener.mock.calls.find(([type]) => type === 'pointerdown')?.[1]
    expect(dismiss).toBeDefined()
    dismiss!({ composedPath: () => [input, input.closest()] })
    dismiss!({ composedPath: () => [panel] })
    expect(panel.matches()).toBe(true)
    const outside = {}
    input.ownerDocument.activeElement = outside
    dismiss!({ composedPath: () => [outside] })
    nodes = render(commitPanel(panel), props)
    expect(panel.hidePopover).toHaveBeenCalledOnce()
    expect(modelInput(nodes).props['aria-expanded']).toBe(false)
    expect(nodes.find(({ props }) => props.role === 'alert')!.props.children)
      .toBe('模型 ghost/model 未在用量记录中出现，请从下拉列表选择。')
    expect(input.ownerDocument.activeElement).toBe(outside)
  })

  it('drops the native datalist for an explicit combobox', async () => {
    mockApi(Promise.resolve(presets), { priceOverrides: {} })
    render()
    await Promise.resolve()
    addModelRow(render())
    const nodes = render()
    expect(nodes.some(({ type }) => type === 'datalist')).toBe(false)
    const input = modelInput(nodes)
    expect(input.props.role).toBe('combobox')
    expect(input.props['aria-autocomplete']).toBe('list')
    expect(input.props.autoComplete).toBe('off')
    expect(input.props.list).toBeUndefined()
    expect(input.props['aria-expanded']).toBe(false)
    expect(input.props['aria-controls'])
      .toBe(nodes.find(({ props }) => props.role === 'listbox' && props.className === 'model-picker-list')!.props.id)
    // The in-field chevron and its reserved padding are gone.
    expect(nodes.some(({ props }) => props.className === 'price-model-chevron')).toBe(false)
    const combobox = modelWrapper(nodes)
    expect(elements(combobox.props.children)).toHaveLength(1)
    expect(combobox.props.children).toBe(input)
  })

  it('filters while typing, marks unpriced models, and picks on Enter without submitting', async () => {
    mockApi(Promise.resolve(presets), { priceOverrides: {} })
    Object.assign(window, {
      innerWidth: 800, innerHeight: 600, addEventListener: vi.fn(), removeEventListener: vi.fn()
    })
    render(undefined, { models: seenModels })
    await Promise.resolve()
    addModelRow(render(undefined, { models: seenModels }))
    const { panel } = modelMenuPanel()
    const input = fakeModelInput()
    const commit = (list: ReactElement<TestProps>[]) => {
      commitPanel(panel)(list)
      const field = modelInput(list)
      if (field) input.value = field.props.value ?? ''
    }
    let nodes = render(commit, { models: seenModels })
    ;(modelInput(nodes).props.ref as (node: unknown) => void)(input)
    modelInput(nodes).props.onChange!({ target: { value: 'gpt' } })
    nodes = render(commit, { models: seenModels })
    expect(panel.showPopover).toHaveBeenCalledOnce()
    // 240px anchor width, eight whole rows at most: 4px padding twice + rows.
    expect(panel.style.left).toBe('100px')
    expect(panel.style.width).toBe('240px')
    expect(panel.style.top).toBe('234px')
    expect(panel.style.maxHeight).toBe('264px')
    expect(modelInput(nodes).props['aria-expanded']).toBe(true)
    expect(optionNames(nodes)).toEqual(['openai/gpt-6.2'])
    expect(modelInput(nodes).props['aria-activedescendant'])
      .toBe(nodes.find(({ props }) => props.className === 'model-picker-option')!.props.id)
    const badge = elements(nodes.find(({ props }) => props.className === 'model-picker-option')!.props.children)
      .find(({ props }) => props.className === 'model-picker-badge')
    expect(badge).toBeUndefined()

    // Enter writes the canonical id, keeps the caret in this field, and never
    // lets the form submit.
    const preventDefault = vi.fn()
    modelInput(nodes).props.onKeyDown!({
      key: 'Enter', preventDefault, stopPropagation: vi.fn(), nativeEvent: { isComposing: false }
    })
    nodes = render(commit, { models: seenModels })
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(modelInput(nodes).props.value).toBe('openai/gpt-6.2')
    expect(input.focus).toHaveBeenCalled()
    expect(input.setSelectionRange).toHaveBeenCalledWith(14, 14)
    expect(modelInput(nodes).props['aria-expanded']).toBe(false)
    expect(modelInput(nodes).props['aria-activedescendant']).toBeUndefined()
    expect(panel.hidePopover).toHaveBeenCalled()

    // After a pick a second Enter must still not submit the form.
    const afterPick = vi.fn()
    modelInput(nodes).props.onKeyDown!({
      key: 'Enter', preventDefault: afterPick, stopPropagation: vi.fn(), nativeEvent: { isComposing: false }
    })
    expect(afterPick).toHaveBeenCalledOnce()

    // An IME composition Enter must not be treated as a selection.
    modelInput(nodes).props.onChange!({ target: { value: 'openai' } })
    nodes = render(commitPanel(panel), { models: seenModels })
    const composing = vi.fn()
    modelInput(nodes).props.onKeyDown!({
      key: 'Enter', preventDefault: composing, stopPropagation: vi.fn(), nativeEvent: { isComposing: true }
    })
    expect(composing).not.toHaveBeenCalled()
  })

  it('keeps the model list beside the field and steps above it near the bottom', async () => {
    mockApi(Promise.resolve(presets), { priceOverrides: {} })
    let reposition: (() => void) | undefined
    Object.assign(window, {
      innerWidth: 800, innerHeight: 600,
      addEventListener: vi.fn((type: string, listener: () => void) => {
        if (type === 'resize') reposition = listener
      }),
      removeEventListener: vi.fn()
    })
    render(undefined, { models: seenModels })
    await Promise.resolve()
    addModelRow(render(undefined, { models: seenModels }))
    const { panel, listStyle } = modelMenuPanel()
    const input = fakeModelInput()
    let rect = { left: 100, right: 340, top: 200, bottom: 230, width: 240 }
    input.getBoundingClientRect = () => rect
    let nodes = render(commitPanel(panel), { models: seenModels })
    ;(modelInput(nodes).props.ref as (node: unknown) => void)(input)
    modelInput(nodes).props.onChange!({ target: { value: 'o' } })
    nodes = render(commitPanel(panel), { models: seenModels })
    expect(panel.style.left).toBe('100px')
    expect(panel.style.top).toBe('234px')

    // A shallow window still opens below, snapped to four whole rows.
    Object.assign(window, { innerHeight: 280 })
    rect = { left: 100, right: 340, top: 100, bottom: 130, width: 240 }
    reposition!()
    expect(panel.style.maxHeight).toBe('136px')
    expect(listStyle.maxHeight).toBe('126px')
    expect(panel.style.top).toBe('134px')

    // Near the bottom the panel flips above and leaves the field uncovered.
    Object.assign(window, { innerHeight: 500 })
    rect = { left: 100, right: 340, top: 440, bottom: 470, width: 240 }
    reposition!()
    expect(panel.style.maxHeight).toBe('264px')
    expect(panel.style.top).toBe('172px')
    expect(172 + 264).toBeLessThanOrEqual(440)

    // A window too short for three rows still stays inside the viewport.
    Object.assign(window, { innerHeight: 150 })
    rect = { left: 100, right: 340, top: 60, bottom: 90, width: 240 }
    reposition!()
    expect(panel.style.maxHeight).toBe('40px')
    expect(panel.style.top).toBe('94px')
    expect(94 + 40).toBeLessThanOrEqual(150 - 8)

    // And it never spills sideways in a narrow window.
    Object.assign(window, { innerWidth: 260 })
    rect = { left: 200, right: 440, top: 60, bottom: 90, width: 240 }
    reposition!()
    expect(panel.style.left).toBe('12px')
    expect(panel.style.width).toBe('240px')

    // Filtering eight matches down to one re-measures, so the panel stays flush
    // against the field instead of keeping the taller list's offset.
    Object.assign(window, { innerWidth: 800, innerHeight: 500 })
    rect = { left: 100, right: 340, top: 440, bottom: 470, width: 240 }
    const measured = (rows: number) => (list: ReactElement<TestProps>[]) => {
      panel.offsetHeight = 10 + rows * 30 + (rows - 1) * 2
      commitPanel(panel)(list)
    }
    modelInput(nodes).props.onChange!({ target: { value: '' } })
    nodes = render(measured(3), { models: seenModels })
    expect(panel.style.top).toBe('332px')
    modelInput(nodes).props.onChange!({ target: { value: 'openai' } })
    nodes = render(measured(1), { models: seenModels })
    expect(panel.style.top).toBe('396px')
    expect(396 + 40).toBeLessThanOrEqual(440)
  })

  it('orders focused candidates by current window, unpriced, token volume, then name', async () => {
    mockApi(Promise.resolve(presets), { priceOverrides: {} })
    Object.assign(window, {
      innerWidth: 800, innerHeight: 600, addEventListener: vi.fn(), removeEventListener: vi.fn()
    })
    const props = {
      models: [...seenModels, 'opencsg/deepseek-v4.1-flash'],
      unpricedModels: new Set(['zai/glm-5.3']),
      windowModelTokens: new Map([
        ['opencsg/deepseek-v4.1-flash', 5000],
        ['aaa/first', 120]
      ]),
      seenModelTokens: { 'openai/gpt-6.2': 9000, 'zai/glm-5.3': 700 }
    }
    render(undefined, props)
    await Promise.resolve()
    addModelRow(render(undefined, props))
    const { panel } = modelMenuPanel()
    let nodes = render(commitPanel(panel), props)
    ;(modelInput(nodes).props.ref as (node: unknown) => void)(fakeModelInput())
    modelInput(nodes).props.onFocus!({ currentTarget: {} as HTMLButtonElement })
    nodes = render(commitPanel(panel), props)
    // Current-window models first by window tokens, then unpriced history,
    // then the rest of history by retained tokens.
    expect(optionNames(nodes)).toEqual([
      'opencsg/deepseek-v4.1-flash', 'aaa/first', 'zai/glm-5.3', 'openai/gpt-6.2'
    ])
    const options = nodes.filter(({ props: option }) => option.className === 'model-picker-option')
    expect(elements(options[0]!.props.children).some(({ props: child }) => child.className === 'model-picker-badge'))
      .toBe(false)
    expect(elements(options[2]!.props.children).find(({ props: child }) => child.className === 'model-picker-badge')!
      .props.children).toBe('未定价')

    // Searching keeps the same four-level ordering, not relevance ranking.
    modelInput(nodes).props.onChange!({ target: { value: 'deepsee' } })
    nodes = render(commitPanel(panel), props)
    expect(optionNames(nodes)).toEqual(['opencsg/deepseek-v4.1-flash'])
  })

  it('shows a quiet hint when nothing matches and closes only the list on Escape', async () => {
    mockApi(Promise.resolve(presets), { priceOverrides: {} })
    Object.assign(window, {
      innerWidth: 800, innerHeight: 600, addEventListener: vi.fn(), removeEventListener: vi.fn()
    })
    render()
    await Promise.resolve()
    addModelRow(render())
    const { panel } = modelMenuPanel()
    let nodes = render(commitPanel(panel))
    ;(modelInput(nodes).props.ref as (node: unknown) => void)(fakeModelInput())
    modelInput(nodes).props.onChange!({ target: { value: 'ghost' } })
    nodes = render(commitPanel(panel))
    expect(nodes.find(({ props }) => props.className === 'model-picker-empty')!.props.children)
      .toBe('未找到已出现的模型')

    const preventDefault = vi.fn()
    const stopPropagation = vi.fn()
    nodes.find(({ props }) => props.className === 'dialog-form')!
      .props.onKeyDownCapture!({ key: 'Escape', preventDefault, stopPropagation })
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(stopPropagation).toHaveBeenCalledOnce()
    nodes = render(commitPanel(panel))
    expect(modelInput(nodes).props['aria-expanded']).toBe(false)
    expect(panel.hidePopover).toHaveBeenCalled()

    // With the list closed Escape belongs to the dialog again.
    const passive = vi.fn()
    nodes.find(({ props }) => props.className === 'dialog-form')!
      .props.onKeyDownCapture!({ key: 'Escape', preventDefault: passive, stopPropagation: vi.fn() })
    expect(passive).not.toHaveBeenCalled()
  })

  it('rejects models that never appeared on blur and fixes the spelling of the ones that did', async () => {
    mockApi(Promise.resolve(presets), { priceOverrides: {} })
    Object.assign(window, {
      innerWidth: 800, innerHeight: 600, addEventListener: vi.fn(), removeEventListener: vi.fn()
    })
    render(undefined, { models: seenModels })
    await Promise.resolve()
    addModelRow(render(undefined, { models: seenModels }))
    let nodes = render(undefined, { models: seenModels })
    ;(modelInput(nodes).props.ref as (node: unknown) => void)(fakeModelInput())
    modelInput(nodes).props.onChange!({ target: { value: 'ghost/model' } })
    nodes = render(undefined, { models: seenModels })
    modelWrapper(nodes).props.onBlur!({ relatedTarget: null })
    nodes = render(undefined, { models: seenModels })
    expect(nodes.find(({ props }) => props.role === 'alert')!.props.children)
      .toBe('模型 ghost/model 未在用量记录中出现，请从下拉列表选择。')
    expect(modelInput(nodes).props.value).toBe('ghost/model')

    modelInput(nodes).props.onChange!({ target: { value: 'OpenAI/GPT-6.2' } })
    nodes = render(undefined, { models: seenModels })
    modelWrapper(nodes).props.onBlur!({ relatedTarget: null })
    nodes = render(undefined, { models: seenModels })
    expect(modelInput(nodes).props.value).toBe('openai/gpt-6.2')
    expect(nodes.some(({ props }) => props.role === 'alert')).toBe(false)
  })

  it('does not append a second row when the initial model differs only by case', async () => {
    mockApi(Promise.resolve(presets), {
      priceOverrides: { 'OPENAI/GPT-6.2': { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2 } }
    })
    render(undefined, { initialModel: 'openai/gpt-6.2', models: seenModels })
    await Promise.resolve()
    let nodes = render(undefined, { initialModel: 'openai/gpt-6.2', models: seenModels })
    expect(nodes.filter(({ props }) => props.className?.split(' ').includes('price-model-name'))
      .map(({ props }) => props.children)).toEqual(['OPENAI/GPT-6.2'])
    expect(modelInput(nodes)).toBeUndefined()

    // A model that is not stored yet still gets its editable row.
    render(undefined, { initialModel: 'aaa/first', models: seenModels })
    await Promise.resolve()
    nodes = render(undefined, { initialModel: 'aaa/first', models: seenModels })
    expect(nodes.filter(({ props }) => props.className?.split(' ').includes('price-model-name'))
      .map(({ props }) => props.children)).toEqual(['OPENAI/GPT-6.2'])
    expect(modelInput(nodes).props.value).toBe('aaa/first')
  })

  it.each([false, true])('routes Cancel and the dialog close controls to onClose (stacked: %s)', async (stacked) => {
    mockApi(Promise.resolve(presets), { priceOverrides: {} })
    render()
    await Promise.resolve()
    const onClose = vi.fn()
    const nodes = render(undefined, { onClose, stacked })
    expect(nodes.find(({ type }) => type === UsageDialog)!.props).toMatchObject({ onClose, stacked })
    nodes.find(({ type, props }) => type === 'button' && props.children === '取消')!
      .props.onClick!({ currentTarget: {} as HTMLButtonElement })
    expect(onClose).toHaveBeenCalledOnce()
  })
})

type PanelProps = Parameters<typeof PriceOverridesPanel>[0]

// The embedded panel shares the standalone form; only its action bar is
// portalled into the settings window's fixed footer.
function renderPanel(commit?: (nodes: ReactElement<TestProps>[]) => void, props: Partial<PanelProps> = {}) {
  cursor = 0
  const nodes = elements(PriceOverridesPanel({
    models: [], onSaved: vi.fn(), footerTarget: {} as HTMLElement, ...props
  }))
  commit?.(nodes)
  layoutEffects.splice(0).forEach((effect) => effect())
  effects.splice(0).forEach((effect) => effect())
  return nodes
}

function footerButton(nodes: ReactElement<TestProps>[], label: string) {
  return nodes.find(({ type, props }) => type === 'button' && props.children === label)!
}

function rateInput(nodes: ReactElement<TestProps>[], label = 'custom 输入单价') {
  return nodes.find(({ props }) => props['aria-label'] === label)!
}

describe('PriceOverridesPanel inside the settings window', () => {
  it('reports dirty and saving state to the host and resets edits to the saved baseline', async () => {
    mockApi(Promise.resolve(presets))
    const onStatusChange = vi.fn()
    renderPanel(undefined, { onStatusChange })
    await Promise.resolve()
    let nodes = renderPanel(undefined, { onStatusChange })
    expect(onStatusChange).toHaveBeenLastCalledWith({ changed: false, saving: false })
    expect(footerButton(nodes, '重置改动').props.disabled).toBe(true)
    expect(footerButton(nodes, '保存').props.disabled).toBe(true)

    rateInput(nodes).props.onChange!({ target: { value: '5' } })
    nodes = renderPanel(undefined, { onStatusChange })
    expect(onStatusChange).toHaveBeenLastCalledWith({ changed: true, saving: false })
    expect(footerButton(nodes, '重置改动').props.disabled).toBe(false)
    expect(footerButton(nodes, '保存').props.disabled).toBe(false)

    footerButton(nodes, '重置改动').props.onClick!({ currentTarget: {} as HTMLButtonElement })
    nodes = renderPanel(undefined, { onStatusChange })
    expect(rateInput(nodes).props.value).toBe('1')
    expect(onStatusChange).toHaveBeenLastCalledWith({ changed: false, saving: false })
    expect(nodes.some(({ props }) => props.className === 'price-panel-hint')).toBe(false)
  })

  it('saves without closing, reprices, refreshes the baseline, and shows a quiet hint', async () => {
    const savePricingSettings = mockApi(Promise.resolve(presets))
    const onSaved = vi.fn()
    renderPanel(undefined, { onSaved })
    await Promise.resolve()
    let nodes = renderPanel(undefined, { onSaved })
    rateInput(nodes).props.onChange!({ target: { value: '5' } })
    nodes = renderPanel(undefined, { onSaved })
    footerButton(nodes, '保存').props.onClick!({ currentTarget: {} as HTMLButtonElement })
    await Promise.resolve()
    await Promise.resolve()
    expect(savePricingSettings).toHaveBeenCalledOnce()
    expect(savePricingSettings.mock.calls[0]![0]).toEqual({
      priceOverrides: { custom: { inputCostPerMillionTokens: 5, outputCostPerMillionTokens: 2 } }
    })
    expect(onSaved).toHaveBeenCalledOnce()

    nodes = renderPanel(undefined, { onSaved })
    expect(nodes.find(({ props }) => props.className === 'price-panel-hint')!.props.children).toBe('已保存')
    expect(footerButton(nodes, '保存').props.disabled).toBe(true)
    expect(rateInput(nodes).props.value).toBe('5')

    // The saved values become the baseline the next 重置改动 returns to.
    rateInput(nodes).props.onChange!({ target: { value: '7' } })
    nodes = renderPanel(undefined, { onSaved })
    footerButton(nodes, '重置改动').props.onClick!({ currentTarget: {} as HTMLButtonElement })
    nodes = renderPanel(undefined, { onSaved })
    expect(rateInput(nodes).props.value).toBe('5')
  })

  it('renders no action bar when the host footer is not mounted yet', async () => {
    mockApi(Promise.resolve(presets))
    renderPanel(undefined, { footerTarget: null })
    await Promise.resolve()
    const nodes = renderPanel(undefined, { footerTarget: null })
    expect(nodes.some(({ props }) => props.className === 'price-panel-footer')).toBe(false)
    expect(rateInput(nodes)).toBeDefined()
  })

  it('repositions the preset picker when the settings page scrolls', async () => {
    mockApi(Promise.resolve(presets))
    Object.assign(window, { innerWidth: 800, innerHeight: 600, addEventListener: vi.fn(), removeEventListener: vi.fn() })
    renderPanel()
    await Promise.resolve()
    let anchorRect = { left: 604, right: 700, top: 40, bottom: 70 }
    openPicker(renderPanel(), { getBoundingClientRect: () => anchorRect } as HTMLButtonElement)
    const listStyle = { maxHeight: '' }
    const panel = {
      style: { width: '', maxHeight: '', left: '', top: '' },
      matches: vi.fn(() => true),
      showPopover: vi.fn(),
      querySelector: () => ({ style: listStyle })
    }
    const scrollBox = { addEventListener: vi.fn(), removeEventListener: vi.fn() }
    const body = { closest: vi.fn(() => scrollBox) }
    renderPanel((nodes) => {
      const menu = nodes.find(({ props }) => props.className === 'preset-picker-menu')!
      Object.assign(menu.props.ref!, { current: panel })
      const dialogBody = nodes.find(({ props }) => props.className === 'dialog-body price-dialog-body')!
      Object.assign(dialogBody.props.ref!, { current: body })
    })
    expect(body.closest).toHaveBeenCalledWith('.settings-content')
    const reposition = scrollBox.addEventListener.mock.calls.find(([type]) => type === 'scroll')?.[1]
    expect(reposition).toBeDefined()
    anchorRect = { left: 204, right: 300, top: 40, bottom: 70 }
    reposition!()
    expect(panel.style.left).toBe('8px')
  })

  it('lets Escape close the open picker before the settings window handles it', async () => {    mockApi(Promise.resolve(presets))
    Object.assign(window, { innerWidth: 800, innerHeight: 600, addEventListener: vi.fn(), removeEventListener: vi.fn() })
    renderPanel()
    await Promise.resolve()
    openPicker(renderPanel(), {
      focus: vi.fn(),
      getBoundingClientRect: () => ({ left: 604, right: 700, top: 40, bottom: 70 })
    } as unknown as HTMLButtonElement)
    let open = true
    const menu = {
      style: { width: '', maxHeight: '', left: '', top: '' },
      matches: vi.fn(() => open), hidePopover: vi.fn(() => { open = false })
    }
    let nodes = renderPanel((list) => {
      const presetMenu = list.find(({ props }) => props.className === 'preset-picker-menu')!
      Object.assign(presetMenu.props.ref!, { current: menu })
    })
    const preventDefault = vi.fn()
    const stopPropagation = vi.fn()
    nodes.find(({ props }) => props.className === 'price-panel-form')!
      .props.onKeyDownCapture!({ key: 'Escape', preventDefault, stopPropagation })
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(stopPropagation).toHaveBeenCalledOnce()
    expect(menu.hidePopover).toHaveBeenCalledOnce()
    nodes = renderPanel()
    expect(nodes.find(({ props }) => props.className === 'price-preset-trigger')!.props['aria-expanded'])
      .toBe(false)

    // With nothing open Escape belongs to the settings window again.
    const hostEscape = vi.fn()
    nodes.find(({ props }) => props.className === 'price-panel-form')!
      .props.onKeyDownCapture!({ key: 'Escape', preventDefault: hostEscape, stopPropagation: vi.fn() })
    expect(hostEscape).not.toHaveBeenCalled()
  })

  it('does not count an empty new row as a pending change until it is edited', async () => {
    mockApi(Promise.resolve(presets))
    const onStatusChange = vi.fn()
    renderPanel(undefined, { onStatusChange })
    await Promise.resolve()
    let nodes = renderPanel(undefined, { onStatusChange })
    addModelRow(nodes)
    nodes = renderPanel(undefined, { onStatusChange })
    expect(onStatusChange).toHaveBeenLastCalledWith({ changed: false, saving: false })
    expect(footerButton(nodes, '保存').props.disabled).toBe(true)

    rateInput(nodes, '新模型 输入单价').props.onChange!({ target: { value: '9' } })
    nodes = renderPanel(undefined, { onStatusChange })
    expect(onStatusChange).toHaveBeenLastCalledWith({ changed: true, saving: false })
    expect(footerButton(nodes, '保存').props.disabled).toBe(false)
  })

  it('stays busy and keeps the change pending until reprice finishes', async () => {
    mockApi(Promise.resolve(presets))
    let finishReprice!: () => void
    const onSaved = vi.fn(() => new Promise<void>((resolve) => { finishReprice = resolve }))
    const onStatusChange = vi.fn()
    renderPanel(undefined, { onSaved, onStatusChange })
    await Promise.resolve()
    let nodes = renderPanel(undefined, { onSaved, onStatusChange })
    rateInput(nodes).props.onChange!({ target: { value: '5' } })
    nodes = renderPanel(undefined, { onSaved, onStatusChange })
    footerButton(nodes, '保存').props.onClick!({ currentTarget: {} as HTMLButtonElement })
    await Promise.resolve()
    nodes = renderPanel(undefined, { onSaved, onStatusChange })
    expect(onStatusChange).toHaveBeenLastCalledWith({ changed: true, saving: true })
    const saving = nodes.find(({ type, props }) => type === 'button' && props.className?.includes('primary-action'))!
    expect(saving.props.children).toBe('正在保存…')
    expect(saving.props.disabled).toBe(true)

    // A second click while the reprice runs must not save twice.
    saving.props.onClick!({ currentTarget: {} as HTMLButtonElement })
    expect(onSaved).toHaveBeenCalledOnce()

    finishReprice()
    await Promise.resolve()
    await Promise.resolve()
    nodes = renderPanel(undefined, { onSaved, onStatusChange })
    expect(onStatusChange).toHaveBeenLastCalledWith({ changed: false, saving: false })
    expect(nodes.find(({ props }) => props.className === 'price-panel-hint')!.props.children).toBe('已保存')
    expect(footerButton(nodes, '保存').props.disabled).toBe(true)
  })

  it('still reports saved settings when the reprice refresh fails', async () => {
    mockApi(Promise.resolve(presets))
    const onSaved = vi.fn(() => Promise.reject(new Error('refresh failed')))
    renderPanel(undefined, { onSaved })
    await Promise.resolve()
    let nodes = renderPanel(undefined, { onSaved })
    rateInput(nodes).props.onChange!({ target: { value: '5' } })
    nodes = renderPanel(undefined, { onSaved })
    footerButton(nodes, '保存').props.onClick!({ currentTarget: {} as HTMLButtonElement })
    await Promise.resolve()
    await Promise.resolve()
    nodes = renderPanel(undefined, { onSaved })
    expect(nodes.find(({ props }) => props.className === 'price-panel-hint')!.props.children).toBe('已保存')
    expect(nodes.find(({ props }) => props.role === 'alert')!.props.children).toBe('价格已保存，费用刷新失败。')
    expect(footerButton(nodes, '保存').props.disabled).toBe(true)
  })

  it('keeps the standalone dialog following its own scroll body', async () => {
    mockApi(Promise.resolve(presets))
    Object.assign(window, { innerWidth: 800, innerHeight: 600, addEventListener: vi.fn(), removeEventListener: vi.fn() })
    render()
    await Promise.resolve()
    openPicker(render(), {
      getBoundingClientRect: () => ({ left: 604, right: 700, top: 40, bottom: 70 })
    } as HTMLButtonElement)
    const panel = {
      style: { width: '', maxHeight: '', left: '', top: '' },
      matches: vi.fn(() => true),
      showPopover: vi.fn(),
      querySelector: () => ({ style: { maxHeight: '' } })
    }
    const body = { addEventListener: vi.fn(), removeEventListener: vi.fn(), closest: vi.fn(() => null) }
    render((nodes) => {
      const menu = nodes.find(({ props }) => props.className === 'preset-picker-menu')!
      Object.assign(menu.props.ref!, { current: panel })
      const dialogBody = nodes.find(({ props }) => props.className === 'dialog-body price-dialog-body')!
      Object.assign(dialogBody.props.ref!, { current: body })
    })
    expect(body.closest).toHaveBeenCalledWith('.settings-content')
    expect(body.addEventListener.mock.calls.some(([type]) => type === 'scroll')).toBe(true)
  })
})

describe('PriceOverridesDialog custom tiers', () => {
  const tiers = [
    { threshold: 200000, inputCostPerMillionTokens: 6, outputCostPerMillionTokens: 12, cacheReadCostPerMillionTokens: 0.6 },
    { threshold: 100000, inputCostPerMillionTokens: 4, outputCostPerMillionTokens: 8, cacheWriteCostPerMillionTokens: 4 }
  ]

  function tierRow(model: string, drafts: PriceTierDraft[], rates = {
    inputCostPerMillionTokens: '1', outputCostPerMillionTokens: '2'
  }): PriceRow {
    return { id: 0, model, rates, tiers: drafts }
  }

  it('imports a preset ladder lowest-first and clears it for a flat preset', () => {
    const row = applyPresetToRow({ id: 1, model: 'custom/deepseek', rates: {} }, { ...presets[0]!, tiers })
    expect(row.tiers).toEqual([
      { id: 0, threshold: '100000',
        rates: { inputCostPerMillionTokens: '4', outputCostPerMillionTokens: '8', cacheWriteCostPerMillionTokens: '4' } },
      { id: 1, threshold: '200000',
        rates: { inputCostPerMillionTokens: '6', outputCostPerMillionTokens: '12', cacheReadCostPerMillionTokens: '0.6' } }
    ])
    expect(applyPresetToRow(row, presets[1]!)).toEqual({
      id: 1, model: 'custom/deepseek',
      rates: {
        inputCostPerMillionTokens: '3', outputCostPerMillionTokens: '4',
        cacheReadCostPerMillionTokens: '', cacheWriteCostPerMillionTokens: ''
      }
    })
  })

  it('validates tier drafts and saves only complete bands, ascending by threshold', () => {
    expect(parseRows([tierRow('custom/deepseek', [{ id: 0, threshold: '12k', rates: { inputCostPerMillionTokens: '3', outputCostPerMillionTokens: '4' } }])]))
      .toEqual({ error: 'custom/deepseek 的阶梯阈值必须是正整数。' })
    expect(parseRows([tierRow('custom/deepseek', [{ id: 0, threshold: '1.5', rates: { inputCostPerMillionTokens: '3', outputCostPerMillionTokens: '4' } }])]))
      .toEqual({ error: 'custom/deepseek 的阶梯阈值必须是正整数。' })
    expect(parseRows([tierRow('custom/deepseek', [
      { id: 0, threshold: '100000', rates: { inputCostPerMillionTokens: '3', outputCostPerMillionTokens: '4' } },
      { id: 1, threshold: '100000', rates: { inputCostPerMillionTokens: '5', outputCostPerMillionTokens: '6' } }
    ])])).toEqual({ error: 'custom/deepseek 的阶梯阈值 100000 重复。' })
    expect(parseRows([tierRow('custom/deepseek', [{ id: 0, threshold: '100000', rates: { inputCostPerMillionTokens: '3' } }])]))
      .toEqual({ error: '请为 custom/deepseek 的阶梯同时填写输入和输出单价。' })
    expect(parseRows([tierRow('custom/deepseek', [{
      id: 0, threshold: '100000',
      rates: { inputCostPerMillionTokens: '3', outputCostPerMillionTokens: '4', cacheReadCostPerMillionTokens: 'n/a' }
    }])])).toEqual({ error: 'custom/deepseek 的阶梯缓存读取单价必须是非负数字。' })

    // A blank draft is skipped, the bands are stored ascending, and a flat row carries no `tiers`.
    expect(parseRows([tierRow('custom/deepseek', [
      { id: 0, threshold: '200000', rates: { inputCostPerMillionTokens: '6', outputCostPerMillionTokens: '12' } },
      { id: 1, threshold: '', rates: {} },
      { id: 2, threshold: '100000', rates: { inputCostPerMillionTokens: '4', outputCostPerMillionTokens: '8', cacheReadCostPerMillionTokens: '0.4' } }
    ])])).toEqual({
      settings: {
        priceOverrides: {
          'custom/deepseek': {
            inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2,
            tiers: [
              { threshold: 100000, inputCostPerMillionTokens: 4, outputCostPerMillionTokens: 8, cacheReadCostPerMillionTokens: 0.4 },
              { threshold: 200000, inputCostPerMillionTokens: 6, outputCostPerMillionTokens: 12 }
            ]
          }
        }
      }
    })
    expect(parseRows([tierRow('custom/deepseek', [])])).toEqual({
      settings: { priceOverrides: { 'custom/deepseek': { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2 } } }
    })
  })

  it('expands a tier editor under its row and saves the ladder without touching the seven columns', async () => {
    const save = mockApi(Promise.resolve(presets), {
      priceOverrides: {
        'custom/deepseek': {
          inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2,
          tiers: [{ threshold: 200000, inputCostPerMillionTokens: 3, outputCostPerMillionTokens: 4 }]
        },
        'custom/flat': { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2 }
      }
    })
    renderPanel()
    await Promise.resolve()
    let nodes = renderPanel()
    expect(nodes.filter(({ type }) => type === 'col')).toHaveLength(7)
    expect(nodes.filter(({ type }) => type === 'th')).toHaveLength(7)
    const pills = () => nodes.filter(({ props }) => props.className === 'price-tier-pill')
    expect(pills().map(({ props }) => props.children)).toEqual(['阶梯 1', '阶梯'])
    expect(pills().map(({ props }) => props['aria-expanded'])).toEqual([false, false])
    expect(nodes.some(({ props }) => props.className === 'price-tier-subrow')).toBe(false)
    expect(footerButton(nodes, '保存').props.disabled).toBe(true)

    pills()[0]!.props.onClick!({ currentTarget: {} as HTMLButtonElement })
    nodes = renderPanel()
    expect(pills()[0]!.props['aria-expanded']).toBe(true)
    expect(pills()[1]!.props['aria-expanded']).toBe(false)
    const cell = elements(nodes.find(({ props }) => props.className === 'price-tier-subrow')!.props.children)[0]!
    expect(cell.type).toBe('td')
    expect(cell.props.colSpan).toBe(7)
    const field = (label: string) => nodes.filter(({ props }) => props['aria-label'] === label)
    expect(field('custom/deepseek 阶梯阈值')[0]!.props)
      .toMatchObject({ value: '200000', placeholder: '200000', inputMode: 'numeric' })
    expect(field('custom/deepseek 阶梯输入单价').map(({ props }) => [props.value, props.placeholder, props.inputMode]))
      .toEqual([['3', '输入', 'decimal']])
    expect(field('custom/deepseek 阶梯输出单价').map(({ props }) => props.value)).toEqual(['4'])
    expect(nodes.filter(({ props }) => props['aria-label'] === '移除 custom/deepseek 阶梯')).toHaveLength(1)
    // Expanding the editor alone is not an unsaved change.
    expect(footerButton(nodes, '保存').props.disabled).toBe(true)

    nodes.find(({ type, props }) => type === 'button' && props.className === 'price-tier-add')!
      .props.onClick!({ currentTarget: {} as HTMLButtonElement })
    nodes = renderPanel()
    expect(pills()[0]!.props.children).toBe('阶梯 2')
    expect(field('custom/deepseek 阶梯阈值').map(({ props }) => props.value)).toEqual(['200000', ''])
    // A new band is a real change the form will save.
    expect(footerButton(nodes, '保存').props.disabled).toBe(false)

    field('custom/deepseek 阶梯阈值')[1]!.props.onChange!({ target: { value: '300000' } })
    nodes = renderPanel()
    field('custom/deepseek 阶梯输入单价')[1]!.props.onChange!({ target: { value: '5' } })
    nodes = renderPanel()
    field('custom/deepseek 阶梯输出单价')[1]!.props.onChange!({ target: { value: '6' } })
    nodes = renderPanel()
    footerButton(nodes, '保存').props.onClick!({ currentTarget: {} as HTMLButtonElement })
    await Promise.resolve()
    await Promise.resolve()
    expect(save).toHaveBeenCalledOnce()
    expect(save.mock.calls[0]![0]).toEqual({
      priceOverrides: {
        'custom/deepseek': {
          inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2,
          tiers: [
            { threshold: 200000, inputCostPerMillionTokens: 3, outputCostPerMillionTokens: 4 },
            { threshold: 300000, inputCostPerMillionTokens: 5, outputCostPerMillionTokens: 6 }
          ]
        },
        'custom/flat': { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2 }
      }
    })
    nodes = renderPanel()
    expect(nodes.filter(({ type }) => type === 'col')).toHaveLength(7)
    expect(nodes.filter(({ type }) => type === 'th')).toHaveLength(7)
  })
})
