import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const windows: FakeWindow[] = []
const normalBounds = { x: 80, y: 140, width: 950, height: 630 }
class FakeWindow extends EventEmitter {
  visible = false
  minimized = false
  maximized = false
  dead = false
  focus = vi.fn()
  webContents = Object.assign(new EventEmitter(), {
    send: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    isDestroyed: () => this.dead
  })
  constructor(readonly options: Record<string, unknown>) { super(); windows.push(this) }
  getNormalBounds() { return normalBounds }
  isDestroyed() { return this.dead }
  isVisible() { return this.visible }
  isMinimized() { return this.minimized }
  isMaximized() { return this.maximized }
  isFullScreen() { return false }
  maximize() { this.maximized = true; this.emit('maximize') }
  minimize() { this.minimized = true; this.visible = false; this.emit('minimize') }
  restore() { this.minimized = false; this.emit('restore') }
  show() { this.visible = true }
  hide() { this.visible = false }
  close() { const preventDefault = vi.fn(); this.emit('close', { preventDefault }); return preventDefault }
  destroy() { this.dead = true; this.visible = false; this.emit('closed') }
}

vi.mock('electron', () => ({ BrowserWindow: FakeWindow }))

const { createMainPanel } = await import('../src/main/panelWindow')
const { resolveStartToTray } = await import('../src/main/startup')
const idle = 5 * 60_000

function setup(load = vi.fn(async () => {})) {
  const usage = vi.fn()
  const onLoadError = vi.fn()
  const busy = { dialog: false, login: false, switch: false }
  const main = createMainPanel({
    iconPath: 'icon.ico', preload: 'preload.js', load, onLoadError,
    isBusy: () => Object.values(busy).some(Boolean),
    onUsageVisible: usage
  })
  const open = () => {
    main.requestMain()
    const window = windows.at(-1)!
    window.emit('ready-to-show')
    return window
  }
  return { main, busy, open, load, usage, onLoadError }
}

beforeEach(() => { windows.length = 0; vi.useFakeTimers() })
afterEach(() => vi.useRealTimers())

