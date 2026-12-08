import { join } from 'node:path'
import { BrowserWindow, screen } from 'electron'

/** Fixed card width and the largest content height the corner window will grow to. */
export const creditReminderWidth = 340
export const creditReminderMaxHeight = 520
/** Gap between the card and the primary display's work area edges, in DIPs. */
export const creditReminderInset = 12

interface Options {
  iconPath: string
  rendererUrl?: string
}

function reminderUrl(rendererUrl: string): string {
  const url = new URL(rendererUrl)
  url.searchParams.set('view', 'reminder')
  return url.href
}

/**
 * Bottom-right reminder card for expiring Codex reset credits.
 *
 * It mirrors the tray panel's window chrome, but deliberately never focuses or
 * hides itself: the reminder stays visible until the user dismisses it, cancels
 * the pending redemption, or the app quits.
 */
export function createCreditReminderWindow({ iconPath, rendererUrl }: Options) {
  let panel: BrowserWindow | undefined
  let preferredHeight = 236
  let ready = false
  let visible = false
  let stopped = false
  let eviction: ReturnType<typeof setTimeout> | undefined

  function applyBounds(): void {
    const window = panel
    if (!window || window.isDestroyed()) return
    const work = screen.getPrimaryDisplay().workArea
    const width = Math.max(1, Math.min(creditReminderWidth, work.width - creditReminderInset * 2))
    const height = Math.max(1, Math.min(preferredHeight, creditReminderMaxHeight, work.height - creditReminderInset * 2))
    let next = {
      x: work.x + work.width - width - creditReminderInset,
      y: work.y + work.height - height - creditReminderInset,
      width,
      height
    }
    let actual = window.getBounds()
    for (let attempt = 0; attempt < 3; attempt++) {
      if (next.x !== actual.x || next.y !== actual.y || next.width !== actual.width || next.height !== actual.height) {
        window.setBounds(next)
      }
      actual = window.getBounds()
      // A fractional Windows DPI scale can expand an Electron rectangle by a DIP after setBounds().
      const dw = Math.max(0, actual.width - width)
      const dh = Math.max(0, actual.height - height)
      const dx = Math.max(work.x - actual.x, Math.min(0, work.x + work.width - actual.x - actual.width))
      const dy = Math.max(work.y - actual.y, Math.min(0, work.y + work.height - actual.y - actual.height))
      if (!dw && !dh && !dx && !dy) return
      next = { x: next.x + dx, y: next.y + dy, width: width - dw, height: height - dh }
    }
  }

  function reveal(): void {
    if (!visible || !ready || !panel || panel.isDestroyed()) return
    applyBounds()
    // showInactive() avoids taking focus from whatever the user is typing in.
    panel.showInactive()
  }

  function stopFollowingDisplays(): void {
    screen.removeListener('display-metrics-changed', applyBounds)
    screen.removeListener('display-added', applyBounds)
    screen.removeListener('display-removed', applyBounds)
  }

  function hide(): void {
    visible = false
    const window = panel
    if (!window || window.isDestroyed()) return
    if (window.isVisible()) window.hide()
    if (eviction !== undefined) return
    eviction = setTimeout(() => {
      eviction = undefined
      if (panel === window && !visible && !window.isDestroyed() && !window.isVisible()) window.destroy()
    }, 15_000)
  }

  function createWindow(): void {
    const window = new BrowserWindow({
      title: 'Codex 重置券提醒',
      icon: iconPath,
      width: creditReminderWidth,
      height: preferredHeight,
      useContentSize: true,
      frame: false,
      resizable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      // Keep document.visibilityState hidden even if dismissed before the first show.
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
    screen.on('display-added', applyBounds)
    screen.on('display-removed', applyBounds)
    // No blur handler: the card must not vanish while the user is reading it.
    window.on('close', event => { event.preventDefault(); if (panel === window) hide() })
    window.on('closed', () => {
      if (panel !== window) return
      clearTimeout(eviction)
      eviction = undefined
      stopFollowingDisplays()
      panel = undefined
      ready = false
      visible = false
    })
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-frame-navigate', event => event.preventDefault())
    const load = rendererUrl
      ? window.loadURL(reminderUrl(rendererUrl))
      : window.loadFile(join(__dirname, '../renderer/index.html'), { query: { view: 'reminder' } })
    void load.then(() => {
      if (stopped || panel !== window || window.isDestroyed()) return
      ready = true
      reveal()
    }, () => {
      if (!window.isDestroyed()) window.destroy()
    })
  }

  return {
    /** Create the card if needed and show it without stealing focus. */
    show(): void {
      if (stopped) return
      clearTimeout(eviction)
      eviction = undefined
      visible = true
      if (!panel) createWindow()
      else reveal()
    },
    hide,
    isVisible(): boolean {
      return Boolean(panel && !panel.isDestroyed() && panel.isVisible())
    },
    /** Same contract as the tray panel: clamp and re-anchor to the content height. */
    resize(height: number): void {
      if (!Number.isFinite(height) || height <= 0) return
      preferredHeight = Math.min(creditReminderMaxHeight, Math.ceil(height))
      if (visible) applyBounds()
    },
    send(channel: string, ...args: unknown[]): void {
      if (panel && !panel.isDestroyed() && !panel.webContents.isDestroyed()) panel.webContents.send(channel, ...args)
    },
    getWindow: () => panel,
    destroy(): void {
      stopped = true
      visible = false
      clearTimeout(eviction)
      if (panel && !panel.isDestroyed()) panel.destroy()
      panel = undefined
      ready = false
    }
  }
}
