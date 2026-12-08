import { describe, expect, it, vi } from 'vitest'
import { isSafeToEvict, reportSafeToEvict } from '../src/renderer/safeToEvict'

describe('safe to evict', () => {
  it('treats a window with nothing on screen as safe, which is the default it reports', () => {
    expect(isSafeToEvict({ modalOpen: false })).toBe(true)
    const bridge = { setMainSafeToEvict: vi.fn() }
    expect(reportSafeToEvict(isSafeToEvict({ modalOpen: false }), bridge)).toBe(true)
    expect(bridge.setMainSafeToEvict).toHaveBeenCalledWith(true)
  })

  it('holds the window while a dialog, form or unsaved draft is open', () => {
    expect(isSafeToEvict({ modalOpen: true })).toBe(false)
    expect(isSafeToEvict({ modalOpen: false, openDialog: true })).toBe(false)
    const bridge = { setMainSafeToEvict: vi.fn() }
    reportSafeToEvict(isSafeToEvict({ modalOpen: true }), bridge)
    expect(bridge.setMainSafeToEvict).toHaveBeenCalledWith(false)
  })

  it('ignores a bridge without the method, such as the tray and reminder pages', () => {
    expect(reportSafeToEvict(true, undefined)).toBe(false)
    expect(reportSafeToEvict(true, null)).toBe(false)
    expect(reportSafeToEvict(true, {})).toBe(false)
    expect(reportSafeToEvict(true, { setMainSafeToEvict: 'later' })).toBe(false)
  })

  it('reports through the window API when nothing is passed', () => {
    const bridge = { setMainSafeToEvict: vi.fn(async () => undefined) }
    const scope = globalThis as { usageApi?: unknown }
    const previous = scope.usageApi
    scope.usageApi = bridge
    try {
      expect(reportSafeToEvict(false)).toBe(true)
      expect(bridge.setMainSafeToEvict).toHaveBeenCalledWith(false)
    } finally {
      scope.usageApi = previous
    }
  })

  it('never lets a failing bridge break the window', () => {
    const broken = { setMainSafeToEvict: () => { throw new Error('bridge closed') } }
    expect(reportSafeToEvict(false, broken)).toBe(false)
  })

  it('absorbs a rejected reply from the main process', async () => {
    const rejected = { setMainSafeToEvict: vi.fn(() => Promise.reject(new Error('frame gone'))) }
    expect(reportSafeToEvict(true, rejected)).toBe(true)
    expect(rejected.setMainSafeToEvict).toHaveBeenCalledWith(true)
    await Promise.resolve()
    await Promise.resolve()
  })
})
