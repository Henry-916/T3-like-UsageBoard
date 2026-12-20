import { BrowserWindow } from 'electron'
import type { Rectangle } from 'electron'
import { usageChannels } from '../shared/ipc'

interface Options {
  iconPath: string
  preload: string
  load(window: BrowserWindow): Promise<void>
  isBusy(): boolean
  onUsageVisible(visible: boolean): void
  onLoadError(): void
}

const idleMs = 5 * 60_000

export function createMainPanel(options: Options) {
  let panel: BrowserWindow | undefined
  let bounds: Rectangle | undefined
  let maximized = false
  let initialized = false
  let requested = false
  let ready = false
  let stopping = false
  let hiddenToTray = false
  let safeToEvict = true
  let usageVisible = false
  let eviction: ReturnType<typeof setTimeout> | undefined

  function updateUsageVisible(visible: boolean, notifyReopen = true): void {
    if (usageVisible === visible) return
    const reopened = notifyReopen && visible && ready && !stopping &&
      panel !== undefined && !panel.isDestroyed()
    usageVisible = visible
    options.onUsageVisible(visible)
    // Only an existing, already-ready window coming back from hide/minimize is
    // a reopen: first display, an already-visible refocus and blur/refocus
    // never reach this transition.
    if (reopened) send(usageChannels.mainReopened)
  }

  function cancelEviction(): void {
    clearTimeout(eviction)
    eviction = undefined
  }

  function isCurrent(window: BrowserWindow): boolean {
    return panel === window && !window.isDestroyed()
  }

  function savePlacement(window: BrowserWindow): void {
    bounds = window.getNormalBounds()
    maximized = window.isMaximized()
  }

  function reportLoadFailure(window: BrowserWindow): void {
    if (stopping || !isCurrent(window)) return
    options.onLoadError()
    if (ready) savePlacement(window)
    window.destroy()
  }

  function guardsChanged(): void {
    if (stopping || !hiddenToTray || !safeToEvict || options.isBusy()) {
      cancelEviction()
      return
    }
    const window = panel
    if (!window || eviction !== undefined) return
    eviction = setTimeout(() => {
      eviction = undefined
      if (isCurrent(window) && hiddenToTray && !window.isVisible() && safeToEvict && !options.isBusy()) {
        window.destroy()
      }
    }, idleMs)
  }

  function reveal(window: BrowserWindow): void {
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
  }

  function createWindow(): void {
    const window = new BrowserWindow({
      title: 'T3-like UsageBoard',
      width: 1100,
      height: 780,
      ...bounds,
      minWidth: 840,
      minHeight: 520,
      show: false,
      frame: false,
      backgroundColor: '#000000',
      icon: options.iconPath,
      webPreferences: {
        preload: options.preload,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false
      }
    })
    panel = window
    ready = false
    safeToEvict = true
    window.on('close', event => {
      if (stopping || !isCurrent(window)) return
      event.preventDefault()
      if (!ready) {
        window.destroy()
        return
      }
      savePlacement(window)
      requested = false
      hiddenToTray = true
      window.hide()
      updateUsageVisible(false)
      guardsChanged()
    })
    window.on('closed', () => {
      if (panel !== window) return
      panel = undefined
      requested = ready = hiddenToTray = false
      cancelEviction()
      updateUsageVisible(false)
    })
    window.on('minimize', () => { if (isCurrent(window)) updateUsageVisible(false) })
    window.on('restore', () => { if (!stopping && isCurrent(window) && !hiddenToTray) updateUsageVisible(true) })
    const sendMaximized = () => {
      if (isCurrent(window)) send(usageChannels.maximizedChanged, window.isMaximized() || window.isFullScreen())
    }
    window.on('maximize', sendMaximized)
    window.on('unmaximize', sendMaximized)
    window.on('enter-full-screen', sendMaximized)
    window.on('leave-full-screen', sendMaximized)
    window.once('ready-to-show', () => {
      if (stopping || !requested || !isCurrent(window)) return
      ready = true
      if (maximized) window.maximize()
      reveal(window)
      // The first frame is already on screen before the usage Worker starts.
      updateUsageVisible(true, false)
    })
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-frame-navigate', event => event.preventDefault())
    void options.load(window).catch(() => reportLoadFailure(window))
  }

  function requestMain(): void {
    if (stopping) return
    requested = true
    if (!initialized) return
    hiddenToTray = false
    cancelEviction()
    if (!panel || panel.isDestroyed()) {
      createWindow()
      return
    }
    if (ready) {
      reveal(panel)
      updateUsageVisible(true, true)
    }
  }

  function send(channel: string, ...args: unknown[]): void {
    if (!stopping && panel && !panel.isDestroyed() && !panel.webContents.isDestroyed()) {
      panel.webContents.send(channel, ...args)
    }
  }

  return {
    requestMain,
    initialize(startToTray: boolean): void {
      if (initialized || stopping) return
      initialized = true
      if (requested || !startToTray) requestMain()
    },
    getWindow: () => panel,
    send,
    guardsChanged,
    reportLoadFailure,
    setSafeToEvict(window: BrowserWindow, safe: boolean): void {
      if (!isCurrent(window)) return
      safeToEvict = safe
      guardsChanged()
    },
    stop(): void {
      stopping = true
      cancelEviction()
    }
  }
}
