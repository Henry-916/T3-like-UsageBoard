import { contextBridge, ipcRenderer } from 'electron'
import { usageChannels } from '../shared/ipc'
import type { UsageApi } from '../shared/ipc'
import type { AccountLoginState, AccountsReport, ClaudeStatusLineStatus, LimitsRefreshOptions, LimitsReport } from '../shared/limitsTypes'
import type { UpdateState } from '../shared/updateTypes'
import type { UiPreferences, AppPreferencesPatch, AppPreferencesSnapshot } from '../shared/types'
import type { AutomationSnapshot } from '../shared/automationTypes'
import type { ChannelsReport, ConfirmLocalChannelImportInput, InstallChannelInput, RefreshChannelsInput, SaveChannelInput, UninstallChannelInput, UpdateChannelInput } from '../shared/channelTypes'

const usageApi: UsageApi = {
  minimize: () => ipcRenderer.invoke(usageChannels.minimize),
  toggleMaximize: () => ipcRenderer.invoke(usageChannels.toggleMaximize),
  isMaximized: () => ipcRenderer.invoke(usageChannels.isMaximized),
  onMaximizedChanged(listener) {
    const handler = (_event: unknown, maximized: boolean) => listener(maximized)
    ipcRenderer.on(usageChannels.maximizedChanged, handler)
    return () => ipcRenderer.removeListener(usageChannels.maximizedChanged, handler)
  },
  hide: () => ipcRenderer.invoke(usageChannels.hide),
  setMainSafeToEvict: safe => ipcRenderer.invoke(usageChannels.mainSafeToEvict, safe),
  reportMainLoadFailure: () => ipcRenderer.invoke(usageChannels.mainLoadFailure),
  onMainReopened(listener) {
    const handler = () => listener()
    ipcRenderer.on(usageChannels.mainReopened, handler)
    return () => ipcRenderer.removeListener(usageChannels.mainReopened, handler)
  },
  getSummary: (query, refresh, refreshProvider) =>
    ipcRenderer.invoke(usageChannels.summary, query, refresh, refreshProvider),
  getSummaryPanel: (query, options) =>
    ipcRenderer.invoke(usageChannels.summaryPanel, query, options),
  awaitUsageRefresh: refreshId =>
    ipcRenderer.invoke(usageChannels.awaitRefresh, refreshId),
  getPricingSettings: () => ipcRenderer.invoke(usageChannels.pricingSettings),
  getPricePresets: () => ipcRenderer.invoke(usageChannels.pricePresets),
  savePricingSettings: (settings) => ipcRenderer.invoke(usageChannels.savePricing, settings),
  getLimits: () => ipcRenderer.invoke(usageChannels.limits),
  refreshLimits: (options?: LimitsRefreshOptions) => ipcRenderer.invoke(usageChannels.refreshLimits, options),
  consumeResetCredit: accountId => ipcRenderer.invoke(usageChannels.consumeResetCredit, accountId),
  getAccounts: () => ipcRenderer.invoke(usageChannels.accounts),
  onAccountsUpdated(listener) {
    const handler = (_event: unknown, report: AccountsReport) => listener(report)
    ipcRenderer.on(usageChannels.accountsUpdated, handler)
    return () => ipcRenderer.removeListener(usageChannels.accountsUpdated, handler)
  },
  addManualAccount: input => ipcRenderer.invoke(usageChannels.addAccount, input),
  switchAccount: id => ipcRenderer.invoke(usageChannels.switchAccount, id),
  updateAccount: (id, changes) => ipcRenderer.invoke(usageChannels.updateAccount, id, changes),
  removeManualAccount: id => ipcRenderer.invoke(usageChannels.removeAccount, id),
  removeAccount: id => ipcRenderer.invoke(usageChannels.removeAccount, id),
  restoreHiddenAccounts: () => ipcRenderer.invoke(usageChannels.restoreHiddenAccounts),
  getAccountLoginState: () => ipcRenderer.invoke(usageChannels.accountLoginState),
  startAccountLogin: input => ipcRenderer.invoke(usageChannels.startAccountLogin, input),
  submitAccountLoginCode: (id, code) => ipcRenderer.invoke(usageChannels.submitAccountLoginCode, id, code),
  cancelAccountLogin: id => ipcRenderer.invoke(usageChannels.cancelAccountLogin, id),
  openExternalUrl: url => ipcRenderer.invoke(usageChannels.openExternalUrl, url),
  copyText: text => ipcRenderer.invoke(usageChannels.copyText, text),
  getUpdateState: () => ipcRenderer.invoke(usageChannels.getUpdateState),
  checkForUpdates: () => ipcRenderer.invoke(usageChannels.checkForUpdates),
  downloadUpdate: () => ipcRenderer.invoke(usageChannels.downloadUpdate),
  installUpdate: () => ipcRenderer.invoke(usageChannels.installUpdate),
  onAccountLoginUpdated(listener) {
    const handler = (_event: unknown, state: AccountLoginState) => listener(state)
    ipcRenderer.on(usageChannels.accountLoginUpdated, handler)
    return () => ipcRenderer.removeListener(usageChannels.accountLoginUpdated, handler)
  },
  pickAccountDirectory: () => ipcRenderer.invoke(usageChannels.pickAccountDirectory),
  getClaudeStatusLineStatus: accountId => ipcRenderer.invoke(usageChannels.claudeStatusLineStatus, accountId),
  enableClaudeStatusLine: accountId => ipcRenderer.invoke(usageChannels.enableClaudeStatusLine, accountId),
  disableClaudeStatusLine: accountId => ipcRenderer.invoke(usageChannels.disableClaudeStatusLine, accountId),
  onUpdateStateChanged(listener) {
    const handler = (_event: unknown, state: UpdateState) => listener(state)
    ipcRenderer.on(usageChannels.updateStateChanged, handler)
    return () => ipcRenderer.removeListener(usageChannels.updateStateChanged, handler)
  },
  getUiPreferences: () => ipcRenderer.invoke(usageChannels.preferences),
  saveUiPreferences: changes => ipcRenderer.invoke(usageChannels.savePreferences, changes),
  getAppPreferences: () => ipcRenderer.invoke(usageChannels.getAppPreferences),
  saveAppPreferences: changes => ipcRenderer.invoke(usageChannels.saveAppPreferences, changes),
  refreshExchangeRate: () => ipcRenderer.invoke(usageChannels.refreshExchangeRate),
  onAppPreferencesUpdated(listener) {
    const handler = (_event: unknown, snapshot: AppPreferencesSnapshot) => listener(snapshot)
    ipcRenderer.on(usageChannels.appPreferencesUpdated, handler)
    return () => ipcRenderer.removeListener(usageChannels.appPreferencesUpdated, handler)
  },
  getWhatsNew: () => ipcRenderer.invoke(usageChannels.whatsNew),
  markWhatsNewSeen: () => ipcRenderer.invoke(usageChannels.markWhatsNewSeen),
  trayResize: height => ipcRenderer.invoke(usageChannels.trayResize, height),
  trayOpenMain: () => ipcRenderer.invoke(usageChannels.trayOpenMain),
  trayHide: () => ipcRenderer.invoke(usageChannels.trayHide),
  getAutomationState: () => ipcRenderer.invoke(usageChannels.getAutomationState),
  saveAutomationSettings: settings => ipcRenderer.invoke(usageChannels.saveAutomationSettings, settings),
  cancelAutoRedeem: input => ipcRenderer.invoke(usageChannels.cancelAutoRedeem, input),
  clearAutomationHistory: () => ipcRenderer.invoke(usageChannels.clearAutomationHistory),
  dismissCreditReminder: () => ipcRenderer.invoke(usageChannels.dismissCreditReminder),
  reminderResize: height => ipcRenderer.invoke(usageChannels.reminderResize, height),
  onAutomationUpdated(listener) {
    const handler = (_event: unknown, snapshot: AutomationSnapshot) => listener(snapshot)
    ipcRenderer.on(usageChannels.automationUpdated, handler)
    return () => ipcRenderer.removeListener(usageChannels.automationUpdated, handler)
  },
  onTrayEscape(listener) {
    const handler = () => listener()
    ipcRenderer.on(usageChannels.trayEscape, handler)
    return () => ipcRenderer.removeListener(usageChannels.trayEscape, handler)
  },
  onUiPreferencesUpdate(listener) {
    const handler = (_event: unknown, preferences: UiPreferences) => listener(preferences)
    ipcRenderer.on(usageChannels.preferencesUpdated, handler)
    return () => ipcRenderer.removeListener(usageChannels.preferencesUpdated, handler)
  },
  onLimitsUpdated(listener) {
    const handler = (_event: unknown, report: LimitsReport) => listener(report)
    ipcRenderer.on(usageChannels.limitsUpdated, handler)
    return () => ipcRenderer.removeListener(usageChannels.limitsUpdated, handler)
  },
  onRefreshRequested(listener) {
    const handler = () => listener()
    ipcRenderer.on(usageChannels.refreshRequested, handler)
    return () => ipcRenderer.removeListener(usageChannels.refreshRequested, handler)
  },
  getChannelsReport: () => ipcRenderer.invoke(usageChannels.getChannelsReport),
  refreshChannels: (input?: RefreshChannelsInput) => ipcRenderer.invoke(usageChannels.refreshChannels, input),
  saveChannelInstance: (input: SaveChannelInput) => ipcRenderer.invoke(usageChannels.saveChannelInstance, input),
  updateChannelInstance: (input: UpdateChannelInput) => ipcRenderer.invoke(usageChannels.updateChannelInstance, input),
  removeChannelInstance: (instanceId: string) => ipcRenderer.invoke(usageChannels.removeChannelInstance, instanceId),
  saveHiddenChannels: (ids: string[]) => ipcRenderer.invoke(usageChannels.saveHiddenChannels, ids),
  checkChannelRegistryUpdates: () => ipcRenderer.invoke(usageChannels.checkChannelRegistryUpdates),
  installChannel: (input: InstallChannelInput) => ipcRenderer.invoke(usageChannels.installChannel, input),
  uninstallChannel: (input: UninstallChannelInput) => ipcRenderer.invoke(usageChannels.uninstallChannel, input),
  previewLocalChannelImport: () => ipcRenderer.invoke(usageChannels.previewLocalChannelImport),
  confirmLocalChannelImport: (input: ConfirmLocalChannelImportInput) =>
    ipcRenderer.invoke(usageChannels.confirmLocalChannelImport, input),
  onChannelsUpdated(listener) {
    const handler = (_event: unknown, report: ChannelsReport) => listener(report)
    ipcRenderer.on(usageChannels.channelsUpdated, handler)
    return () => ipcRenderer.removeListener(usageChannels.channelsUpdated, handler)
  }
}

contextBridge.exposeInMainWorld('usageApi', usageApi)
