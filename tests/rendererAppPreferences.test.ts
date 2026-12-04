import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppPreferencesSnapshot } from '../src/shared/types'
import { useAppPreferences } from '../src/renderer/hooks/useAppPreferences'

const hooks = vi.hoisted(() => ({ slots: [] as unknown[], cursor: 0, cleanup: undefined as (() => void) | undefined }))
vi.mock('react', () => ({
  useCallback: (callback: unknown) => callback,
  useRef(initial: unknown) {
    const index = hooks.cursor++
    return hooks.slots[index] ??= { current: initial }
  },
  useState(initial: unknown) {
    const index = hooks.cursor++
    if (!(index in hooks.slots)) hooks.slots[index] = initial
    return [hooks.slots[index], (value: unknown) => { hooks.slots[index] = value }]
  },
  useEffect(effect: () => () => void) {
    hooks.cleanup ??= effect()
  }
}))

const initial: AppPreferencesSnapshot = {
  currency: 'USD', launchAtLogin: false, startToTray: true, customUsdToCnyRate: null,
  exchangeRate: { source: 'fallback', fetchedAt: null, usdToCny: 7.25 }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function fixture() {
  let push: (snapshot: AppPreferencesSnapshot) => void
  const initialRead = deferred<AppPreferencesSnapshot>()
  const unsubscribe = vi.fn()
  const api = {
    getAppPreferences: vi.fn(() => initialRead.promise),
    onAppPreferencesUpdated: vi.fn((listener: typeof push) => { push = listener; return unsubscribe }),
    saveAppPreferences: vi.fn<(patch: { currency: string }) => Promise<AppPreferencesSnapshot>>(),
    refreshExchangeRate: vi.fn<() => Promise<AppPreferencesSnapshot>>()
  }
  vi.stubGlobal('window', { usageApi: api })
  const render = () => { hooks.cursor = 0; return useAppPreferences() }
  render()
  return { api, initialRead, render, push: (snapshot: AppPreferencesSnapshot) => push(snapshot), unsubscribe }
}

afterEach(() => {
  hooks.cleanup?.()
  hooks.cleanup = undefined
  hooks.slots.length = 0
  vi.unstubAllGlobals()
})

describe('renderer app preferences', () => {
  it('uses the pushed snapshot over the initial read and prefers the manual rate', async () => {
    const { initialRead, render, push, unsubscribe } = fixture()
    push({ ...initial, currency: 'CNY', customUsdToCnyRate: 8 })
    initialRead.resolve(initial)
    await initialRead.promise
    expect(render()).toMatchObject({ currency: 'CNY', usdToCny: 8 })

    hooks.cleanup?.()
    hooks.cleanup = undefined
    push(initial)
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    // The hook slots retain the snapshot; the released listener did not update it.
    expect(hooks.slots[0]).toMatchObject({ currency: 'CNY' })
  })

  it('switches both consumers optimistically and returns to the confirmed currency on failure', async () => {
    const { api, render, push } = fixture()
    push(initial)
    const updated = { ...initial, currency: 'CNY' } as const
    const write = deferred<AppPreferencesSnapshot>()
    api.saveAppPreferences.mockReturnValueOnce(write.promise).mockRejectedValueOnce(new Error('save failed'))
    const saving = render().save({ currency: 'CNY' })
    expect(render()).toMatchObject({ currency: 'CNY', preferences: { currency: 'CNY' } })
    expect(api.saveAppPreferences).toHaveBeenCalledExactlyOnceWith({ currency: 'CNY' })
    push(updated)
    write.resolve(updated)
    await saving
    const failing = render().save({ currency: 'USD' })
    expect(render().currency).toBe('USD')
    await expect(failing).rejects.toThrow('save failed')
    expect(render()).toMatchObject({ currency: 'CNY', preferences: { currency: 'CNY' } })
  })

  it('keeps newer preferences when a refresh reply races with a broadcast', async () => {
    const { api, render, push } = fixture()
    const reply = deferred<AppPreferencesSnapshot>()
    api.refreshExchangeRate.mockReturnValue(reply.promise)
    const refreshing = render().refresh()
    push({ ...initial, currency: 'CNY', exchangeRate: { source: 'live', fetchedAt: '2026-12-04T00:00:00Z', usdToCny: 7.31 } })
    reply.resolve(initial)
    await refreshing
    expect(render()).toMatchObject({ currency: 'CNY', usdToCny: 7.31 })
  })
})
