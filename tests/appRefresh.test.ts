import { Children, type ReactElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { App } from '../src/renderer/App'
import type { UsageView } from '../src/renderer/usagePresentation'

const mocks = vi.hoisted(() => ({
  view: 'cost' as UsageView,
  effects: [] as (() => void | (() => void))[],
  refs: [] as { current: unknown }[],
  refIndex: 0,
  usage: vi.fn(),
  refreshIfStale: vi.fn(),
  limits: vi.fn(),
  connect: vi.fn()
}))

vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useCallback: (callback: unknown) => callback,
  useEffect: (effect: () => void) => { mocks.effects.push(effect) },
  useMemo: (factory: () => unknown) => factory(),
  useRef: (current: unknown) => {
    const slot = mocks.refIndex++
    return mocks.refs[slot] ?? (mocks.refs[slot] = { current })
  },
  useState: (initial: unknown) => [
    initial === 'cost' ? mocks.view : typeof initial === 'function' ? initial() : initial,
    vi.fn()
  ]
}))
vi.mock('../src/renderer/accountsCache', () => ({ accountsStore: () => ({ connect: mocks.connect }) }))
vi.mock('../src/renderer/hooks/useUsageData', () => ({
  useUsageData: () => ({ refresh: mocks.usage, refreshIfStale: mocks.refreshIfStale })
}))
vi.mock('../src/renderer/hooks/useLimitsData', () => ({ useLimitsData: () => ({ refresh: mocks.limits }) }))
vi.mock('../src/renderer/hooks/useUpdates', () => ({ useUpdates: () => ({}) }))
vi.mock('../src/renderer/hooks/useAppPreferences', () => ({ useAppPreferences: () => ({ currency: 'USD' }) }))
vi.mock('../src/renderer/hooks/useSafeToEvict', () => ({ useSafeToEvict: () => {} }))

afterEach(() => {
  mocks.effects.length = 0
  mocks.refs.length = 0
  mocks.refIndex = 0
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

it.each<UsageView>(['limits', 'cost', 'tokens'])('top-bar refresh and R refresh only the %s view', view => {
  mocks.view = view
  const events = new EventTarget()
  vi.stubGlobal('window', Object.assign(events, {
    usageApi: { getUiPreferences: async () => ({}), getWhatsNew: async () => ({}) }
  }))
  vi.stubGlobal('document', {
    visibilityState: 'visible', querySelector: () => null, addEventListener: vi.fn(), removeEventListener: vi.fn()
  })
  vi.stubGlobal('HTMLElement', class {})
  const tree = App() as ReactElement<{ children: ReactElement[] }>
  const bar = Children.toArray(tree.props.children)[0] as ReactElement<{ onRefresh: () => void }>
  const cleanup = mocks.effects.map(effect => effect())
  try {
    for (const trigger of [bar.props.onRefresh, () => {
      const r = Object.assign(new Event('keydown', { cancelable: true }), { key: 'r' })
      events.dispatchEvent(r)
      expect(r.defaultPrevented).toBe(true)
    }]) {
      trigger()
      if (view === 'limits') {
        expect(mocks.limits).toHaveBeenCalledExactlyOnceWith({ includeInactiveAntigravity: true })
        expect(mocks.usage).not.toHaveBeenCalled()
      } else {
        expect(mocks.usage).toHaveBeenCalledExactlyOnceWith()
        expect(mocks.limits).not.toHaveBeenCalled()
      }
      mocks.usage.mockClear()
      mocks.limits.mockClear()
    }
  } finally {
    for (const dispose of cleanup) dispose?.()
  }
})

it('refreshes usage immediately on mainReopened in usage views and defers until returning from limits', () => {
  let reopened: (() => void) | undefined
  const events = new EventTarget()
  vi.stubGlobal('window', Object.assign(events, {
    usageApi: {
      getUiPreferences: async () => ({}),
      getWhatsNew: async () => ({}),
      onMainReopened: (listener: () => void) => {
        reopened = listener
        return () => { if (reopened === listener) reopened = undefined }
      }
    }
  }))
  vi.stubGlobal('document', {
    visibilityState: 'visible', querySelector: () => null, addEventListener: vi.fn(), removeEventListener: vi.fn()
  })
  vi.stubGlobal('HTMLElement', class {})

  mocks.view = 'cost'
  mocks.refIndex = 0
  App()
  let cleanup = mocks.effects.splice(0).map(effect => effect())
  reopened?.()
  expect(mocks.refreshIfStale).toHaveBeenCalledExactlyOnceWith(30_000, false)
  for (const dispose of cleanup) dispose?.()

  // Reopening while on the limits tab defers until switching back to a usage view.
  mocks.refreshIfStale.mockClear()
  mocks.view = 'limits'
  mocks.refIndex = 0
  App()
  cleanup = mocks.effects.splice(0).map(effect => effect())
  reopened?.()
  expect(mocks.refreshIfStale).not.toHaveBeenCalled()
  for (const dispose of cleanup) dispose?.()

  mocks.view = 'tokens'
  mocks.refIndex = 0
  App()
  cleanup = mocks.effects.splice(0).map(effect => effect())
  expect(mocks.refreshIfStale).toHaveBeenCalledExactlyOnceWith(30_000, false)
  for (const dispose of cleanup) dispose?.()
})
