import { describe, expect, it, vi } from 'vitest'

const windows: FakeWindow[] = []
class FakeWindow {
  static instances = windows
  handlers = new Map<string, ((...args: unknown[]) => void)[]>()
  onceHandlers = new Map<string, ((...args: unknown[]) => void)[]>()
  webContents = {
    handlers: new Map<string, (...args: unknown[]) => void>(),
    send: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    on(name: string, handler: (...args: unknown[]) => void) { this.handlers.set(name, handler) },
    isDestroyed: () => false
  }
  constructor(readonly options: Record<string, unknown>) { windows.push(this) }
  on(name: string, handler: (...args: unknown[]) => void) {
    const list = this.handlers.get(name) ?? []
    list.push(handler)
    this.handlers.set(name, list)
  }
  once(name: string, handler: (...args: unknown[]) => void) {
    const list = this.onceHandlers.get(name) ?? []
    list.push(handler)
    this.onceHandlers.set(name, list)
  }
  isDestroyed(): boolean { return false }
  isMaximized(): boolean { return false }
  isFullScreen(): boolean { return false }
  hide(): void {}
  fire(name: string): void {
    for (const handler of this.handlers.get(name) ?? []) handler()
    for (const handler of this.onceHandlers.get(name) ?? []) handler()
  }
}

vi.mock('electron', () => ({ BrowserWindow: FakeWindow }))

const { createPanelWindow } = await import('../src/main/panelWindow')
const { resolveStartToTray, shouldShowOnReady } = await import('../src/main/startup')

function create(startToTray: boolean) {
  windows.length = 0
  const showPanel = vi.fn()
  const load = vi.fn()
  createPanelWindow({
    iconPath: 'icon.ico',
    preload: 'preload.js',
    startToTray,
    showPanel,
    load
  })
  return { window: windows[0], showPanel, load }
}

describe('main window startup visibility', () => {
  it('defaults start-to-tray to on for existing and fresh configs', () => {
    expect(resolveStartToTray({ preferences: {} })).toBe(true)
    expect(resolveStartToTray({ preferences: { startToTray: true } })).toBe(true)
    expect(resolveStartToTray({ preferences: { startToTray: false } })).toBe(false)
    expect(shouldShowOnReady(true)).toBe(false)
    expect(shouldShowOnReady(false)).toBe(true)
  })

  it('creates the window hidden and never pops on ready-to-show when starting to tray', () => {
    const { window, showPanel, load } = create(true)
    expect(window.options).toMatchObject({
      show: false, paintWhenInitiallyHidden: false, frame: false, backgroundColor: '#000000'
    })
    expect(window.onceHandlers.has('ready-to-show')).toBe(false)
    window.fire('ready-to-show')
    expect(showPanel).not.toHaveBeenCalled()
    expect(load).toHaveBeenCalledOnce()
  })

  it('shows on ready-to-show when start-to-tray is off', () => {
    const { window, showPanel } = create(false)
    expect(window.options).toMatchObject({ show: false, paintWhenInitiallyHidden: true })
    expect(window.onceHandlers.has('ready-to-show')).toBe(true)
    expect(showPanel).not.toHaveBeenCalled()
    window.fire('ready-to-show')
    expect(showPanel).toHaveBeenCalledOnce()
  })
})
