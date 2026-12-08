import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AutomationSnapshot } from '../src/shared/automationTypes'

type AutomationIpc = Parameters<typeof import('../src/main/ipc').registerIpc>[11]

const mocks = vi.hoisted(() => ({
  order: [] as string[],
  readConfig: vi.fn(),
  updateConfig: vi.fn(),
  exit: vi.fn(),
  on: vi.fn((event: string) => { mocks.order.push(event) }),
  createTray: vi.fn(() => { mocks.order.push('tray') }),
  initialize: vi.fn((_startToTray: boolean) => { mocks.order.push('window') }),
  setMainVisible: vi.fn(),
  register: vi.fn((..._args: unknown[]) => { mocks.order.push('ipc') }),
  createScheduler: vi.fn(),
  hideReminder: vi.fn()
}))

vi.mock('electron', () => ({
  app: {
    getPath: () => 'test-app-data', getAppPath: () => '.', whenReady: async () => {},
    setPath: vi.fn(), requestSingleInstanceLock: () => true, setAppUserModelId: vi.fn(),
    on: mocks.on, exit: mocks.exit, quit: vi.fn()
  },
  dialog: {}, Notification: {}, safeStorage: {}, shell: {}
}))
vi.mock('node:fs', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs')>(), mkdirSync: vi.fn()
}))
vi.mock('../resources/tray-icon.ico?asset', () => ({ default: 'icon.ico' }))
vi.mock('../src/main/configStore', () => ({ readConfig: mocks.readConfig, updateConfig: mocks.updateConfig }))
vi.mock('../src/main/userDataMigration', () => ({ migrateUserData: vi.fn() }))
vi.mock('../src/main/ipc', () => ({ registerIpc: mocks.register }))
vi.mock('../src/main/tray', () => ({ createTray: mocks.createTray }))
vi.mock('../src/main/panelWindow', () => ({
  createMainPanel: () => ({ requestMain: vi.fn(), getWindow: vi.fn(), initialize: mocks.initialize })
}))
vi.mock('../src/main/trayPanel', () => ({ createTrayPanel: () => ({}) }))
vi.mock('../src/main/creditReminderWindow', () => ({
  createCreditReminderWindow: () => ({ hide: mocks.hideReminder })
}))
vi.mock('../src/main/usage/client', () => ({
  createUsageClient: () => ({ setMainVisible: mocks.setMainVisible })
}))
vi.mock('../src/main/accounts/service', () => ({ createAccountService: () => ({}) }))
vi.mock('../src/main/accounts/loginManager', () => ({ createAccountLoginManager: () => ({}) }))
vi.mock('../src/main/accounts/claudeStatusLine', () => ({
  createClaudeStatusLineService: () => ({ ensureBridge: async () => {}, watchSnapshots: () => vi.fn() })
}))
vi.mock('../src/main/limits/service', () => ({ createLimitsService: () => ({ start: vi.fn() }) }))
vi.mock('../src/main/updater', () => ({ createUpdater: () => ({ start: vi.fn() }) }))
vi.mock('../src/main/limits/antigravityTokenCache', () => ({ createAntigravityTokenCache: () => ({}) }))
vi.mock('../src/main/usage/exchangeRate', () => ({ createExchangeRateService: () => ({}) }))
vi.mock('../src/main/appPreferences', () => ({ createAppPreferencesService: () => ({}) }))
vi.mock('../src/main/automation/service', () => ({ createAutomationService: mocks.createScheduler }))

afterEach(() => vi.restoreAllMocks())

async function launch(startToTray: boolean) {
  vi.resetModules()
  vi.clearAllMocks()
  mocks.order.length = 0
  mocks.readConfig.mockResolvedValue({ preferences: { startToTray }, automation: {} })
  let resolve!: () => void
  let reject!: (error: Error) => void
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail })
  const snapshot = {} as AutomationSnapshot
  const scheduler = {
    ready: promise, getSnapshot: vi.fn(() => snapshot), settingsChanged: vi.fn(),
    cancelAutoRedeem: vi.fn(async () => snapshot), clearHistory: vi.fn(async () => snapshot),
    start: vi.fn(), stop: vi.fn(async () => {})
  }
  mocks.createScheduler.mockReturnValue(scheduler)
  await import('../src/main/index')
  expect(mocks.createTray).toHaveBeenCalledOnce()
  expect(mocks.initialize).toHaveBeenCalledExactlyOnceWith(startToTray)
  expect(mocks.order.lastIndexOf('before-quit')).toBeLessThan(mocks.order.indexOf('ipc'))
  expect(mocks.order.slice(mocks.order.indexOf('ipc')).filter(step => step !== 'will-quit'))
    .toEqual(['ipc', 'tray', 'window'])
  expect(mocks.readConfig).toHaveBeenCalledOnce()
  expect(mocks.setMainVisible).not.toHaveBeenCalled()
  expect(scheduler.start).not.toHaveBeenCalled()
  const ipc = mocks.register.mock.calls[0][11] as AutomationIpc
  return { resolve, reject, ipc, scheduler, snapshot }
}

describe('main process automation startup', () => {
  it('builds the tray and initializes the panel before recovery; automation calls wait', async () => {
    const { resolve, ipc, scheduler, snapshot } = await launch(false)
    const snapshotRead = ipc.getSnapshot()
    const save = ipc.saveSettings({} as Parameters<typeof ipc.saveSettings>[0])
    const cancel = ipc.cancel({ accountKey: 'account', creditId: 'credit' })
    const clear = ipc.clearHistory()
    await Promise.resolve()
    expect(scheduler.getSnapshot).not.toHaveBeenCalled()
    expect(mocks.updateConfig).not.toHaveBeenCalled()
    expect(scheduler.cancelAutoRedeem).not.toHaveBeenCalled()
    expect(scheduler.clearHistory).not.toHaveBeenCalled()
    resolve()
    await expect(Promise.all([snapshotRead, save, cancel, clear])).resolves.toEqual(Array(4).fill(snapshot))
    expect(scheduler.start).toHaveBeenCalledOnce()
  })

  it('logs recovery failure without exiting, and disables automation', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { reject, ipc, scheduler } = await launch(true)
    const read = expect(ipc.getSnapshot()).rejects.toThrow('当前无法使用自动化。')
    reject(new Error('recovery failed'))
    await read
    expect(log).toHaveBeenCalledExactlyOnceWith('T3-like UsageBoard: failed to initialize automation.')
    expect(mocks.exit).not.toHaveBeenCalled()
    expect(mocks.hideReminder).toHaveBeenCalledOnce()
    expect(scheduler.start).not.toHaveBeenCalled()
    expect(scheduler.stop).toHaveBeenCalledOnce()
  })
})
