import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { mkdirSync } from 'node:fs'
import { app, dialog, net, Notification, safeStorage, shell } from 'electron'
import type { Tray } from 'electron'
import trayIconPath from '../../resources/tray-icon.ico?asset'
import { usageChannels } from '../shared/ipc'
import { registerIpc } from './ipc'
import { createTray } from './tray'
import { createMainPanel } from './panelWindow'
import { createUsageClient } from './usage/client'
import { createAccountService } from './accounts/service'
import { createAccountLoginManager } from './accounts/loginManager'
import { createClaudeStatusLineService } from './accounts/claudeStatusLine'
import { validateExternalUrl } from './accounts/externalUrl'
import { createUpdater } from './updater'
import { createLimitsService } from './limits/service'
import { createAntigravityProbe, stopAntigravityScrubs, waitForAntigravityRenewals } from './limits/probes/antigravity'
import { antigravityTokenKey, createAntigravityTokenCache } from './limits/antigravityTokenCache'
import { createClaudeProbe } from './limits/probes/claude'
import { probeCodex } from './limits/probes/codex'
import { createCodexResetCreditConsumer } from './limits/codexResetCredit'
import { probeOpenCode } from './limits/probes/opencode'
import { migrateUserData } from './userDataMigration'
import { createTrayPanel } from './trayPanel'
import { closeWindowsCredentialHelper, readAntigravityCredential, writeAntigravityCredential, compareAndWriteAntigravityCredential } from './accounts/windowsCredentials'
import { stopAntigravityForSwitch, stopCodexForSwitch } from './accounts/windowsSwitchProcesses'
import { assertSwitchPath, prepareAntigravitySwitch, prepareCodexSwitch, readSwitchTarget, runAccountSwitch, SwitchRollbackError } from './accounts/switchAccount'
import { readConfig, updateConfig } from './configStore'
import { createExchangeRateService } from './usage/exchangeRate'
import { createAppPreferencesService } from './appPreferences'
import { resolveStartToTray } from './startup'
import { createAutomationService } from './automation/service'
import { createWakeupExecutor } from './automation/wakeup'
import { createCreditReminderWindow } from './creditReminderWindow'
import { createChannelsService } from './channels/service'
import { createLocalUsageSummaryReader } from './channels/localLedger'
import type { ChannelsIpc } from './ipc'
import type { ChannelsReport } from '../shared/channelTypes'
import type { AutomationSettings, AutomationSnapshot } from '../shared/automationTypes'
import type { AccountsReport } from '../shared/limitsTypes'

let tray: Tray | undefined
let quitting = false
let nativeDialogs = 0
let loginInProgress = false
let switchInProgress = false
let onUsageVisible: ((visible: boolean) => void) | undefined
const mainPanel = createMainPanel({
  iconPath: trayIconPath,
  preload: join(__dirname, '../preload/index.js'),
  load: async window => {
    const devUrl = !app.isPackaged && process.env.ELECTRON_RENDERER_URL
    return devUrl ? window.loadURL(devUrl) : window.loadFile(join(__dirname, '../renderer/index.html'))
  },
  isBusy: () => nativeDialogs > 0 || loginInProgress || switchInProgress,
  onUsageVisible: visible => onUsageVisible?.(visible),
  onLoadError: () => console.error('T3-like UsageBoard: failed to load the window.')
})
const { requestMain, send: sendToPanel } = mainPanel

async function pickDirectory(title: string): Promise<string | undefined> {
  const panel = mainPanel.getWindow()
  if (!panel || panel.isDestroyed() || quitting) return undefined
  nativeDialogs++
  mainPanel.guardsChanged()
  try {
    const result = await dialog.showOpenDialog(panel, { title, properties: ['openDirectory'] })
    return result.canceled ? undefined : result.filePaths[0]
  } finally {
    nativeDialogs--
    mainPanel.guardsChanged()
  }
}

/**
 * SPEC 026 §3.3.4 — the renderer never sees a path: it asks for a preview and
 * the main process owns the single-file picker. Strict size/schema validation
 * happens when the chosen file is read.
 */
