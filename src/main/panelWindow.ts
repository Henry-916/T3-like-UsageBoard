import { BrowserWindow } from 'electron'
import { usageChannels } from '../shared/ipc'
import { shouldShowOnReady } from './startup'

interface Options {
  iconPath: string
  preload: string
  startToTray: boolean
  showPanel(): void
  load(window: BrowserWindow): void
  onClosed?(): void
  /** Return true to keep the app running and hide the window instead of closing it. */
  hideOnClose?(): boolean
}

/**
 * The main window always starts hidden (`show: false`); with start-to-tray on it
 * never pops on ready-to-show, so the renderer's visibility guard stays `hidden`.
 */
export function createPanelWindow(options: Options): BrowserWindow {
  const window = new BrowserWindow({
    title: 'T3-like UsageBoard',
    width: 1100,
    height: 780,
    minWidth: 840,
    minHeight: 520,
    show: false,
    // With show:false, `document.visibilityState` is only accurate when painting is deferred;
    // deferring also suppresses ready-to-show, which tray-only startup does not need.
    paintWhenInitiallyHidden: !options.startToTray,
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
  window.on('close', event => {
    if (!options.hideOnClose?.()) return
    event.preventDefault()
    window.hide()
  })
  window.on('closed', () => options.onClosed?.())
  const sendMaximized = () => {
    if (window.isDestroyed() || window.webContents.isDestroyed()) return
    window.webContents.send(usageChannels.maximizedChanged, window.isMaximized() || window.isFullScreen())
  }
  window.on('maximize', sendMaximized)
  window.on('unmaximize', sendMaximized)
  window.on('enter-full-screen', sendMaximized)
  window.on('leave-full-screen', sendMaximized)
  if (shouldShowOnReady(options.startToTray)) window.once('ready-to-show', options.showPanel)
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-frame-navigate', (event) => event.preventDefault())
  options.load(window)
  return window
}
