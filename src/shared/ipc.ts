import type { AppPreferencesPatch, AppPreferencesSnapshot, PricePreset, PricingSettings, UiPreferences, UsageProviderKind, UsageSummary, UsageSummaryInput, UsageSummaryPanelOptions, UsageSummaryPanelResult } from './types'
import type { AccountChanges, AccountLoginState, AccountsReport, AddManualAccount, ClaudeStatusLineStatus, ConsumeResetCreditResult, LimitsRefreshOptions, LimitsReport, StartAccountLoginInput } from './limitsTypes'
import type { UpdateState } from './updateTypes'
import type { AutomationSettings, AutomationSnapshot } from './automationTypes'
import type { ChannelsReport, ConfirmLocalChannelImportInput, InstallChannelInput, LocalChannelImportPreview, RefreshChannelsInput, SaveChannelInput, UninstallChannelInput, UpdateChannelInput } from './channelTypes'

export const usageChannels = {
  minimize: 'usage:window-minimize',
  toggleMaximize: 'usage:window-toggle-maximize',
  isMaximized: 'usage:window-is-maximized',
  maximizedChanged: 'usage:window-maximized-changed',
  hide: 'usage:window-hide',
  mainSafeToEvict: 'usage:window-safe-to-evict',
  mainLoadFailure: 'usage:window-load-failure',
  mainReopened: 'usage:window-reopened',
  refreshRequested: 'usage:refresh-requested',
  summary: 'usage:get-summary',
  summaryPanel: 'usage:get-summary-panel',
  awaitRefresh: 'usage:await-refresh',
  pricingSettings: 'usage:get-pricing-settings',
  pricePresets: 'usage:get-price-presets',
  savePricing: 'usage:save-pricing-settings',
  limits: 'usage:get-limits',
  refreshLimits: 'usage:refresh-limits',
  consumeResetCredit: 'usage:consume-reset-credit',
  limitsUpdated: 'usage:limits-updated',
  accounts: 'usage:get-accounts',
  accountsUpdated: 'usage:accounts-updated',
  addAccount: 'usage:add-manual-account',
  switchAccount: 'usage:switch-account',
  updateAccount: 'usage:update-account',
  removeAccount: 'usage:remove-manual-account',
  restoreHiddenAccounts: 'usage:restore-hidden-accounts',
  accountLoginState: 'usage:account-login-state',
  startAccountLogin: 'usage:start-account-login',
  submitAccountLoginCode: 'usage:submit-account-login-code',
  cancelAccountLogin: 'usage:cancel-account-login',
  accountLoginUpdated: 'usage:account-login-updated',
  pickAccountDirectory: 'usage:pick-account-directory',
  claudeStatusLineStatus: 'usage:claude-statusline-status',
  enableClaudeStatusLine: 'usage:claude-statusline-enable',
  disableClaudeStatusLine: 'usage:claude-statusline-disable',
  openExternalUrl: 'usage:open-external-url',
  copyText: 'usage:copy-text',
  getUpdateState: 'usage:get-update-state',
  checkForUpdates: 'usage:check-for-updates',
  downloadUpdate: 'usage:download-update',
  installUpdate: 'usage:install-update',
  updateStateChanged: 'usage:update-state-changed',
  preferences: 'usage:get-ui-preferences',
  savePreferences: 'usage:save-ui-preferences',
  preferencesUpdated: 'usage:ui-preferences-updated',
  getAppPreferences: 'usage:get-app-preferences',
  saveAppPreferences: 'usage:save-app-preferences',
  refreshExchangeRate: 'usage:refresh-exchange-rate',
  appPreferencesUpdated: 'usage:app-preferences-updated',
  whatsNew: 'usage:whats-new',
  markWhatsNewSeen: 'usage:mark-whats-new-seen',
  trayResize: 'usage:tray-resize',
  trayOpenMain: 'usage:tray-open-main',
  trayEscape: 'usage:tray-escape',
  trayHide: 'usage:tray-hide',
  getAutomationState: 'usage:get-automation-state',
  saveAutomationSettings: 'usage:save-automation-settings',
  cancelAutoRedeem: 'usage:cancel-auto-redeem',
  clearAutomationHistory: 'automation:clearHistory',
  dismissCreditReminder: 'usage:dismiss-credit-reminder',
  reminderResize: 'usage:reminder-resize',
  automationUpdated: 'usage:automation-updated',
  // SPEC 025 §2.4 — external channels (spec-literal names, beyond the legacy `usage:` prefix).
  getChannelsReport: 'channels:get-report',
  refreshChannels: 'channels:refresh',
  saveChannelInstance: 'channels:save-instance',
  updateChannelInstance: 'channels:update-instance',
  removeChannelInstance: 'channels:remove-instance',
  saveHiddenChannels: 'channels:save-hidden',
  // SPEC 026 §3.5 — registry sync and local no-network import.
  checkChannelRegistryUpdates: 'channels:check-registry-updates',
  installChannel: 'channels:install',
  uninstallChannel: 'channels:uninstall',
  previewLocalChannelImport: 'channels:preview-local-import',
  confirmLocalChannelImport: 'channels:confirm-local-import',
  channelsUpdated: 'channels:updated'
} as const