describe('main window startup and eviction', () => {
  it('defaults to tray and creates neither window nor usage Worker until requested', () => {
    const { main, open, load, usage } = setup()
    expect(resolveStartToTray({ preferences: {} })).toBe(true)
    expect(resolveStartToTray({ preferences: { startToTray: true } })).toBe(true)
    expect(resolveStartToTray({ preferences: { startToTray: false } })).toBe(false)
    main.initialize(resolveStartToTray({ preferences: {} }))
    expect(windows).toHaveLength(0)
    expect(load).not.toHaveBeenCalled()
    expect(usage).not.toHaveBeenCalled()
    expect(open().visible).toBe(true)
    expect(usage).toHaveBeenCalledExactlyOnceWith(true)
  })

  it.each([true, false])('latches early instance activation, then shows only when ready (startToTray=%s)', startToTray => {
    const { main } = setup()
    main.requestMain()
    main.requestMain()
    expect(windows).toHaveLength(0)
    main.initialize(startToTray)
    main.requestMain()
    expect(windows).toHaveLength(1)
    expect(windows[0].options).toMatchObject({ show: false, frame: false, backgroundColor: '#000000' })
    expect(windows[0].visible).toBe(false)
    windows[0].emit('ready-to-show')
    expect(windows[0].visible).toBe(true)
  })

  it('starts normally when the tray preference is disabled, and never evicts on minimize', () => {
    const { main, usage } = setup()
    main.initialize(false)
    const window = windows[0]
    window.emit('ready-to-show')
    window.minimize()
    vi.advanceTimersByTime(2 * idle)
    expect(window.dead).toBe(false)
    expect(usage).toHaveBeenLastCalledWith(false)
    main.requestMain()
    expect(window.minimized).toBe(false)
    expect(window.visible).toBe(true)
    expect(usage).toHaveBeenLastCalledWith(true)
  })

  it('reuses before idle expiry, then destroys and restores normal bounds and maximization', () => {
    const { main, open } = setup()
    main.initialize(true)
    const old = open()
    old.maximize()
    expect(old.close()).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(idle - 1)
    main.requestMain()
    vi.advanceTimersByTime(1)
    expect(old.dead).toBe(false)
    old.close()
    vi.advanceTimersByTime(idle)
    expect(old.dead).toBe(true)
    old.webContents.send.mockClear()
    main.send('late')
    expect(old.webContents.send).not.toHaveBeenCalled()
    const replacement = open()
    expect(replacement).not.toBe(old)
    expect(replacement.options).toMatchObject(normalBounds)
    expect(replacement.maximized).toBe(true)
    expect(replacement.visible).toBe(true)
  })

  it.each(['dialog', 'login', 'switch'] as const)('restarts a full idle interval after a %s hold', key => {
    const { main, busy, open } = setup()
    main.initialize(true)
    const window = open()
    window.close()
    vi.advanceTimersByTime(idle - 1)
    busy[key] = true
    main.guardsChanged()
    vi.advanceTimersByTime(idle + 1)
    expect(window.dead).toBe(false)
    busy[key] = false
    main.guardsChanged()
    vi.advanceTimersByTime(idle - 1)
    expect(window.dead).toBe(false)
    vi.advanceTimersByTime(1)
    expect(window.dead).toBe(true)
  })

  it('blocks eviction for an editing renderer but ignores stale generations', () => {
    const { main, open } = setup()
    main.initialize(true)
    const old = open()
    main.setSafeToEvict(main.getWindow()!, false)
    old.close()
    vi.advanceTimersByTime(idle)
    expect(old.dead).toBe(false)
    const oldGeneration = main.getWindow()!
    main.setSafeToEvict(oldGeneration, true)
    vi.advanceTimersByTime(idle)
    expect(old.dead).toBe(true)
    const replacement = open()
    main.setSafeToEvict(oldGeneration, false)
    replacement.close()
    vi.advanceTimersByTime(idle)
    expect(replacement.dead).toBe(true)
  })

  it('allows load retry, ignores old ready events, and cancels eviction on quit', async () => {
    const { main, onLoadError, open } = setup(vi.fn(async () => {}).mockRejectedValueOnce(new Error('load failure')))
    main.initialize(false)
    const failed = windows[0]
    await Promise.resolve()
    expect(failed.dead).toBe(true)
    expect(onLoadError).toHaveBeenCalledOnce()
    main.requestMain()
    const current = windows[1]
    failed.emit('ready-to-show')
    expect(current.visible).toBe(false)
    open().close()
    main.stop()
    vi.advanceTimersByTime(idle)
    expect(current.dead).toBe(false)
    main.requestMain()
    expect(current.visible).toBe(false)
  })

  it('ignores the aborted load of a window closed before first paint', async () => {
    let reject!: (reason: Error) => void
    const firstLoad = new Promise<void>((_, fail) => { reject = fail })
    const { main, onLoadError, open } = setup(vi.fn(async () => {}).mockReturnValueOnce(firstLoad))
    main.initialize(false)
    windows[0].close()
    expect(windows[0].dead).toBe(true)
    const replacement = open()
    reject(new Error('old navigation stopped'))
    await Promise.resolve()
    expect(onLoadError).not.toHaveBeenCalled()
    expect(replacement.visible).toBe(true)
  })

  it('discards a loaded window if its dashboard chunk fails, allowing another request', () => {
    const { main, onLoadError, open } = setup()
    main.initialize(false)
    const failed = open()
    const generation = main.getWindow()!
    main.reportLoadFailure(generation)
    expect(failed.dead).toBe(true)
    expect(onLoadError).toHaveBeenCalledOnce()
    const replacement = open()
    main.reportLoadFailure(generation)
    expect(onLoadError).toHaveBeenCalledOnce()
    expect(replacement.visible).toBe(true)
  })

  it('sends mainReopened only when a ready live window returns from tray hide or minimize', () => {
    const { main, open } = setup()
    main.initialize(true)
    const window = open()
    const reopenedCalls = () => window.webContents.send.mock.calls.filter(([ch]) => ch === 'usage:window-reopened')

    // Initial ready-to-show and refocusing an already visible window must not emit mainReopened.
    expect(reopenedCalls()).toHaveLength(0)
    main.requestMain()
    expect(reopenedCalls()).toHaveLength(0)

    // Returning from tray hide emits once.
    window.close()
    main.requestMain()
    expect(reopenedCalls()).toHaveLength(1)

    // Returning from minimize via restore emits once.
    window.minimize()
    window.restore()
    expect(reopenedCalls()).toHaveLength(2)
  })
})
