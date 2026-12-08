import { describe, expect, it } from 'vitest'
import { createVisibilityClock, subscribeWindowHidden, type VisibilitySource } from '../src/renderer/visibilityClock'

type FakeWindow = {
  source: VisibilitySource
  hide: () => void
  show: () => void
  listeners: () => number
}

function fakeWindow(visibilityState: DocumentVisibilityState = 'visible'): FakeWindow {
  const listeners = new Set<() => void>()
  const state = { value: visibilityState }
  const announce = () => { for (const listener of [...listeners]) listener() }
  const source: VisibilitySource = {
    get visibilityState() { return state.value },
    addEventListener: (_type, listener) => { listeners.add(listener) },
    removeEventListener: (_type, listener) => { listeners.delete(listener) }
  }
  return {
    source,
    hide: () => { state.value = 'hidden'; announce() },
    show: () => { state.value = 'visible'; announce() },
    listeners: () => listeners.size
  }
}

function timerHarness() {
  const timers: { handler: () => void; ms: number; cancelled: boolean }[] = []
  return {
    timers,
    schedule: (handler: () => void, ms: number) => {
      timers.push({ handler, ms, cancelled: false })
      return timers.length - 1
    },
    cancel: (handle: number) => { timers[handle].cancelled = true },
    live: () => timers.filter(timer => !timer.cancelled)
  }
}

describe('visibility clock', () => {
  it('does not start a countdown in a hidden window', () => {
    const page = fakeWindow('hidden')
    const timers = timerHarness()
    const ticks: number[] = []
    const clock = createVisibilityClock({
      intervalMs: 15_000, source: page.source, onTick: value => ticks.push(value),
      read: () => 1000, schedule: timers.schedule, cancel: timers.cancel
    })
    expect(ticks).toEqual([])
    expect(timers.timers).toHaveLength(0)
    clock.dispose()
  })

  it('stops on hide, and reads the clock at once when the window returns', () => {
    const page = fakeWindow()
    const timers = timerHarness()
    let current = 1000
    const ticks: number[] = []
    const clock = createVisibilityClock({
      intervalMs: 15_000, source: page.source, onTick: value => ticks.push(value),
      read: () => current, schedule: timers.schedule, cancel: timers.cancel
    })

    // Visible: one immediate read, then a timer on the configured interval.
    expect(ticks).toEqual([1000])
    expect(timers.live()).toHaveLength(1)
    expect(timers.timers[0].ms).toBe(15_000)

    current = 2000
    timers.timers[0].handler()
    expect(ticks).toEqual([1000, 2000])

    page.hide()
    expect(timers.live()).toHaveLength(0)

    // A hidden window never keeps the countdown moving.
    current = 3000
    expect(ticks).toEqual([1000, 2000])

    page.show()
    // Reappearing shows the right time immediately instead of waiting 15s.
    expect(ticks).toEqual([1000, 2000, 3000])
    expect(timers.live()).toHaveLength(1)
    expect(timers.live()[0]).not.toBe(timers.timers[0])
    clock.dispose()
  })

  it('cancels its timer and stops listening once disposed', () => {
    const page = fakeWindow()
    const timers = timerHarness()
    const clock = createVisibilityClock({
      intervalMs: 15_000, source: page.source, onTick: () => undefined,
      schedule: timers.schedule, cancel: timers.cancel
    })
    expect(page.listeners()).toBe(1)
    clock.dispose()
    expect(page.listeners()).toBe(0)
    expect(timers.live()).toHaveLength(0)

    page.hide()
    page.show()
    expect(timers.timers).toHaveLength(1)
  })

  it('can read the clock on demand while the timer is running', () => {
    const page = fakeWindow()
    const timers = timerHarness()
    let current = 10
    const ticks: number[] = []
    const clock = createVisibilityClock({
      intervalMs: 15_000, source: page.source, onTick: value => ticks.push(value),
      read: () => current, schedule: timers.schedule, cancel: timers.cancel
    })
    current = 11
    clock.tick()
    expect(ticks).toEqual([10, 11])
    page.hide()
    current = 12
    // Reading on demand also works while hidden, but the timer stays stopped.
    clock.tick()
    expect(timers.live()).toHaveLength(0)
    expect(ticks).toEqual([10, 11, 12])
    clock.dispose()
  })
})

describe('window hidden subscription', () => {
  it('reports a dismissal only when the window really becomes hidden', () => {
    const page = fakeWindow()
    const dismissed: string[] = []
    const unsubscribe = subscribeWindowHidden(page.source, () => dismissed.push('dismissed'))

    page.show()
    expect(dismissed).toEqual([])
    page.hide()
    expect(dismissed).toEqual(['dismissed'])
    page.show()
    expect(dismissed).toEqual(['dismissed'])

    unsubscribe()
    expect(page.listeners()).toBe(0)
    page.hide()
    expect(dismissed).toEqual(['dismissed'])
  })
})
