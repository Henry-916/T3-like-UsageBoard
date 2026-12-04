import { isAbsolute } from 'node:path'
import { app } from 'electron'
import { readConfig, updateConfig } from './configStore'

interface LoginItem {
  path: string
  args: string[]
}

/** Packaged installs and portable builds both keep the current executable path. */
export function resolveLoginItem(): LoginItem {
  const portable = app.isPackaged && process.env.PORTABLE_EXECUTABLE_FILE
  const path = portable && isAbsolute(portable) && /\.exe$/i.test(portable) ? portable : process.execPath
  const args = process.defaultApp ? [`"${app.getAppPath()}"`, '--auto-launch'] : ['--auto-launch']
  return { path, args }
}

export async function getLaunchAtLogin(userData: string): Promise<boolean> {
  try {
    return app.getLoginItemSettings(resolveLoginItem()).openAtLogin
  } catch {
    return (await readConfig(userData)).preferences.launchAtLogin ?? false
  }
}

export async function setLaunchAtLogin(userData: string, enabled: boolean): Promise<boolean> {
  const loginItem = resolveLoginItem()
  let launchAtLogin: boolean
  try {
    app.setLoginItemSettings({ ...loginItem, openAtLogin: enabled })
    launchAtLogin = app.getLoginItemSettings(loginItem).openAtLogin
  } catch {
    // Only a confirmed system state is persisted, so a failed registry write is never reported as saved.
    throw new Error('无法更新开机自启设置。')
  }
  await updateConfig(userData, config => ({
    ...config,
    preferences: { ...config.preferences, launchAtLogin }
  }))
  return launchAtLogin
}
