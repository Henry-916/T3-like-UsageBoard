import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { usageChannels } from '../src/shared/ipc'
import type { AppPreferencesSnapshot } from '../src/shared/types'

const handle = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ ipcMain: { handle }, clipboard: {} }))

const { registerIpc } = await import('../src/main/ipc')

function windowFixture() {
  const webContents = { mainFrame: {}, send: vi.fn(), isDestroyed: () => false }
  return {
    window: { webContents, isDestroyed: () => false } as unknown as BrowserWindow,
    event: { sender: webContents, senderFrame: webContents.mainFrame } as unknown as IpcMainInvokeEvent,
    child: { sender: webContents, senderFrame: {} } as unknown as IpcMainInvokeEvent
  }
}

const main = windowFixture()
const tray = windowFixture()
const stranger = windowFixture()
const reminder = windowFixture()
const setMainSafeToEvict = vi.fn()
const reportLoadFailure = vi.fn()
let currentMain = main.window

const snapshot: AppPreferencesSnapshot = {
  launchAtLogin: false,
  startToTray: true,
  showCurrencySwitch: false,
  currency: 'CNY',
  customUsdToCnyRate: 7.9,
  exchangeRate: { usdToCny: 6.67, source: 'fallback', fetchedAt: null }
}
const appPreferences = {
  getSnapshot: vi.fn(async () => snapshot),
  save: vi.fn(async () => snapshot),
  refreshRate: vi.fn(async () => snapshot)
}
const userData = await mkdtemp(join(tmpdir(), 'usageboard-prefs-ipc-'))
afterAll(async () => { await rm(userData, { recursive: true, force: true }) })

function invoke(channel: string, sender: IpcMainInvokeEvent, input?: unknown) {
  const registration = handle.mock.calls.find(([registered]) => registered === channel)
  if (!registration) throw new Error(`Missing handler: ${channel}`)
  return registration[1](sender, input)
}

describe('app preferences IPC', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    currentMain = main.window
    registerIpc(() => currentMain, userData, async () => { throw new Error('unused') },
      {} as never, {} as never, {} as never, {} as never, async () => {},
      { getWindow: () => tray.window, send: vi.fn() } as never,
      async () => { throw new Error('unused') }, async () => [],
      { getSnapshot: vi.fn(), saveSettings: vi.fn(), cancel: vi.fn(), dismiss: vi.fn(), getWindow: () => reminder.window, resize: vi.fn() } as never,
      appPreferences, undefined, undefined, { setSafeToEvict: setMainSafeToEvict, reportLoadFailure })
  })

  it('exposes preferences to the main window only', async () => {
    for (const sender of [tray.event, stranger.event, main.child]) {
      expect(() => invoke(usageChannels.getAppPreferences, sender)).toThrow(/Untrusted/)
      await expect(invoke(usageChannels.saveAppPreferences, sender, {})).rejects.toThrow(/Untrusted/)
      await expect(invoke(usageChannels.refreshExchangeRate, sender)).rejects.toThrow(/Untrusted/)
    }
    expect(await invoke(usageChannels.getAppPreferences, main.event)).toBe(snapshot)
  })

  it('validates and serializes preference patches before publishing the returned snapshot', async () => {
    for (const invalid of [{ customUsdToCnyRate: 0 }, { currency: 'EUR' }, { extra: true }]) {
      await expect(invoke(usageChannels.saveAppPreferences, main.event, invalid)).rejects.toThrow()
    }
    expect(appPreferences.save).not.toHaveBeenCalled()
    const patch = { currency: 'CNY', customUsdToCnyRate: 7.9, showCurrencySwitch: false }
    expect(await invoke(usageChannels.saveAppPreferences, main.event, patch)).toBe(snapshot)
    expect(appPreferences.save).toHaveBeenCalledWith(patch)
  })

  it('routes refresh-through-rate and the UI preferences currency through the shared writer', async () => {
    expect(await invoke(usageChannels.refreshExchangeRate, main.event)).toBe(snapshot)
    expect(appPreferences.refreshRate).toHaveBeenCalledOnce()

    expect(await invoke(usageChannels.savePreferences, main.event, { currency: 'CNY' })).toBeUndefined()
    expect(appPreferences.save).toHaveBeenCalledWith({ currency: 'CNY' })
  })

  it('accepts only a boolean safety signal from the current main frame and generation', () => {
    for (const sender of [tray.event, stranger.event, main.child, reminder.event]) {
      expect(() => invoke(usageChannels.mainSafeToEvict, sender, false)).toThrow(/Untrusted/)
      expect(() => invoke(usageChannels.mainLoadFailure, sender)).toThrow(/Untrusted/)
    }
    invoke(usageChannels.mainSafeToEvict, main.event, 'false')
    expect(setMainSafeToEvict).not.toHaveBeenCalled()
    invoke(usageChannels.mainSafeToEvict, main.event, false)
    expect(setMainSafeToEvict).toHaveBeenCalledExactlyOnceWith(main.window, false)
    const replacement = windowFixture()
    currentMain = replacement.window
    expect(() => invoke(usageChannels.mainSafeToEvict, main.event, true)).toThrow(/Untrusted/)
    expect(() => invoke(usageChannels.mainLoadFailure, main.event)).toThrow(/Untrusted/)
    invoke(usageChannels.mainSafeToEvict, replacement.event, true)
    expect(setMainSafeToEvict).toHaveBeenLastCalledWith(replacement.window, true)
    invoke(usageChannels.mainLoadFailure, replacement.event)
    expect(reportLoadFailure).toHaveBeenCalledExactlyOnceWith(replacement.window)
  })
})
