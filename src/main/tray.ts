import { app, Menu, Tray } from 'electron'
import type { Rectangle } from 'electron'
import { debounceTrayClick } from './trayPanelPosition'

interface TrayActions {
  show(): void
  togglePanel(bounds: Rectangle): void
}

export function createTray(iconPath: string, actions: TrayActions): Tray {
  const tray = new Tray(iconPath)
  tray.setToolTip('T3-like UsageBoard')
  tray.on('click', debounceTrayClick(() => actions.togglePanel(tray.getBounds())))
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示主面板', click: actions.show },
    { type: 'separator' },
    { label: '退出', click: () => app.quit() }
  ]))
  return tray
}