export interface UsageApi {
  minimize(): Promise<void>
  toggleMaximize(): Promise<boolean>
  isMaximized(): Promise<boolean>
  onMaximizedChanged(listener: (maximized: boolean) => void): () => void
  hide(): Promise<void>
  setMainSafeToEvict(safe: boolean): Promise<void>
  reportMainLoadFailure(): Promise<void>
  onMainReopened(listener: () => void): () => void
  getSummary(query: UsageSummaryInput, refresh?: boolean, refreshProvider?: UsageProviderKind): Promise<UsageSummary>
  getSummaryPanel(query: UsageSummaryInput, options?: UsageSummaryPanelOptions): Promise<UsageSummaryPanelResult>
  awaitUsageRefresh(refreshId: string): Promise<void>
  getPricingSettings(): Promise<PricingSettings>
  getPricePresets(): Promise<PricePreset[]>
  savePricingSettings(settings: PricingSettings): Promise<void>
  onRefreshRequested(listener: () => void): () => void
  getLimits(): Promise<LimitsReport>
  refreshLimits(options?: LimitsRefreshOptions): Promise<LimitsReport>
  consumeResetCredit(accountId: string): Promise<ConsumeResetCreditResult>
  onLimitsUpdated(listener: (report: LimitsReport) => void): () => void
  getAccounts(): Promise<AccountsReport>
  onAccountsUpdated(listener: (report: AccountsReport) => void): () => void
  addManualAccount(input: AddManualAccount): Promise<AccountsReport | null>
  switchAccount(id: string): Promise<AccountsReport>
  updateAccount(id: string, changes: AccountChanges): Promise<AccountsReport>
  removeManualAccount(id: string): Promise<AccountsReport>
  removeAccount(id: string): Promise<AccountsReport>
  restoreHiddenAccounts(): Promise<AccountsReport>
  getAccountLoginState(): Promise<AccountLoginState>
  startAccountLogin(input: StartAccountLoginInput): Promise<AccountLoginState>
  submitAccountLoginCode(flowId: string, code: string): Promise<AccountLoginState>
  cancelAccountLogin(flowId: string): Promise<AccountLoginState>
  onAccountLoginUpdated(listener: (state: AccountLoginState) => void): () => void
  pickAccountDirectory(): Promise<string | null>
  getClaudeStatusLineStatus(accountId: string): Promise<ClaudeStatusLineStatus>
  enableClaudeStatusLine(accountId: string): Promise<ClaudeStatusLineStatus>
  disableClaudeStatusLine(accountId: string): Promise<ClaudeStatusLineStatus>
  openExternalUrl(url: string): Promise<void>
  copyText(text: string): Promise<void>
  getUpdateState(): Promise<UpdateState>
  checkForUpdates(): Promise<UpdateState>
  downloadUpdate(): Promise<UpdateState>
  installUpdate(): Promise<void>
  onUpdateStateChanged(listener: (state: UpdateState) => void): () => void
  getUiPreferences(): Promise<UiPreferences>
  saveUiPreferences(changes: UiPreferences): Promise<void>
  onUiPreferencesUpdate(listener: (preferences: UiPreferences) => void): () => void
  getAppPreferences(): Promise<AppPreferencesSnapshot>
  saveAppPreferences(changes: AppPreferencesPatch): Promise<AppPreferencesSnapshot>
  refreshExchangeRate(): Promise<AppPreferencesSnapshot>
  onAppPreferencesUpdated(listener: (snapshot: AppPreferencesSnapshot) => void): () => void
  getWhatsNew(): Promise<{ version: string; shouldShow: boolean }>
  markWhatsNewSeen(): Promise<void>
  trayResize(height: number): Promise<void>
  trayOpenMain(): Promise<void>
  trayHide(): Promise<void>
  onTrayEscape(listener: () => void): () => void
  getAutomationState(): Promise<AutomationSnapshot>
  saveAutomationSettings(settings: AutomationSettings): Promise<AutomationSnapshot>
  cancelAutoRedeem(input: { accountKey: string; creditId: string }): Promise<AutomationSnapshot>
  clearAutomationHistory(): Promise<AutomationSnapshot>
  dismissCreditReminder(): Promise<void>
  reminderResize(height: number): Promise<void>
  onAutomationUpdated(listener: (snapshot: AutomationSnapshot) => void): () => void
  getChannelsReport(): Promise<ChannelsReport>
  refreshChannels(input?: RefreshChannelsInput): Promise<ChannelsReport>
  saveChannelInstance(input: SaveChannelInput): Promise<ChannelsReport>
  updateChannelInstance(input: UpdateChannelInput): Promise<ChannelsReport>
  removeChannelInstance(instanceId: string): Promise<ChannelsReport>
  saveHiddenChannels(ids: string[]): Promise<ChannelsReport>
  /** SPEC 026 §3.5 — manual registry check; resolves the freshest report. */
  checkChannelRegistryUpdates(): Promise<ChannelsReport>
  installChannel(input: InstallChannelInput): Promise<ChannelsReport>
  uninstallChannel(input: UninstallChannelInput): Promise<ChannelsReport>
  /** Opens the host's single-file picker; null when the user cancelled. */
  previewLocalChannelImport(): Promise<LocalChannelImportPreview | null>
  confirmLocalChannelImport(input: ConfirmLocalChannelImportInput): Promise<ChannelsReport>
  onChannelsUpdated(listener: (report: ChannelsReport) => void): () => void
}
