import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ openAtLogin: false, failGet: false, calls: [] as Record<string, unknown>[] }))
vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => 'C:/app',
    getLoginItemSettings: () => {
      if (state.failGet) throw new Error('registry unavailable')
      return { openAtLogin: state.openAtLogin }
    },
    setLoginItemSettings: (item: Record<string, unknown>) => {
      state.calls.push(item)
      state.openAtLogin = item.openAtLogin === true
    }
  }
}))

const { getLaunchAtLogin, setLaunchAtLogin } = await import('../src/main/launchAtLogin')
const { readConfig } = await import('../src/main/configStore')

const dirs: string[] = []
async function userDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'usageboard-launch-'))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})
beforeEach(() => {
  state.openAtLogin = false
  state.failGet = false
  state.calls.length = 0
})

describe('launch at login', () => {
  it('defaults to off and writes the system state back to config', async () => {
    const userData = await userDataDir()
    expect(await getLaunchAtLogin(userData)).toBe(false)
    expect(await setLaunchAtLogin(userData, true)).toBe(true)
    expect(state.calls[0]).toMatchObject({ openAtLogin: true, args: ['--auto-launch'] })
    expect((await readConfig(userData)).preferences.launchAtLogin).toBe(true)
    expect(await getLaunchAtLogin(userData)).toBe(true)
  })

  it('falls back to the stored preference and never persists a guessed value on registry failure', async () => {
    const userData = await userDataDir()
    await writeFile(join(userData, 'config.json'), JSON.stringify({ preferences: { launchAtLogin: true } }))
    state.failGet = true
    expect(await getLaunchAtLogin(userData)).toBe(true)
    await expect(setLaunchAtLogin(userData, false)).rejects.toThrow('无法更新开机自启设置。')
    expect((await readConfig(userData)).preferences.launchAtLogin).toBe(true)
  })
})
