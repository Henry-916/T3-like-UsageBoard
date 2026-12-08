import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { registerIpc } from '../src/main/ipc'
import { usageChannels } from '../src/shared/ipc'
import { automationSettingsSchema } from '../src/shared/automationTypes'

const handle = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ ipcMain: { handle }, clipboard: {} }))

function windowFixture() {
  const webContents = { mainFrame: {}, isDestroyed: () => false }
  return {
    window: { webContents, isDestroyed: () => false } as BrowserWindow,
    event: { sender: webContents, senderFrame: webContents.mainFrame } as IpcMainInvokeEvent,
    child: { sender: webContents, senderFrame: {} } as IpcMainInvokeEvent
  }
}

const main = windowFixture()
const tray = windowFixture()
const reminder = windowFixture()
const stranger = windowFixture()
const snapshot = { settings: automationSettingsSchema.parse({}), pendingCredits: [], history: [] }
const automation = {
  getSnapshot: vi.fn(() => snapshot),
  saveSettings: vi.fn(async () => snapshot),
  cancel: vi.fn(async () => snapshot),
  clearHistory: vi.fn(async () => snapshot),
  dismiss: vi.fn(),
  getWindow: () => reminder.window,
  resize: vi.fn()
}
const appPreferences = {
  getSnapshot: vi.fn(async () => ({}) as never),
  save: vi.fn(async () => ({}) as never),
  refreshRate: vi.fn(async () => ({}) as never)
}

function invoke(channel: string, sender: IpcMainInvokeEvent, input?: unknown) {
  const registration = handle.mock.calls.find(([registered]) => registered === channel)
  if (!registration) throw new Error(`Missing handler: ${channel}`)
  return registration[1](sender, input)
}

describe('automation IPC', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    registerIpc(() => main.window, '', async () => { throw new Error('unused') },
      {} as never, {} as never, {} as never, {} as never, async () => {},
      { getWindow: () => tray.window } as never, async () => { throw new Error('unused') },
      async () => [], automation, appPreferences)
  })

  it('only allows the main frame to save valid settings', async () => {
    for (const sender of [tray.event, reminder.event, stranger.event, main.child]) {
      expect(() => invoke(usageChannels.saveAutomationSettings, sender, {})).toThrow(/Untrusted/)
    }
    expect(() => invoke(usageChannels.saveAutomationSettings, main.event, { codexAutoRedeem: { leadMinutes: 1 } })).toThrow()
    expect(automation.saveSettings).not.toHaveBeenCalled()
    expect(await invoke(usageChannels.saveAutomationSettings, main.event, {})).toBe(snapshot)
    expect(automation.saveSettings).toHaveBeenCalledWith(snapshot.settings)
  })

  it('lets only the main frame clear the execution history', async () => {
    expect(usageChannels.clearAutomationHistory).toBe('automation:clearHistory')
    for (const sender of [tray.event, reminder.event, stranger.event, main.child]) {
      expect(() => invoke(usageChannels.clearAutomationHistory, sender)).toThrow(/Untrusted/)
    }
    expect(automation.clearHistory).not.toHaveBeenCalled()
    expect(await invoke(usageChannels.clearAutomationHistory, main.event)).toBe(snapshot)
    expect(automation.clearHistory).toHaveBeenCalledTimes(1)
  })

  it('only allows the main and reminder main frames to get state or cancel pending use', async () => {
    const input = { accountKey: 'account-key', creditId: 'credit-id' }
    for (const sender of [tray.event, stranger.event, main.child, reminder.child]) {
      expect(() => invoke(usageChannels.getAutomationState, sender)).toThrow(/Untrusted/)
      expect(() => invoke(usageChannels.cancelAutoRedeem, sender, input)).toThrow(/Untrusted/)
    }
    expect(() => invoke(usageChannels.cancelAutoRedeem, reminder.event, { ...input, creditId: '' })).toThrow()
    expect(automation.cancel).not.toHaveBeenCalled()
    for (const sender of [main.event, reminder.event]) {
      expect(invoke(usageChannels.getAutomationState, sender)).toBe(snapshot)
      expect(await invoke(usageChannels.cancelAutoRedeem, sender, input)).toBe(snapshot)
    }
    expect(automation.cancel).toHaveBeenCalledTimes(2)
  })

  it('only allows the reminder main frame to hide or resize the reminder', () => {
    for (const sender of [main.event, tray.event, stranger.event, reminder.child]) {
      expect(() => invoke(usageChannels.dismissCreditReminder, sender)).toThrow(/Untrusted/)
      expect(() => invoke(usageChannels.reminderResize, sender, 200)).toThrow(/Untrusted/)
    }
    invoke(usageChannels.reminderResize, reminder.event, Infinity)
    expect(automation.resize).not.toHaveBeenCalled()
    invoke(usageChannels.reminderResize, reminder.event, 200)
    invoke(usageChannels.dismissCreditReminder, reminder.event)
    expect(automation.resize).toHaveBeenCalledExactlyOnceWith(200)
    expect(automation.dismiss).toHaveBeenCalledTimes(1)
    expect(automation.cancel).not.toHaveBeenCalled()
  })
})
