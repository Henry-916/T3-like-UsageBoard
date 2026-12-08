import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { mkdirSync } from 'node:fs'
import { app, dialog, Notification, safeStorage, shell } from 'electron'
import type { BrowserWindow, Tray } from 'electron'
import trayIconPath from '../../resources/tray-icon.ico?asset'
import { usageChannels } from '../shared/ipc'
import { registerIpc } from './ipc'
import { createTray } from './tray'
import { createPanelWindow } from './panelWindow'
import { createUsageClient } from './usage/client'
import { createAccountService } from './accounts/service'
import { createAccountLoginManager } from './accounts/loginManager'
import { createClaudeStatusLineService } from './accounts/claudeStatusLine'
import { validateExternalUrl } from './accounts/externalUrl'
import { createUpdater } from './updater'
import { createLimitsService } from './limits/service'
import { createAntigravityProbe, waitForAntigravityRenewals } from './limits/probes/antigravity'
import { antigravityTokenKey, createAntigravityTokenCache } from './limits/antigravityTokenCache'
import { createClaudeProbe } from './limits/probes/claude'
import { probeCodex } from './limits/probes/codex'
import { createCodexResetCreditConsumer } from './limits/codexResetCredit'
import { probeOpenCode } from './limits/probes/opencode'
import { migrateUserData } from './userDataMigration'
import { createTrayPanel } from './trayPanel'
import { readAntigravityCredential, writeAntigravityCredential, compareAndWriteAntigravityCredential } from './accounts/windowsCredentials'
import { stopAntigravityForSwitch, stopCodexForSwitch } from './accounts/windowsSwitchProcesses'
import { assertSwitchPath, prepareAntigravitySwitch, prepareCodexSwitch, readSwitchTarget, runAccountSwitch, SwitchRollbackError } from './accounts/switchAccount'
import { readConfig, updateConfig } from './configStore'
import { createExchangeRateService } from './usage/exchangeRate'
import { createAppPreferencesService } from './appPreferences'
import { resolveStartToTray } from './startup'
import { createAutomationService } from './automation/service'
import { createWakeupExecutor } from './automation/wakeup'
import { createCreditReminderWindow } from './creditReminderWindow'
import type { AutomationSettings, AutomationSnapshot } from '../shared/automationTypes'

let panel: BrowserWindow | undefined
let tray: Tray | undefined
let quitting = false

function showPanel(): void {
  if (!panel) return
  if (panel.isMinimized()) panel.restore()
  panel.show()
  panel.focus()
}

function createPanel(startToTray: boolean): void {
  panel = createPanelWindow({
    iconPath: trayIconPath,
    preload: join(__dirname, '../preload/index.js'),
    startToTray,
    showPanel,
    onClosed: () => { panel = undefined },
    hideOnClose: () => !quitting,
    load: window => {
      const devUrl = !app.isPackaged && process.env.ELECTRON_RENDERER_URL
      const load = devUrl ? window.loadURL(devUrl) : window.loadFile(join(__dirname, '../renderer/index.html'))
      void load.catch(() => {
        console.error('T3-like UsageBoard: failed to load the window.')
        app.exit(1)
      })
    }
  })
}

const appData = app.getPath('appData')
const userData = join(appData, 't3-like-usageboard')
mkdirSync(userData, { recursive: true })
app.setPath('userData', userData)

