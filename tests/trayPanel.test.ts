import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { usageChannels } from '../src/shared/ipc'
import { createTrayPanel } from '../src/main/trayPanel'
import { createCreditReminderWindow } from '../src/main/creditReminderWindow'

const mocks = vi.hoisted(() => ({ windows: [] as any[], sent: vi.fn() }))
vi.mock('electron', () => {
  class FakeBrowserWindow {
    handlers = new Map<string, (...args: any[]) => void>()
    bounds = { x: 0, y: 0, width: 360, height: 116 }
    visible = false
    focused = false
    destroyed = false
    webContents = {
      handlers: new Map<string, (...args: any[]) => void>(),
      setWindowOpenHandler: vi.fn(),
      on(name: string, handler: (...args: any[]) => void) { this.handlers.set(name, handler) },
      send: mocks.sent,
      isDestroyed: () => false
    }
    constructor() { mocks.windows.push(this) }
    setBounds(next: typeof this.bounds) { this.bounds = { ...next } }
    getBounds() { return { ...this.bounds } }
    isVisible() { return this.visible }
    isFocused() { return this.focused }
    show() { this.visible = true }
    showInactive() { this.visible = true }
    focus() { this.focused = true; this.fire('focus') }
    hide() { this.visible = false; this.focused = false }
    blur() {
      if (!this.focused) return
      this.focused = false
      this.fire('blur')
    }
    isDestroyed() { return this.destroyed }
    destroy() { this.destroyed = true; this.fire('closed') }
    on(name: string, handler: (...args: any[]) => void) { this.handlers.set(name, handler) }
    once(name: string, handler: (...args: any[]) => void) { this.handlers.set(name, handler) }
    loadURL() { return Promise.resolve() }
    loadFile() { return Promise.resolve() }
    fire(name: string, ...args: any[]) { this.handlers.get(name)?.(...args) }
  }
  const display = {
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1040 }
  }
  return {
    BrowserWindow: FakeBrowserWindow,
    screen: {
      getDisplayMatching: () => display,
      getDisplayNearestPoint: () => display,
      getPrimaryDisplay: () => display,
      getCursorScreenPoint: () => ({ x: 32, y: 32 }),
      on: vi.fn(),
      removeListener: vi.fn()
    }
  }
})

const bounds = { x: 20, y: 20, width: 24, height: 24 }
const open = async () => {
  const showMain = vi.fn()
  const tray = createTrayPanel({ iconPath: 'icon.png', rendererUrl: 'http://localhost/', showMain })
  tray.toggle(bounds)
  const window = mocks.windows.at(-1)!
  await Promise.resolve()
  return { tray, window, showMain }
}

describe('tray panel focus protection', () => {
  beforeEach(() => {
    mocks.windows.length = 0
    mocks.sent.mockClear()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    ;(globalThis as any).__dirname = process.cwd()
  })
  afterEach(() => vi.useRealTimers())

  it('debounces blur for 120ms and cancels on refocus', async () => {
    const first = await open()
    first.window.blur()
    vi.advanceTimersByTime(119)
    expect(first.window.visible).toBe(true)
    first.window.focus()
    vi.advanceTimersByTime(120)
    expect(first.window.visible).toBe(true)
    first.window.blur()
    vi.advanceTimersByTime(120)
    expect(first.window.visible).toBe(false)
  })

  it('keeps the existing switch focus protection', async () => {
    const second = await open()
    second.tray.setSwitching(true)
    second.window.blur()
    expect(second.window.visible).toBe(true)
    expect(second.window.isFocused()).toBe(false)
    second.tray.setSwitching(false)
    expect(second.window.isFocused()).toBe(true)
    second.window.blur()
    vi.advanceTimersByTime(120)
    expect(second.window.visible).toBe(false)
  })

  it('does not refocus a panel dismissed mid-switch', async () => {
    const { tray, window } = await open()
    tray.setSwitching(true)
    tray.hide()
    tray.setSwitching(false)
    expect(window.visible).toBe(false)
    expect(window.isFocused()).toBe(false)
  })

  it('forwards Escape for layered dismissal; explicit hide does not wait for blur', async () => {
    const { tray, window } = await open()
    window.blur()
    window.webContents.handlers.get('before-input-event')?.({ preventDefault() {} }, { type: 'keyDown', key: 'Escape' })
    expect(mocks.sent).toHaveBeenCalledWith(usageChannels.trayEscape)
    expect(window.visible).toBe(true)
    tray.hide()
    expect(window.visible).toBe(false)
  })

  it('toggles off immediately and keeps the hidden panel reusable past 30 seconds', async () => {
    const { tray, window } = await open()
    window.blur()
    tray.toggle(bounds)
    expect(window.visible).toBe(false)
    vi.advanceTimersByTime(30_000)
    expect(window.destroyed).toBe(false)
    vi.advanceTimersByTime(5 * 60_000)
    expect(window.destroyed).toBe(false)
    tray.toggle(bounds)
    expect(window.visible).toBe(true)
    expect(mocks.windows).toHaveLength(1)
    expect(mocks.windows.at(-1)).toBe(window)
  })

  it('folds hidden limits and channel updates and flushes the latest once on show', async () => {
    const { tray, window } = await open()
    window.blur()
    tray.toggle(bounds)
    expect(window.visible).toBe(false)
    mocks.sent.mockClear()
    tray.send(usageChannels.limitsUpdated, { limits: 1 })
    tray.send(usageChannels.limitsUpdated, { limits: 2 })
    tray.send(usageChannels.channelsUpdated, { channels: 1 })
    tray.send(usageChannels.channelsUpdated, { channels: 2 })
    tray.send(usageChannels.trayEscape)
    expect(mocks.sent).toHaveBeenCalledTimes(1)
    expect(mocks.sent).toHaveBeenCalledWith(usageChannels.trayEscape)
    mocks.sent.mockClear()
    tray.toggle(bounds)
    expect(window.visible).toBe(true)
    expect(mocks.sent.mock.calls).toEqual([
      [usageChannels.limitsUpdated, { limits: 2 }],
      [usageChannels.channelsUpdated, { channels: 2 }]
    ])
    // The folded values are consumed once; the next visible send goes straight through.
    mocks.sent.mockClear()
    tray.send(usageChannels.limitsUpdated, { limits: 3 })
    expect(mocks.sent.mock.calls).toEqual([[usageChannels.limitsUpdated, { limits: 3 }]])
  })

  it('opens main immediately and cancels pending tray work at shutdown', async () => {
    const { tray, window, showMain } = await open()
    window.blur()
    tray.openMain()
    expect(window.visible).toBe(false)
    expect(showMain).toHaveBeenCalledOnce()
    tray.destroy()
    expect(window.destroyed).toBe(true)
    vi.advanceTimersByTime(30_000)
    tray.toggle(bounds)
    expect(mocks.windows).toHaveLength(1)
  })

  it('keeps the reminder inactive and recycles after 15 seconds only if still hidden', async () => {
    const reminder = createCreditReminderWindow({ iconPath: 'icon.png', rendererUrl: 'http://localhost/' })
    reminder.show()
    const window = mocks.windows.at(-1)!
    await Promise.resolve()
    expect(window.visible).toBe(true)
    expect(window.focused).toBe(false)
    reminder.hide()
    vi.advanceTimersByTime(14_999)
    reminder.show()
    vi.advanceTimersByTime(1)
    expect(window.destroyed).toBe(false)
    reminder.hide()
    vi.advanceTimersByTime(15_000)
    expect(window.destroyed).toBe(true)
    expect(reminder.getWindow()).toBeUndefined()
  })
})
