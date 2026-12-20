import { describe, expect, it, vi } from 'vitest'
import { isSafeToEvict, reportSafeToEvict } from '../src/renderer/safeToEvict'

const mainWindowMock = vi.hoisted(() => ({ windows: [] as any[], order: [] as string[] }))
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  class FakeBrowserWindow extends EventEmitter {
    visible = false
    minimized = false
    maximized = false
    dead = false
    webContents = Object.assign(new EventEmitter(), {
      send: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      isDestroyed: () => this.dead,
    })
    constructor(readonly options: Record<string, unknown>) {
      super()
      mainWindowMock.windows.push(this)
    }
    getNormalBounds() { return { x: 80, y: 140, width: 950, height: 630 } }
    isDestroyed() { return this.dead }
    isVisible() { return this.visible }
    isMinimized() { return this.minimized }
    isMaximized() { return this.maximized }
    isFullScreen() { return false }
    show() { this.visible = true; mainWindowMock.order.push('show') }
    hide() { this.visible = false }
    focus() { mainWindowMock.order.push('focus') }
    restore() { this.minimized = false; this.emit('restore') }
    close() {
      const preventDefault = vi.fn()
      this.emit('close', { preventDefault })
      return preventDefault
    }
    destroy() { this.dead = true; this.visible = false; this.emit('closed') }
  }
  return { BrowserWindow: FakeBrowserWindow }
})
const { createMainPanel } = await import('../src/main/panelWindow')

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

describe('main panel usage visibility timing', () => {
  it('starts usage after ready-to-show without mainReopened, then sends it on hot restore', () => {
    mainWindowMock.windows.length = 0
    mainWindowMock.order.length = 0
    const usage = vi.fn((visible: boolean) => { mainWindowMock.order.push(`usage:${visible}`) })
    const main = createMainPanel({
      iconPath: 'icon.ico',
      preload: 'preload.js',
      load: async () => {},
      isBusy: () => false,
      onLoadError: vi.fn(),
      onUsageVisible: usage
    })
    main.initialize(false)
    const window = mainWindowMock.windows[0]
    const sent = window.webContents.send as ReturnType<typeof vi.fn>
    const reopened = () => sent.mock.calls.filter(([channel]) => channel === 'usage:window-reopened')

    // Cold creation: no Worker start until the first frame is ready.
    expect(window.visible).toBe(false)
    expect(usage).not.toHaveBeenCalled()
    expect(reopened()).toHaveLength(0)

    mainWindowMock.order.length = 0
    window.emit('ready-to-show')
    expect(window.visible).toBe(true)
    expect(mainWindowMock.order).toEqual(['show', 'focus', 'usage:true'])
    expect(reopened()).toHaveLength(0)

    // Refocusing the already visible window is not a reopen.
    mainWindowMock.order.length = 0
    main.requestMain()
    expect(usage).toHaveBeenCalledTimes(1)
    expect(reopened()).toHaveLength(0)

    // Hot restore from tray hide reveals first, then signals reopened once.
    window.close()
    expect(window.visible).toBe(false)
    expect(usage).toHaveBeenLastCalledWith(false)
    mainWindowMock.order.length = 0
    main.requestMain()
    expect(mainWindowMock.order).toEqual(['show', 'focus', 'usage:true'])
    expect(reopened()).toHaveLength(1)
    expect(reopened()[0]).toEqual(['usage:window-reopened'])
  })
})
