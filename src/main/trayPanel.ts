import { join } from 'node:path'
import { BrowserWindow, screen } from 'electron'
import type { Point, Rectangle } from 'electron'
import { usageChannels } from '../shared/ipc'
import { hasTrayBounds, positionTrayPanel, trayPanelMaxHeight, trayPanelWidth } from './trayPanelPosition'

interface Options {
  iconPath: string
  rendererUrl?: string
  showMain(): void
}

export function createTrayPanel({ iconPath, rendererUrl, showMain }: Options) {
  let panel: BrowserWindow | undefined
  let anchor: Rectangle | undefined
  let fallbackPoint: Point | undefined
  let preferredHeight = 116
  let requested = false
  let ready = false
  let lastBlurAt = -Infinity
  let blurTimer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  const pendingBroadcasts = new Map<string, unknown[]>()
  // Switching writes credentials and restarts the provider app, which may steal focus.
  let switching = false

  function applyBounds(): void {
    const window = panel
    if (!window || !anchor || !fallbackPoint) return
    const display = hasTrayBounds(anchor)
      ? screen.getDisplayMatching(anchor)
      : screen.getDisplayNearestPoint(fallbackPoint)
    const work = display.workArea
    let next = positionTrayPanel(anchor, display, preferredHeight)
    let actual = window.getBounds()
    for (let attempt = 0; attempt < 3; attempt++) {
      if (next.x !== actual.x || next.y !== actual.y || next.width !== actual.width || next.height !== actual.height) {
        window.setBounds(next)
      }
      actual = window.getBounds()
      // A fractional Windows DPI scale can expand an Electron rectangle by a DIP after setBounds().
      const dw = Math.max(0, actual.width - Math.min(trayPanelWidth, work.width))
      const dh = Math.max(0, actual.height - Math.min(trayPanelMaxHeight, work.height))
      const dx = Math.max(work.x - actual.x, Math.min(0, work.x + work.width - actual.x - actual.width + dw))
      const dy = Math.max(work.y - actual.y, Math.min(0, work.y + work.height - actual.y - actual.height + dh))
      if (!dw && !dh && !dx && !dy) return
      next = { x: next.x + dx, y: next.y + dy, width: next.width - dw, height: next.height - dh }
    }
  }

  function hide(): void {
    clearTimeout(blurTimer)
    requested = false
    const window = panel
    if (!window || window.isDestroyed()) return
    if (window.isVisible()) window.hide()
  }

  function show(): void {
    if (!requested || !ready || !panel) return
    const window = panel
    applyBounds()
    window.show()
    window.focus()
    if (!pendingBroadcasts.size) return
    const pending = [...pendingBroadcasts]
    pendingBroadcasts.clear()
    if (window.isDestroyed() || window.webContents.isDestroyed()) return
    for (const [channel, args] of pending) window.webContents.send(channel, ...args)
  }

  function createWindow(): void {
    const window = new BrowserWindow({
      title: '托盘额度',
      icon: iconPath,
      width: trayPanelWidth,
      height: preferredHeight,
      useContentSize: true,
      frame: false,
      resizable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      // Keep document.visibilityState hidden even if toggled closed before the first show.
      paintWhenInitiallyHidden: false,
      backgroundColor: '#111111',
      roundedCorners: true,
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false
      }
    })
    panel = window
    ready = false
    applyBounds()
    screen.on('display-metrics-changed', applyBounds)
    screen.on('display-removed', applyBounds)
    window.on('blur', () => {
      if (switching || panel !== window || !requested || !window.isVisible()) return
      clearTimeout(blurTimer)
      blurTimer = setTimeout(() => {
        if (switching || panel !== window || window.isDestroyed() || !window.isVisible() || window.isFocused()) return
        lastBlurAt = performance.now()
        hide()
      }, 120)
    })
    window.on('focus', () => { if (panel === window) clearTimeout(blurTimer) })
    window.on('close', event => { event.preventDefault(); if (panel === window) hide() })
    window.on('closed', () => {
      if (panel !== window) return
      clearTimeout(blurTimer)
      pendingBroadcasts.clear()
      screen.removeListener('display-metrics-changed', applyBounds)
      screen.removeListener('display-removed', applyBounds)
      panel = undefined
      ready = false
      requested = false
    })
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-frame-navigate', event => event.preventDefault())
    window.webContents.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && input.key === 'Escape') {
        event.preventDefault()
        window.webContents.send(usageChannels.trayEscape)
      }
    })
    const load = rendererUrl
      ? window.loadURL(new URL('#tray', rendererUrl).href)
      : window.loadFile(join(__dirname, '../renderer/index.html'), { hash: 'tray' })
    void load.then(() => {
      if (stopped || panel !== window || window.isDestroyed()) return
      ready = true
      show()
    }, () => {
      if (!window.isDestroyed()) window.destroy()
    })
  }

  return {
    toggle(bounds: Rectangle): void {
      if (stopped) return
      if (requested) {
        hide()
        return
      }
      // On Windows, clicking the tray icon may blur the visible popup before the click arrives.
      if (performance.now() - lastBlurAt < 150) return
      anchor = bounds
      fallbackPoint = screen.getCursorScreenPoint()
      requested = true
      if (panel) show()
      else createWindow()
    },
    hide,
    destroy(): void {
      stopped = true
      requested = false
      clearTimeout(blurTimer)
      pendingBroadcasts.clear()
      if (panel && !panel.isDestroyed()) panel.destroy()
    },
    openMain(): void {
      hide()
      showMain()
    },
    getWindow: () => panel,
    setSwitching(active: boolean): void {
      switching = active
      if (!active && requested && panel && !panel.isDestroyed() && panel.isVisible() && !panel.isFocused()) {
        panel.focus()
      }
    },
    resize(height: number): void {
      if (!Number.isFinite(height) || height <= 0) return
      preferredHeight = Math.min(trayPanelMaxHeight, Math.ceil(height))
      applyBounds()
    },
    send(channel: string, ...args: unknown[]): void {
      if (!panel || panel.isDestroyed() || panel.webContents.isDestroyed()) return
      if (!panel.isVisible() &&
        (channel === usageChannels.limitsUpdated || channel === usageChannels.channelsUpdated)) {
        pendingBroadcasts.set(channel, args)
        return
      }
      panel.webContents.send(channel, ...args)
    }
  }
}
