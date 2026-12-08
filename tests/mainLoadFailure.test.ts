import { describe, expect, it, vi } from 'vitest'
import { reportMainLoadFailure } from '../src/renderer/mainLoadFailure'

describe('main load failure report', () => {
  it('asks the main process to drop the blank window exactly once', () => {
    const bridge = { reportMainLoadFailure: vi.fn(async () => undefined) }
    expect(reportMainLoadFailure(bridge)).toBe(true)
    expect(bridge.reportMainLoadFailure).toHaveBeenCalledTimes(1)
  })

  it('reports through the window API when nothing is passed', () => {
    const bridge = { reportMainLoadFailure: vi.fn() }
    const scope = globalThis as { usageApi?: unknown }
    const previous = scope.usageApi
    scope.usageApi = bridge
    try {
      expect(reportMainLoadFailure()).toBe(true)
      expect(bridge.reportMainLoadFailure).toHaveBeenCalledTimes(1)
    } finally {
      scope.usageApi = previous
    }
  })

  it('is a no-op where the bridge is missing, such as the tray and reminder pages', () => {
    expect(reportMainLoadFailure(undefined)).toBe(false)
    expect(reportMainLoadFailure(null)).toBe(false)
    expect(reportMainLoadFailure({})).toBe(false)
    expect(reportMainLoadFailure({ reportMainLoadFailure: 'later' })).toBe(false)
  })

  it('never throws when the bridge fails or the window is already gone', async () => {
    expect(reportMainLoadFailure({ reportMainLoadFailure: () => { throw new Error('no window') } })).toBe(false)
    const rejected = { reportMainLoadFailure: vi.fn(() => Promise.reject(new Error('frame gone'))) }
    expect(reportMainLoadFailure(rejected)).toBe(true)
    await Promise.resolve()
    await Promise.resolve()
  })
})