function migrateBeforeReady(): boolean {
  try { migrateUserData(join(appData, 'usage-dashboard'), userData); return true } catch {
    console.error('T3-like UsageBoard: could not migrate the existing user data.')
    return false
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else if (!migrateBeforeReady()) {
  app.exit(1)
} else {
  app.setAppUserModelId('com.t3-like-usageboard.app')
  app.on('second-instance', showPanel)
  app.on('activate', showPanel)
  app.on('before-quit', () => { quitting = true })
  app.on('will-quit', () => tray?.destroy())
  void app.whenReady().then(async () => {
    const startup = await readConfig(userData)
    const startToTray = resolveStartToTray(startup)
    const bundledSnapshot = join(
      app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources'),
      'models-dev-snapshot.json'
    )
    const usage = createUsageClient(userData, bundledSnapshot)
    void usage.warmup().catch(() => undefined)
    const exchangeRate = createExchangeRateService({
      userData,
      // Every notification is queued inside the preferences service, so saves and rate updates stay ordered.
      onUpdated: () => { void appPreferences.publishLatest().catch(() => undefined) }
    })
    const appPreferences = createAppPreferencesService({
      userData,
      exchangeRate,
      onChange: snapshot => {
        if (panel && !panel.isDestroyed() && !panel.webContents.isDestroyed()) {
          panel.webContents.send(usageChannels.appPreferencesUpdated, snapshot)
        }
      }
    })
    // Warm the cached rate without blocking startup; a stale cache refreshes in the background.
    void exchangeRate.getSnapshot().catch(() => undefined)
    // Long-running sessions revalidate once the 24h cache expires; an hourly tick is enough.
    const exchangeRefreshTimer = setInterval(() => {
      void exchangeRate.getSnapshot().catch(() => undefined)
    }, 60 * 60 * 1000)
    exchangeRefreshTimer.unref?.()
    const trayPanel = createTrayPanel({ iconPath: trayIconPath, showMain: showPanel,
      rendererUrl: !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined })
    const creditReminder = createCreditReminderWindow({ iconPath: trayIconPath,
      rendererUrl: !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined })
    const encrypt = async (text: string) => {
      if (!await safeStorage.isAsyncEncryptionAvailable()) throw new Error('Credential encryption is unavailable')
      return safeStorage.encryptStringAsync(text)
    }
    const decrypt = async (bytes: Buffer) => (await safeStorage.decryptStringAsync(bytes)).result
    const tokenCache = createAntigravityTokenCache({ userData, encrypt, decrypt })
    const claudeStatusLine = createClaudeStatusLineService({ userData })
    void claudeStatusLine.ensureBridge().catch(() => undefined)
    async function openExternal(url: string): Promise<void> {
      try { await shell.openExternal(validateExternalUrl(url).toString()) }
      catch { throw new Error('无法打开此链接。') }
    }
    const accounts = createAccountService({
      userData,
      hasClaudeStatusLineSnapshot: async dataDir => {
        const status = await claudeStatusLine.getStatus(dataDir).catch(() => undefined)
        return status?.hasSnapshot === true
      },
      async pickDirectory() {
        if (!panel) return undefined
        const result = await dialog.showOpenDialog(panel, { title: '选择数据目录', properties: ['openDirectory'] })
        return result.canceled ? undefined : result.filePaths[0]
      },
      encrypt,
      decrypt,
      readAntigravityCredential,
      async onAccountRemoved(account): Promise<void> {
        if (account.provider !== 'antigravity' || !account.credentialPath) return
        const stored = await accounts.readCredential(account.credentialPath).catch(() => undefined) as
          { token?: { refresh_token?: unknown } } | undefined
        const refreshToken = stored?.token?.refresh_token
        if (typeof refreshToken === 'string' && refreshToken.trim()) {
          await tokenCache.invalidate(await antigravityTokenKey(account.credentialPath, refreshToken.trim()))
        }
      }
    })
    const antigravity = createAntigravityProbe({ tokenCache })
    let automation: ReturnType<typeof createAutomationService> | undefined
    const limits = createLimitsService({
      userData,
      consumeCodexCredit: createCodexResetCreditConsumer(),
      discover: accounts.listInternal,
      recordIdentity: accounts.recordIdentity,
      readCredential: accounts.readCredential,
      updateCredential: accounts.updateCredential,
      getManualApiKey: accounts.getManualApiKey,
      probes: { antigravity, opencode: probeOpenCode, codex: probeCodex, claude: createClaudeProbe({ statusLine: claudeStatusLine }) },
      onUpdate: (report) => {
        if (panel && !panel.webContents.isDestroyed()) panel.webContents.send(usageChannels.limitsUpdated, report)
        trayPanel.send(usageChannels.limitsUpdated, report)
        automation?.observe(report)
      }
    })
    let automationSettings = (await readConfig(userData)).automation
    const stopWakeups = new AbortController()
    const wakeup = createWakeupExecutor({
      readCredential: accounts.readCredential,
      updateCredential: accounts.updateCredential,
      tokenCache
    })
    const scheduler = automation = createAutomationService({
      userData,
      getSettings: () => automationSettings,
      getReport: limits.get,
      refresh: limits.refreshForAutomation,
      exclusive: limits.exclusiveAutomation,
      async consumeCredit(id, creditId) {
        if (quitting || !automationSettings.codexAutoRedeem.enabled ||
            automationSettings.codexAutoRedeem.excludedAccountIds.includes(id)) return 'noCredit'
        return (await limits.consumeResetCredit(id, creditId)).outcome
      },
      async wakeup(target, window) {
        const account = (await accounts.listInternal()).find(item => item.id === target.id && item.provider === target.provider)
        if (!account?.enabled || account.displayName !== target.displayName || (account.current && !account.email) ||
            !automationSettings.resetWakeup.providers[target.provider] ||
            automationSettings.resetWakeup.excludedAccountIds.includes(target.id) || quitting) {
          throw new Error('cancelled')
        }
        const result = await wakeup({
          provider: target.provider,
          // Active Antigravity accounts run natively; inactive ones resolve their own managed
          // credential inside a temporary sandbox. Codex/Claude merged accounts keep their newest credential on credentialSource.
          account: account.credentialSource ?? account,
          windowId: window.id, signal: stopWakeups.signal
        })
        if (!result.ok) throw new Error(result.reason)
      },
      publish(snapshot) {
        if (quitting) return
        if (panel && !panel.isDestroyed() && !panel.webContents.isDestroyed()) {
          panel.webContents.send(usageChannels.automationUpdated, snapshot)
        }
        creditReminder.send(usageChannels.automationUpdated, snapshot)
      },
      showReminder: () => { if (!quitting) creditReminder.show() },
      dismissReminder: creditReminder.hide,
      notify({ title, body }) {
        if (quitting || !Notification.isSupported()) return
        try { new Notification({ title, body }).show() } catch { /* Notification is best effort. */ }
      }
    })
    await scheduler.ready
    let automationSettingsWrites: Promise<unknown> = Promise.resolve()
    function saveAutomationSettings(settings: AutomationSettings): Promise<AutomationSnapshot> {
      const write = automationSettingsWrites.catch(() => undefined).then(async () => {
        if (quitting) throw new Error('当前无法保存自动化设置。')
        await updateConfig(userData, config => ({ ...config, automation: settings }))
        automationSettings = settings
        if (!quitting) await scheduler.settingsChanged(settings)
        return scheduler.getSnapshot()
      })
      automationSettingsWrites = write
      return write
    }
    let activeSwitch: Promise<Awaited<ReturnType<typeof accounts.list>>> | undefined
    let rollbackFailure: SwitchRollbackError | undefined
    function switchAccount(id: string) {
      if (rollbackFailure) throw rollbackFailure
      if (process.platform !== 'win32' || quitting) throw new Error('当前无法切换账号。')
      if (activeSwitch) throw new Error('正在切换账号，请稍候。')
      const operation = limits.exclusiveSwitch(async () => {
        const selected = (await accounts.listInternal()).find(item => item.id === id)
        const source = selected?.switchSource
        const provider = selected?.provider
        if (!source || !selected?.email || selected.current || (provider !== 'codex' && provider !== 'antigravity')) {
          throw new Error('目标账号或凭证不可用，请刷新后重试。')
        }
        const target = await readSwitchTarget(source, accounts.readCredential, tokenCache)
          .catch(() => { throw new Error('无法读取目标账号凭证。') })
        const codexFile = join(process.env.CODEX_HOME?.trim() || join(homedir(), '.codex'), 'auth.json')
        const cacheFiles = ['antigravity-cli', 'antigravity'].map(dir => join(homedir(), '.gemini', dir, 'cache', 'default_project_id.txt'))
        try {
          await Promise.all((provider === 'codex' ? [codexFile, dirname(codexFile)] : cacheFiles).map(path => assertSwitchPath(path)))
        } catch { throw new Error('默认凭证或项目缓存路径不安全，未切换。') }
        await runAccountSwitch({
          provider, target, expectedEmail: selected.email,
          stop: provider === 'codex' ? stopCodexForSwitch : stopAntigravityForSwitch,
          prepare: bytes => provider === 'codex' ? prepareCodexSwitch(codexFile, bytes)
            : prepareAntigravitySwitch(bytes, cacheFiles, readAntigravityCredential,
              compareAndWriteAntigravityCredential, writeAntigravityCredential),
          snapshot: text => accounts.snapshotCurrentCredential(provider, text)
        }).catch(error => {
          if (error instanceof SwitchRollbackError) {
            rollbackFailure = error
            limits.stop()
            stopWakeups.abort()
            creditReminder.hide()
            void scheduler.stop().catch(() => undefined)
          }
          throw error
        })
        const result = await accounts.list()
        limits.accountsChanged(result.accounts)
        return result
      })
      activeSwitch = operation
      void operation.finally(() => { activeSwitch = undefined }).catch(() => undefined)
      return operation
    }
    const login = createAccountLoginManager({
      userData,
      onUpdate: state => {
        if (panel && !panel.webContents.isDestroyed()) panel.webContents.send(usageChannels.accountLoginUpdated, state)
      },
      async commitAccount(account, credential) {
        const result = await accounts.addManagedAccount(account, credential)
        limits.accountsChanged(result.accounts)
      }
    })
    app.on('will-quit', usage.stop)
    app.on('will-quit', () => clearInterval(exchangeRefreshTimer))
    let cleanup: Promise<void> | undefined
    let cleaned = false
    function prepareQuitForUpdate(): Promise<void> {
      quitting = true
      limits.stop()
      stopWakeups.abort()
      trayPanel.hide()
      creditReminder.destroy()
      cleanup ??= Promise.allSettled([
        login.stop(), scheduler.stop(), automationSettingsWrites, waitForAntigravityRenewals(), activeSwitch
      ]).then(() => {
        cleaned = true
        if (tray && !tray.isDestroyed()) tray.destroy()
        tray = undefined
      })
      return cleanup
    }
    const updater = createUpdater({
      prepareQuitForUpdate,
      onStateChanged: state => {
        if (panel && !panel.webContents.isDestroyed()) panel.webContents.send(usageChannels.updateStateChanged, state)
      }
    })
    app.on('before-quit', event => {
      if (cleaned) return
      event.preventDefault()
      if (cleanup) return
      void prepareQuitForUpdate().then(() => app.quit())
    })
    app.on('will-quit', updater.stop)
    async function statusLineDirectory(accountId: string): Promise<string> {
      const account = (await accounts.listInternal()).find(item => item.id === accountId && item.provider === 'claude')
      if (!account?.dataDir) throw new Error('未找到该 Claude 账号的本地配置目录。')
      return account.dataDir
    }
    registerIpc(() => panel, userData, usage.getSummary, accounts, limits, login, updater, openExternal, trayPanel, switchAccount,
      usage.getPricePresets, {
        getSnapshot: scheduler.getSnapshot,
        saveSettings: saveAutomationSettings,
        cancel: ({ accountKey, creditId }) => scheduler.cancelAutoRedeem(accountKey, creditId),
        dismiss: scheduler.dismissCreditReminder,
        resize: creditReminder.resize,
        getWindow: creditReminder.getWindow
      }, {
        getSnapshot: appPreferences.getSnapshot,
        save: appPreferences.save,
        refreshRate: appPreferences.refreshRate
      }, {
        getStatus: async id => claudeStatusLine.getStatus(await statusLineDirectory(id)),
        enable: async id => {
          const status = await claudeStatusLine.enable(await statusLineDirectory(id))
          void limits.refreshClaudeSnapshots().catch(() => undefined)
          return status
        },
        disable: async id => {
          const status = await claudeStatusLine.disable(await statusLineDirectory(id))
          void limits.refreshClaudeSnapshots().catch(() => undefined)
          return status
        }
      }, async () => {
        if (!panel) return null
        const result = await dialog.showOpenDialog(panel, {
          title: '选择 Claude Code 配置目录', properties: ['openDirectory']
        })
        return result.canceled ? null : result.filePaths[0] ?? null
      })
    createPanel(startToTray)
    const unwatchSnapshots = claudeStatusLine.watchSnapshots(() => {
      void limits.refreshClaudeSnapshots().catch(() => undefined)
    })
    app.on('will-quit', unwatchSnapshots)
    tray = createTray(trayIconPath, {
      show: trayPanel.openMain,
      togglePanel: trayPanel.toggle
    })
    scheduler.start()
    limits.start()
    updater.start()
  }).catch(() => {
    console.error('T3-like UsageBoard: failed to initialize.')
    app.exit(1)
  })
}
