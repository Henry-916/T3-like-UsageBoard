import { z } from 'zod'
import { clipboard, ipcMain } from 'electron'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { usageChannels } from '../shared/ipc'
import { automationSettingsSchema, cancelAutoRedeemSchema } from '../shared/automationTypes'
import type { AutomationSettings, AutomationSnapshot } from '../shared/automationTypes'
import { pricingSettingsSchema, providerSchema, uiPreferencesSchema, usageRefreshIdSchema, usageSummaryInputSchema, usageSummaryPanelOptionsSchema, appPreferencesPatchSchema } from '../shared/types'
import type { AppPreferencesPatch, AppPreferencesSnapshot, PricePreset, UsageProviderKind, UsageSummary, UsageSummaryInput, UsageSummaryPanelOptions, UsageSummaryPanelResult } from '../shared/types'
import { accountChangesSchema, addManualAccountSchema, startAccountLoginSchema } from '../shared/limitsTypes'
import type { AccountsReport, ClaudeStatusLineStatus } from '../shared/limitsTypes'
import { channelInstanceIdSchema, confirmLocalChannelImportInputSchema, hiddenChannelsSchema, installChannelInputSchema, refreshChannelsInputSchema, saveChannelInputSchema, uninstallChannelInputSchema, updateChannelInputSchema } from '../shared/channelTypes'
import type { ChannelsReport, ConfirmLocalChannelImportInput, InstallChannelInput, LocalChannelImportPreview, RefreshChannelsInput, SaveChannelInput, UninstallChannelInput, UpdateChannelInput } from '../shared/channelTypes'
import { markWhatsNewSeen, readConfig, readWhatsNewStatus, updateConfig } from './configStore'
import type { createAccountService } from './accounts/service'
import type { createLimitsService } from './limits/service'
import type { createAccountLoginManager } from './accounts/loginManager'
import type { createUpdater } from './updater'
import type { createTrayPanel } from './trayPanel'

interface AutomationIpc {
  /** The index adapter awaits `scheduler.ready` here, so this may be async. */
  getSnapshot(): AutomationSnapshot | Promise<AutomationSnapshot>
  saveSettings(settings: AutomationSettings): Promise<AutomationSnapshot>
  cancel(input: { accountKey: string; creditId: string }): Promise<AutomationSnapshot>
  clearHistory(): Promise<AutomationSnapshot>
  dismiss(): void | Promise<void>
  getWindow(): BrowserWindow | undefined
  resize(height: number): void
}

interface AppPreferencesIpc {
  getSnapshot(): Promise<AppPreferencesSnapshot>
  save(patch: AppPreferencesPatch): Promise<AppPreferencesSnapshot>
  refreshRate(): Promise<AppPreferencesSnapshot>
}

/**
 * SPEC 025 §2.4 — the external channel service is injected structurally so the IPC layer never
 * imports the engine, credentials store or host policy.
 */
export interface ChannelsIpc {
  getReport(): ChannelsReport | Promise<ChannelsReport>
  refresh(input?: RefreshChannelsInput): Promise<ChannelsReport>
  saveInstance(input: SaveChannelInput): Promise<ChannelsReport>
  updateInstance(input: UpdateChannelInput): Promise<ChannelsReport>
  removeInstance(instanceId: string): Promise<ChannelsReport>
  saveHidden(ids: string[]): Promise<ChannelsReport>
  /** SPEC 026 §3.5 — registry sync; the service and this seam share these names. */
  checkChannelRegistryUpdates(): Promise<ChannelsReport>
  installChannel(input: InstallChannelInput): Promise<ChannelsReport>
  uninstallChannel(input: UninstallChannelInput): Promise<ChannelsReport>
  previewLocalChannelImport(): Promise<LocalChannelImportPreview | null>
  confirmLocalChannelImport(input: ConfirmLocalChannelImportInput): Promise<ChannelsReport>
}

export interface ClaudeStatusLineIpc {
  getStatus(accountId: string): Promise<ClaudeStatusLineStatus>
  enable(accountId: string): Promise<ClaudeStatusLineStatus>
  disable(accountId: string): Promise<ClaudeStatusLineStatus>
}

interface MainWindowIpc {
  setSafeToEvict(window: BrowserWindow, safe: boolean): void
  reportLoadFailure(window: BrowserWindow): void
}