async function selectLocalChannelFile(): Promise<string | null> {
  const panel = mainPanel.getWindow()
  if (!panel || panel.isDestroyed() || quitting) return null
  nativeDialogs++
  mainPanel.guardsChanged()
  try {
    const result = await dialog.showOpenDialog(panel, {
      title: '选择本地规则文件',
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    return result.canceled ? null : result.filePaths[0] ?? null
  } finally {
    nativeDialogs--
    mainPanel.guardsChanged()
  }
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
  app.on('second-instance', requestMain)
  app.on('activate', requestMain)
  app.on('window-all-closed', () => { /* The tray owns the app lifecycle. */ })
  app.on('before-quit', () => { quitting = true; mainPanel.stop() })
  app.on('will-quit', () => {
    void closeWindowsCredentialHelper()
    tray?.destroy()
  })
  void app.whenReady().then(async () => {
    const startup = await readConfig(userData)
    if (quitting) return
    const startToTray = resolveStartToTray(startup)
    const bundledSnapshot = join(
      app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources'),
      'models-dev-snapshot.json'
    )
    const usage = createUsageClient(userData, bundledSnapshot)
    const exchangeRate = createExchangeRateService({
      userData,
      // Every notification is queued inside the preferences service, so saves and rate updates stay ordered.
      onUpdated: () => { void appPreferences.publishLatest().catch(() => undefined) }
    })
    const appPreferences = createAppPreferencesService({
      userData,
      exchangeRate,
      onChange: snapshot => sendToPanel(usageChannels.appPreferencesUpdated, snapshot)
    })
    let exchangeRefreshTimer: ReturnType<typeof setInterval> | undefined
    onUsageVisible = visible => {
      usage.setMainVisible(visible)
      clearInterval(exchangeRefreshTimer)
      if (!visible) return
      // Revalidate on opening, then hourly while the dashboard remains visible.
      const revalidate = () => { void exchangeRate.getSnapshot().catch(() => undefined) }
      revalidate()
      exchangeRefreshTimer = setInterval(revalidate, 60 * 60 * 1000)
      exchangeRefreshTimer.unref?.()
    }
    const trayPanel = createTrayPanel({ iconPath: trayIconPath, showMain: requestMain,
      rendererUrl: !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined })
    const creditReminder = createCreditReminderWindow({ iconPath: trayIconPath,
      rendererUrl: !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined })
    const encrypt = async (text: string) => {
      if (!await safeStorage.isAsyncEncryptionAvailable()) throw new Error('Credential encryption is unavailable')
      return safeStorage.encryptStringAsync(text)
    }
    const decrypt = async (bytes: Buffer) => (await safeStorage.decryptStringAsync(bytes)).result
    // SPEC 025 §2.4: external channel requests ride Chromium's network stack; only the sanitized
    // report ever leaves the service, and it is broadcast to the main window and the tray.
    const channelsFetch = (input: RequestInfo | URL, init?: RequestInit) =>
      net.fetch(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        init
      ) as unknown as Promise<Response>
    // SPEC 026 §3.3.3 — one shared OpenCode rescan for overlapping local ledger
    // refreshes; a scan failure rejects every caller instead of reviving a
    // stale snapshot. The renderer never selects a file path itself.
    const readLocalUsageSummary = createLocalUsageSummaryReader({
      getSummary: usage.getSummary
    })
    const channels = createChannelsService({
      userData,
      fetch: channelsFetch,
      encrypt,
      decrypt,
      appVersion: app.getVersion?.(),
      // Only an unpackaged dev/test build may accept a loopback registry URL.
      allowDevRegistry: !app.isPackaged,
      readLocalUsageSummary,
      selectLocalChannelFile,
      onUpdated(report: ChannelsReport) {
        if (quitting) return
        sendToPanel(usageChannels.channelsUpdated, report)
        trayPanel.send(usageChannels.channelsUpdated, report)
      }
    })
    const channelsStarted = channels.start().catch(() => {
      console.error('T3-like UsageBoard: failed to initialize external channels.')
    })
    // The first get-report waits for the on-disk config/cache load so a cold window never sees
    // an empty report just because IPC won the race against start().
    const channelsIpc: ChannelsIpc = {
      getReport: async () => { await channelsStarted; return channels.getReport() },
      refresh: input => channels.refresh(input),
      saveInstance: input => channels.saveInstance(input),
      updateInstance: input => channels.updateInstance(input),
      removeInstance: id => channels.removeInstance(id),
      saveHidden: ids => channels.saveHidden(ids),
      // SPEC 026 §3.5 — registry and local-import IPC (same names in service and IPC).
      checkChannelRegistryUpdates: () => channels.checkChannelRegistryUpdates(),
      installChannel: input => channels.installChannel(input),
      uninstallChannel: input => channels.uninstallChannel(input),
      previewLocalChannelImport: () => channels.previewLocalChannelImport(),
      confirmLocalChannelImport: input => channels.confirmLocalChannelImport(input)
    }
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
      pickDirectory: () => pickDirectory('选择数据目录'),
      encrypt,
      decrypt,
      readAntigravityCredential,
      async onAccountRemoved(account): Promise<void> {
        if (account.provider !== 'antigravity' || !account.credentialPath) return
        const stored = await accounts.readCredential(account.credentialPath).catch(() => undefined) as
          { token?: { refresh_token?: unknown; access_token?: unknown } } | undefined
        const originalToken = [stored?.token?.refresh_token, stored?.token?.access_token]
          .find((value): value is string => typeof value === 'string' && value.trim().length > 0)
        if (originalToken) {
          await tokenCache.invalidate(await antigravityTokenKey(account.credentialPath, originalToken.trim()))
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
        sendToPanel(usageChannels.limitsUpdated, report)
        trayPanel.send(usageChannels.limitsUpdated, report)
        automation?.observe(report)
      }
    })
    let automationSettings = startup.automation
    const stopWakeups = new AbortController()
    const wakeup = createWakeupExecutor({
      readCredential: accounts.readCredential,
      updateCredential: accounts.updateCredential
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
        const result = await limits.consumeResetCredit(id, creditId)
        const reading = result.report.accounts.find(account => account.id === id)
        const remaining = reading && !reading.stale ? reading.resetCredits : undefined
        return result.outcome === 'reset' && !result.warning && typeof remaining === 'number' && remaining >= 0
          ? { outcome: result.outcome, remainingCredits: remaining }
          : result.outcome
      },
      async wakeup(target, window) {
        if (quitting) return { ok: false, reason: 'cancelled' }
        const account = (await accounts.listInternal()).find(item => item.id === target.id && item.provider === target.provider)
        if (!account) return { ok: false, reason: 'no_account' }
        if (!account.enabled || account.displayName !== target.displayName || (account.current && !account.email) ||
            !automationSettings.resetWakeup.providers[target.provider] ||
            automationSettings.resetWakeup.excludedAccountIds.includes(target.id) || quitting) {
          return { ok: false, reason: 'cancelled' }
        }
        return wakeup({
          provider: target.provider,
          // Only Codex is ever woken (SPEC 023 §2.1); a merged account keeps its newest credential.
          account: account.credentialSource ?? account,
          signal: stopWakeups.signal
        })
      },
      publish(snapshot) {
        if (quitting) return
        sendToPanel(usageChannels.automationUpdated, snapshot)
        creditReminder.send(usageChannels.automationUpdated, snapshot)
      },
      showReminder: () => { if (!quitting) creditReminder.show() },
      dismissReminder: creditReminder.hide,
      notify({ title, body }) {
        if (quitting || !Notification.isSupported()) return
        try { new Notification({ title, body }).show() } catch { /* Notification is best effort. */ }
      }
    })
    const automationReady = scheduler.ready.catch(() => {
      automation = undefined
      stopWakeups.abort()
      creditReminder.hide()
      void scheduler.stop().catch(() => undefined)
      console.error('T3-like UsageBoard: failed to initialize automation.')
      return false
    })
    async function requireAutomation(): Promise<void> {
      if (await automationReady === false || quitting) throw new Error('当前无法使用自动化。')
    }
    let automationSettingsWrites: Promise<unknown> = Promise.resolve()
    function saveAutomationSettings(settings: AutomationSettings): Promise<AutomationSnapshot> {
      const write = automationSettingsWrites.catch(() => undefined).then(async () => {
        await requireAutomation()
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
    /**
     * Authoritative account publication: limits and every mounted renderer receive the same report,
     * so a tray-initiated switch cannot leave the settings dialog on stale rows.
     */
    function publishAccounts(report: AccountsReport): AccountsReport {
      limits.accountsChanged(report.accounts)
      sendToPanel(usageChannels.accountsUpdated, report)
      return report
    }
    /** Renderer-only publication for a write whose owner already drives the limits refresh. */
    function broadcastAccounts(report: AccountsReport): void {
      sendToPanel(usageChannels.accountsUpdated, report)
    }
    function switchAccount(id: string) {
      if (rollbackFailure) throw rollbackFailure
      if (process.platform !== 'win32' || quitting) throw new Error('当前无法切换账号。')
      if (activeSwitch) throw new Error('正在切换账号，请稍候。')
      const operation = limits.exclusiveSwitch(async () => {
        const selected = (await accounts.listInternal({ freshCredential: true })).find(item => item.id === id)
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
        const result = await accounts.list({ freshCredential: true })
        return publishAccounts(result)
      })
      activeSwitch = operation
      switchInProgress = true
      mainPanel.guardsChanged()
      void operation.finally(() => {
        activeSwitch = undefined
        switchInProgress = false
        mainPanel.guardsChanged()
      }).catch(() => undefined)
      return operation
    }
    const login = createAccountLoginManager({
      userData,
      onUpdate: state => {
        loginInProgress = state.phase === 'starting' || state.phase === 'waiting_browser' ||
          state.phase === 'waiting_code' || state.phase === 'verifying'
        mainPanel.guardsChanged()
        sendToPanel(usageChannels.accountLoginUpdated, state)
      },
      async commitAccount(account, credential) {
        publishAccounts(await accounts.addManagedAccount(account, credential))
      }
    })
    app.on('will-quit', usage.stop)
    app.on('will-quit', () => clearInterval(exchangeRefreshTimer))
    let cleanup: Promise<void> | undefined
    let cleaned = false
    function prepareQuitForUpdate(): Promise<void> {
      quitting = true
      mainPanel.stop()
      usage.stop()
      clearInterval(exchangeRefreshTimer)
      limits.stop()
      channels.stop()
      stopWakeups.abort()
      trayPanel.destroy()
      creditReminder.destroy()
      cleanup ??= Promise.allSettled([
        login.stop(), scheduler.stop(), automationSettingsWrites, waitForAntigravityRenewals(), activeSwitch
      ]).then(() => Promise.allSettled([
        // Drain active probes first: one of their finalizers may register a retained scrub.
        stopAntigravityScrubs(), closeWindowsCredentialHelper()
      ])).then(() => {
        cleaned = true
        if (tray && !tray.isDestroyed()) tray.destroy()
        tray = undefined
      })
      return cleanup
    }
    const updater = createUpdater({
      prepareQuitForUpdate,
      onStateChanged: state => sendToPanel(usageChannels.updateStateChanged, state)
    })
    app.on('before-quit', event => {
      if (cleaned) return
      event.preventDefault()
      if (cleanup) return
      void prepareQuitForUpdate().then(() => app.quit())
    })
    app.on('will-quit', updater.stop)
    async function statusLineDirectory(accountId: string): Promise<string> {
      // Claude-only discovery keeps merged account IDs without the CredMan read a full pass spawns.
      const account = (await accounts.listInternal({ providers: ['claude'] }))
        .find(item => item.id === accountId && item.provider === 'claude')
      if (!account?.dataDir) throw new Error('未找到该 Claude 账号的本地配置目录。')
      return account.dataDir
    }
    registerIpc(mainPanel.getWindow, userData, usage.getSummary, accounts, limits, login, updater, openExternal, trayPanel, switchAccount,
      usage.getPricePresets, {
        getSnapshot: async () => { await requireAutomation(); return scheduler.getSnapshot() },
        saveSettings: saveAutomationSettings,
        cancel: async ({ accountKey, creditId }) => {
          await requireAutomation()
          return scheduler.cancelAutoRedeem(accountKey, creditId)
        },
        clearHistory: async () => { await requireAutomation(); return scheduler.clearHistory() },
        dismiss: async () => { await requireAutomation(); scheduler.dismissCreditReminder() },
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
          // The toggle already landed on disk: drop stale rows, then publish and refresh best effort so
          // a slow publication can never turn a successful toggle into an error.
          accounts.invalidate()
          void accounts.list().then(broadcastAccounts).catch(() => undefined)
          void limits.refreshClaudeSnapshots().catch(() => undefined)
          return status
        },
        disable: async id => {
          const status = await claudeStatusLine.disable(await statusLineDirectory(id))
          accounts.invalidate()
          void accounts.list().then(broadcastAccounts).catch(() => undefined)
          void limits.refreshClaudeSnapshots().catch(() => undefined)
          return status
        }
      }, async () => (await pickDirectory('选择 Claude Code 配置目录')) ?? null, mainPanel,
      usage.getSummaryPanel, usage.awaitUsageRefresh, channelsIpc)
    let unwatchSnapshots: (() => void) | undefined
    app.on('will-quit', () => unwatchSnapshots?.())
    tray = createTray(trayIconPath, {
      show: trayPanel.openMain,
      togglePanel: trayPanel.toggle
    })
    mainPanel.initialize(startToTray)
    unwatchSnapshots = claudeStatusLine.watchSnapshots(() => {
      void limits.refreshClaudeSnapshots().catch(() => undefined)
    })
    void automationReady.then(ready => { if (ready !== false && !quitting) scheduler.start() })
    limits.start()
    updater.start()
  }).catch(() => {
    console.error('T3-like UsageBoard: failed to initialize.')
    app.exit(1)
  })
}