export function registerIpc(
  getWindow: () => BrowserWindow | undefined,
  userData: string,
  getSummary: (input: UsageSummaryInput, refresh?: boolean, refreshProvider?: UsageProviderKind) => Promise<UsageSummary>,
  accounts: ReturnType<typeof createAccountService>,
  limits: ReturnType<typeof createLimitsService>,
  login: ReturnType<typeof createAccountLoginManager>,
  updater: ReturnType<typeof createUpdater>,
  openExternal: (url: string) => Promise<void>,
  tray: ReturnType<typeof createTrayPanel>,
  switchAccount: (id: string) => Promise<AccountsReport>,
  getPricePresets: () => Promise<PricePreset[]>,
  automation: AutomationIpc,
  appPreferences: AppPreferencesIpc,
  statusLine?: ClaudeStatusLineIpc,
  pickAccountDirectory?: () => Promise<string | null>,
  mainWindow?: MainWindowIpc,
  getSummaryPanel?: (input: UsageSummaryInput, options?: UsageSummaryPanelOptions) => Promise<UsageSummaryPanelResult>,
  awaitUsageRefresh?: (refreshId: string) => Promise<void>,
  channels?: ChannelsIpc
): void {
  function matches(event: IpcMainInvokeEvent, window: BrowserWindow | undefined): window is BrowserWindow {
    return !!window && !window.isDestroyed() && !window.webContents.isDestroyed() && event.sender === window.webContents
      && event.senderFrame === window.webContents.mainFrame
  }
  function ownWindow(event: IpcMainInvokeEvent): BrowserWindow {
    const window = getWindow()
    if (!matches(event, window)) throw new Error('Untrusted window IPC sender')
    return window
  }
  function ownTray(event: IpcMainInvokeEvent): void {
    if (!matches(event, tray.getWindow())) throw new Error('Untrusted tray IPC sender')
  }
  function mainOrTray(event: IpcMainInvokeEvent): void {
    if (!matches(event, getWindow())) ownTray(event)
  }
  function reminderOnly(event: IpcMainInvokeEvent): void {
    if (!matches(event, automation.getWindow())) throw new Error('Untrusted reminder IPC sender')
  }
  function mainOrReminder(event: IpcMainInvokeEvent): void {
    if (!matches(event, getWindow())) reminderOnly(event)
  }

  ipcMain.handle(usageChannels.getAutomationState, event => {
    mainOrReminder(event)
    return automation.getSnapshot()
  })
  ipcMain.handle(usageChannels.saveAutomationSettings, (event, input: unknown) => {
    ownWindow(event)
    const parsed = automationSettingsSchema.safeParse(input)
    if (!parsed.success) throw new Error('自动化设置无效。')
    return automation.saveSettings(parsed.data)
  })
  ipcMain.handle(usageChannels.cancelAutoRedeem, (event, input: unknown) => {
    mainOrReminder(event)
    const parsed = cancelAutoRedeemSchema.safeParse(input)
    if (!parsed.success) throw new Error('重置券参数无效。')
    return automation.cancel(parsed.data)
  })
  ipcMain.handle(usageChannels.clearAutomationHistory, event => {
    ownWindow(event)
    return automation.clearHistory()
  })
  ipcMain.handle(usageChannels.dismissCreditReminder, event => {
    reminderOnly(event)
    return automation.dismiss()
  })
  ipcMain.handle(usageChannels.reminderResize, (event, height: unknown) => {
    reminderOnly(event)
    if (typeof height === 'number' && Number.isFinite(height)) automation.resize(height)
  })

  ipcMain.handle(usageChannels.trayResize, (event, height: unknown) => {
    ownTray(event)
    if (typeof height === 'number' && Number.isFinite(height)) tray.resize(height)
  })
  ipcMain.handle(usageChannels.trayOpenMain, event => { ownTray(event); tray.openMain() })
  ipcMain.handle(usageChannels.trayHide, event => { ownTray(event); tray.hide() })

  ipcMain.handle(usageChannels.minimize, (event) => ownWindow(event).minimize())
  ipcMain.handle(usageChannels.isMaximized, event => {
    const window = ownWindow(event)
    return window.isMaximized() || window.isFullScreen()
  })
  ipcMain.handle(usageChannels.toggleMaximize, event => {
    const window = ownWindow(event)
    if (window.isFullScreen()) window.setFullScreen(false)
    else if (window.isMaximized()) window.unmaximize()
    else window.maximize()
    return window.isMaximized() || window.isFullScreen()
  })
  ipcMain.handle(usageChannels.hide, (event) => ownWindow(event).close())
  ipcMain.handle(usageChannels.mainSafeToEvict, (event, safe: unknown) => {
    const window = ownWindow(event)
    if (typeof safe === 'boolean') mainWindow?.setSafeToEvict(window, safe)
  })
  ipcMain.handle(usageChannels.mainLoadFailure, event => {
    const window = ownWindow(event)
    mainWindow?.reportLoadFailure(window)
  })
  ipcMain.handle(usageChannels.summary, (event, input: unknown, refresh: unknown, refreshProvider: unknown) => {
    ownWindow(event)
    const parsed = usageSummaryInputSchema.safeParse(input)
    const provider = refreshProvider === undefined ? undefined : providerSchema.safeParse(refreshProvider)
    if (!parsed.success || (refresh !== undefined && typeof refresh !== 'boolean') ||
        (provider !== undefined && !provider.success)) throw new Error('Invalid usage query')
    return getSummary(parsed.data, refresh, provider?.data)
  })
  // Older callers (and tests) may omit the panel pair; legacy summary is the fallback.
  const panelSummary = getSummaryPanel ?? (async (input: UsageSummaryInput, options?: UsageSummaryPanelOptions) => ({
    summary: await getSummary(input, options?.refresh, options?.refreshProvider),
  }))
  const awaitPanelRefresh = awaitUsageRefresh ?? (async () => {})
  ipcMain.handle(usageChannels.summaryPanel, (event, input: unknown, options: unknown) => {
    ownWindow(event)
    const parsed = usageSummaryInputSchema.safeParse(input)
    // `{}` and omission are both valid; the schema is strict so only the three
    // documented keys may cross the boundary.
    const panelOptions = usageSummaryPanelOptionsSchema.optional().safeParse(options)
    if (!parsed.success || !panelOptions.success) throw new Error('Invalid usage query')
    return panelSummary(parsed.data, panelOptions.data)
  })
  ipcMain.handle(usageChannels.awaitRefresh, (event, refreshId: unknown) => {
    ownWindow(event)
    const parsed = usageRefreshIdSchema.safeParse(refreshId)
    if (!parsed.success) throw new Error('Invalid refresh id')
    return awaitPanelRefresh(parsed.data)
  })
  ipcMain.handle(usageChannels.pricingSettings, async (event) => {
    ownWindow(event)
    const { priceOverrides } = await readConfig(userData)
    return { priceOverrides }
  })
  ipcMain.handle(usageChannels.pricePresets, event => {
    ownWindow(event)
    return getPricePresets()
  })
  ipcMain.handle(usageChannels.savePricing, async (event, input: unknown) => {
    ownWindow(event)
    const parsed = pricingSettingsSchema.safeParse(input)
    if (!parsed.success) throw new Error('Invalid pricing settings')
    await updateConfig(userData, config => ({ ...config, priceOverrides: parsed.data.priceOverrides }))
  })

  function updated<T extends AccountsReport | null>(result: T): T {
    if (result) limits.accountsChanged(result.accounts)
    return result
  }
  ipcMain.handle(usageChannels.limits, async event => {
    mainOrTray(event)
    await limits.ready
    return limits.get()
  })
  ipcMain.handle(usageChannels.refreshLimits, (event, input: unknown) => {
    const options = z.object({
      includeInactiveAntigravity: z.boolean().optional(),
      includeAccountIds: z.array(z.string().trim().min(1).max(512)).max(200).optional()
    }).optional().safeParse(input)
    if (!options.success) throw new Error('Invalid limits refresh options')
    mainOrTray(event)
    return limits.refresh(options.data)
  })
  ipcMain.handle(usageChannels.consumeResetCredit, (event, accountId: unknown) => {
    ownWindow(event)
    if (typeof accountId !== 'string' || !accountId.trim() || accountId.length > 512) throw new Error('账号无效')
    return limits.consumeResetCredit(accountId)
  })
  ipcMain.handle(usageChannels.accounts, event => { ownWindow(event); return accounts.list() })
  ipcMain.handle(usageChannels.switchAccount, async (event, id: unknown) => {
    const fromTray = !matches(event, getWindow())
    mainOrTray(event)
    if (typeof id !== 'string' || !id.trim() || id.length > 512) throw new Error('账号无效。')
    if (fromTray) tray.setSwitching(true)
    try {
      return await switchAccount(id)
    } finally {
      if (fromTray) tray.setSwitching(false)
    }
  })
  ipcMain.handle(usageChannels.addAccount, async (event, input: unknown) => {
    ownWindow(event)
    const result = addManualAccountSchema.safeParse(input)
    if (!result.success) throw new Error('Invalid account configuration')
    return updated(await accounts.add(result.data))
  })
  ipcMain.handle(usageChannels.updateAccount, async (event, id: unknown, changes: unknown) => {
    ownWindow(event)
    const update = accountChangesSchema.safeParse(changes)
    if (typeof id !== 'string' || !update.success) throw new Error('Invalid account changes')
    return updated(await accounts.update(id, update.data))
  })
  ipcMain.handle(usageChannels.removeAccount, async (event, id: unknown) => {
    ownWindow(event)
    if (typeof id !== 'string' || !id.trim() || id.length > 512) throw new Error('Invalid account')
    return updated(await accounts.remove(id))
  })
  ipcMain.handle(usageChannels.restoreHiddenAccounts, async event => {
    ownWindow(event)
    return updated(await accounts.restoreHidden())
  })
  ipcMain.handle(usageChannels.accountLoginState, event => { ownWindow(event); return login.getState() })
  ipcMain.handle(usageChannels.startAccountLogin, (event, input: unknown) => {
    ownWindow(event)
    const parsed = startAccountLoginSchema.safeParse(input)
    if (!parsed.success) throw new Error('登录参数无效。')
    return login.start(parsed.data)
  })
  const validFlowId = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9-]{36}$/i.test(value)
  ipcMain.handle(usageChannels.submitAccountLoginCode, (event, id: unknown, code: unknown) => {
    ownWindow(event)
    if (!validFlowId(id) || typeof code !== 'string' || !code.trim() || code.length > 8192) throw new Error('授权信息无效。')
    return login.submitCode(id, code)
  })
  ipcMain.handle(usageChannels.cancelAccountLogin, (event, id: unknown) => {
    ownWindow(event)
    if (!validFlowId(id)) throw new Error('登录流程无效。')
    return login.cancel(id)
  })
  ipcMain.handle(usageChannels.openExternalUrl, (event, url: unknown) => {
    ownWindow(event)
    if (typeof url !== 'string' || url.length > 8192) throw new Error('链接无效。')
    return openExternal(url)
  })
  const validAccountId = (value: unknown): value is string =>
    typeof value === 'string' && Boolean(value.trim()) && value.length <= 512
  ipcMain.handle(usageChannels.pickAccountDirectory, async event => {
    ownWindow(event)
    if (!pickAccountDirectory) throw new Error('无法选择目录。')
    return pickAccountDirectory()
  })
  ipcMain.handle(usageChannels.claudeStatusLineStatus, async (event, accountId: unknown) => {
    ownWindow(event)
    if (!statusLine || !validAccountId(accountId)) throw new Error('账号无效。')
    return statusLine.getStatus(accountId)
  })
  ipcMain.handle(usageChannels.enableClaudeStatusLine, async (event, accountId: unknown) => {
    ownWindow(event)
    if (!statusLine || !validAccountId(accountId)) throw new Error('账号无效。')
    return statusLine.enable(accountId)
  })
  ipcMain.handle(usageChannels.disableClaudeStatusLine, async (event, accountId: unknown) => {
    ownWindow(event)
    if (!statusLine || !validAccountId(accountId)) throw new Error('账号无效。')
    return statusLine.disable(accountId)
  })
  ipcMain.handle(usageChannels.copyText, (event, text: unknown) => {
    ownWindow(event)
    if (typeof text !== 'string' || text.length === 0 || text.length > 8192) throw new Error('无法复制此文本。')
    clipboard.writeText(text)
  })
  ipcMain.handle(usageChannels.getUpdateState, event => { ownWindow(event); return updater.getState() })
  ipcMain.handle(usageChannels.checkForUpdates, event => { ownWindow(event); return updater.checkForUpdates() })
  ipcMain.handle(usageChannels.downloadUpdate, event => { ownWindow(event); return updater.downloadUpdate() })
  ipcMain.handle(usageChannels.installUpdate, event => { ownWindow(event); return updater.installUpdate() })
  ipcMain.handle(usageChannels.preferences, async event => {
    mainOrTray(event)
    return uiPreferencesSchema.parse((await readConfig(userData)).preferences)
  })
  ipcMain.handle(usageChannels.savePreferences, async (event, input: unknown) => {
    ownWindow(event)
    const parsed = uiPreferencesSchema.safeParse(input)
    if (!parsed.success) throw new Error('Invalid UI preferences')
    const { currency, ...rest } = parsed.data
    if (Object.keys(rest).length) {
      await updateConfig(userData, config => ({ ...config, preferences: { ...config.preferences, ...rest } }))
    }
    // Currency shares one serialized writer with the preferences page; the service notifies subscribers.
    if (currency !== undefined) {
      await appPreferences.save({ currency })
    }
    tray.send(usageChannels.preferencesUpdated, uiPreferencesSchema.parse((await readConfig(userData)).preferences))
  })

  ipcMain.handle(usageChannels.getAppPreferences, event => {
    ownWindow(event)
    return appPreferences.getSnapshot()
  })
  ipcMain.handle(usageChannels.saveAppPreferences, async (event, input: unknown) => {
    ownWindow(event)
    const parsed = appPreferencesPatchSchema.safeParse(input)
    if (!parsed.success) throw new Error('偏好设置无效。')
    return appPreferences.save(parsed.data)
  })
  ipcMain.handle(usageChannels.refreshExchangeRate, async event => {
    ownWindow(event)
    return appPreferences.refreshRate()
  })

  function requireChannels(): ChannelsIpc {
    if (!channels) throw new Error('外部渠道不可用。')
    return channels
  }
  // Read/refresh may come from the tray; every write is main-window only (SPEC 025 §2.4).
  ipcMain.handle(usageChannels.getChannelsReport, event => {
    mainOrTray(event)
    return requireChannels().getReport()
  })
  ipcMain.handle(usageChannels.refreshChannels, (event, input: unknown) => {
    mainOrTray(event)
    const parsed = refreshChannelsInputSchema.optional().safeParse(input)
    if (!parsed.success) throw new Error('外部渠道刷新参数无效。')
    return requireChannels().refresh(parsed.data)
  })
  ipcMain.handle(usageChannels.saveChannelInstance, (event, input: unknown) => {
    ownWindow(event)
    const parsed = saveChannelInputSchema.safeParse(input)
    if (!parsed.success) throw new Error('外部渠道配置无效。')
    return requireChannels().saveInstance(parsed.data)
  })
  ipcMain.handle(usageChannels.updateChannelInstance, (event, input: unknown) => {
    ownWindow(event)
    const parsed = updateChannelInputSchema.safeParse(input)
    if (!parsed.success) throw new Error('外部渠道更新参数无效。')
    return requireChannels().updateInstance(parsed.data)
  })
  ipcMain.handle(usageChannels.removeChannelInstance, (event, instanceId: unknown) => {
    ownWindow(event)
    const parsed = channelInstanceIdSchema.safeParse(instanceId)
    if (!parsed.success) throw new Error('外部渠道实例无效。')
    return requireChannels().removeInstance(parsed.data)
  })
  ipcMain.handle(usageChannels.saveHiddenChannels, (event, ids: unknown) => {
    ownWindow(event)
    const parsed = hiddenChannelsSchema.safeParse(ids)
    if (!parsed.success) throw new Error('外部渠道筛选无效。')
    return requireChannels().saveHidden(parsed.data)
  })
  // SPEC 026 §3.5 — registry sync, install/uninstall and the two-step local import. Every one of
  // them is a main-window action; the local preview opens the host's file picker.
  ipcMain.handle(usageChannels.checkChannelRegistryUpdates, event => {
    ownWindow(event)
    return requireChannels().checkChannelRegistryUpdates()
  })
  ipcMain.handle(usageChannels.installChannel, (event, input: unknown) => {
    ownWindow(event)
    const parsed = installChannelInputSchema.safeParse(input)
    if (!parsed.success) throw new Error('渠道安装参数无效。')
    return requireChannels().installChannel(parsed.data)
  })
  ipcMain.handle(usageChannels.uninstallChannel, (event, input: unknown) => {
    ownWindow(event)
    const parsed = uninstallChannelInputSchema.safeParse(input)
    if (!parsed.success) throw new Error('渠道卸载参数无效。')
    return requireChannels().uninstallChannel(parsed.data)
  })
  ipcMain.handle(usageChannels.previewLocalChannelImport, event => {
    ownWindow(event)
    return requireChannels().previewLocalChannelImport()
  })
  ipcMain.handle(usageChannels.confirmLocalChannelImport, (event, input: unknown) => {
    ownWindow(event)
    const parsed = confirmLocalChannelImportInputSchema.safeParse(input)
    if (!parsed.success) throw new Error('本地渠道导入参数无效。')
    return requireChannels().confirmLocalChannelImport(parsed.data)
  })
  ipcMain.handle(usageChannels.whatsNew, event => {
    ownWindow(event)
    return readWhatsNewStatus(userData)
  })
  ipcMain.handle(usageChannels.markWhatsNewSeen, event => {
    ownWindow(event)
    return markWhatsNewSeen(userData)
  })
}
