import { Check, LoaderCircle, Ticket, Zap } from 'lucide-react'
import { useState } from 'react'
import {
  type AutomationHistoryEntry, type AutomationSettings, type CodexLeadMinutes,
  type PendingAutoRedeem, type WakeupProvider
} from '../../shared/automationTypes'
import type { AccountView } from '../../shared/limitsTypes'
import type { UsageProviderKind } from '../../shared/types'
import {
  automationActionLabel, automationClock, automationHistoryStatus, automationOutcomeLabel, automationPendingKey,
  automationStamp, codexLeadOptions, wakeupProviders
} from '../automationPresentation'
import { useAccountsReport, useAutomationSnapshot } from '../hooks/useAutomationData'
import { providerInfo } from '../usagePresentation'
import { AutomationHistoryPreview, type AutomationPreviewFeed } from './AutomationHistoryPreview'
import { ProviderMark } from './ProviderMark'
import '../styles/automation.css'

export type AutomationSettingsSection = 'automation-wakeup' | 'automation-redeem' | 'automation-history'

/**
 * Dev-only history preview. `import.meta.env.DEV` folds to `false` in a
 * production build, so the branch - and the whole preview module - is dropped.
 */
const DevHistoryPreview = import.meta.env.DEV ? AutomationHistoryPreview : null

function exampleHistoryView(feed: AutomationPreviewFeed, cancel: (credit: PendingAutoRedeem) => void) {
  return (
    <AutomationHistoryView history={feed.history} pendingCredits={feed.pending} cancelling=""
      onCancelAutoRedeem={cancel} />
  )
}

function historyPreviewToggle() {
  return DevHistoryPreview ? <DevHistoryPreview renderExample={exampleHistoryView} /> : null
}

const noPendingCredits: PendingAutoRedeem[] = []
const noHistory: AutomationHistoryEntry[] = []
const noAccounts: AccountView[] = []

/**
 * Live automation data for the whole SettingsDialog lifetime. Keeping the
 * subscription here means the wakeup, redeem and history pages share one
 * snapshot and never flash when the user switches nav items.
 */
export interface AutomationSettingsController {
  settings: AutomationSettings | null
  /** Always available, even while the first snapshot is still loading. */
  pendingCredits: PendingAutoRedeem[]
  history: AutomationHistoryEntry[]
  accounts: AccountView[]
  failed: boolean
  accountsFailed: boolean
  saving: boolean
  /** `${accountKey}:${creditId}` currently being cancelled. */
  cancelling: string
  error: string
  retry: () => void
  retryAccounts: () => void
  applySettings: (settings: AutomationSettings) => void
  cancelAutoRedeem: (credit: PendingAutoRedeem) => void
}

export function useAutomationSettings(): AutomationSettingsController {
  const { snapshot, failed, retry, getRevision, applyResponse } = useAutomationSnapshot()
  const accounts = useAccountsReport()
  const [draft, setDraft] = useState<AutomationSettings | null>(null)
  const [saving, setSaving] = useState(false)
  const [cancelling, setCancelling] = useState('')
  const [error, setError] = useState('')
  const settings = draft ?? snapshot?.settings ?? null

  async function save(next: AutomationSettings) {
    if (saving) return
    const revision = getRevision()
    setDraft(next)
    setError('')
    setSaving(true)
    try {
      applyResponse(await window.usageApi.saveAutomationSettings(next), revision)
    } catch {
      setError('无法保存自动化设置，请重试。')
    } finally {
      setDraft(null)
      setSaving(false)
    }
  }

  async function cancel(credit: PendingAutoRedeem) {
    if (cancelling) return
    const revision = getRevision()
    setCancelling(automationPendingKey(credit))
    setError('')
    try {
      applyResponse(await window.usageApi.cancelAutoRedeem({ accountKey: credit.accountKey, creditId: credit.creditId }), revision)
    } catch {
      setError('无法取消本次自动使用，请稍后重试。')
    } finally {
      setCancelling('')
    }
  }

  return {
    settings,
    pendingCredits: snapshot?.pendingCredits ?? noPendingCredits,
    history: snapshot?.history ?? noHistory,
    accounts: accounts.report?.accounts ?? noAccounts,
    failed,
    accountsFailed: accounts.failed,
    saving,
    cancelling,
    error,
    retry,
    retryAccounts: accounts.retry,
    applySettings: (next) => { void save(next) },
    cancelAutoRedeem: (credit) => { void cancel(credit) }
  }
}

function withWakeupProvider(settings: AutomationSettings, provider: WakeupProvider, enabled: boolean): AutomationSettings {
  return {
    ...settings,
    resetWakeup: {
      ...settings.resetWakeup,
      providers: { ...settings.resetWakeup.providers, [provider]: enabled }
    }
  }
}

function withExclusion(
  settings: AutomationSettings,
  section: 'resetWakeup' | 'codexAutoRedeem',
  accountId: string,
  excluded: boolean
): AutomationSettings {
  const current = settings[section].excludedAccountIds
  const next = excluded
    ? [...current.filter((id) => id !== accountId), accountId]
    : current.filter((id) => id !== accountId)
  return section === 'resetWakeup'
    ? { ...settings, resetWakeup: { ...settings.resetWakeup, excludedAccountIds: next } }
    : { ...settings, codexAutoRedeem: { ...settings.codexAutoRedeem, excludedAccountIds: next } }
}

function withLeadMinutes(settings: AutomationSettings, leadMinutes: CodexLeadMinutes): AutomationSettings {
  return { ...settings, codexAutoRedeem: { ...settings.codexAutoRedeem, leadMinutes } }
}

function AccountChips({ accounts, excluded, disabled, onChange }: {
  accounts: readonly AccountView[]
  excluded: readonly string[]
  disabled: boolean
  onChange: (accountId: string, excluded: boolean) => void
}) {
  return (
    <fieldset className="automation-chips">
      <legend className="sr-only">参与账号</legend>
      <div className="automation-chip-list">
        {accounts.map((account) => {
          const included = !excluded.includes(account.id)
          return (
            <label key={account.id} className="automation-chip" data-checked={included} title={account.displayName}>
              <input type="checkbox" className="automation-chip-input" checked={included} disabled={disabled}
                onChange={(event) => onChange(account.id, !event.currentTarget.checked)} />
              <span className="automation-chip-mark" aria-hidden="true">
                {included && <Check size={10} strokeWidth={3} />}
              </span>
              <span className="automation-chip-name">{account.displayName}</span>
            </label>
          )
        })}
      </div>
    </fieldset>
  )
}

function PendingStrip({ credits, cancelling, onCancel }: {
  credits: readonly PendingAutoRedeem[]
  cancelling: string
  onCancel: (credit: PendingAutoRedeem) => void
}) {
  return (
    <div className="automation-pending" role="group" aria-label="待自动使用">
      <p className="automation-pending-title">待自动使用</p>
      <ul>
        {credits.map((credit) => {
          const key = automationPendingKey(credit)
          const pending = cancelling === key
          return (
            <li key={key}>
              <span className="automation-pending-account" title={credit.displayName}>
                <ProviderMark provider="codex" className="size-3.5 shrink-0" />
                <span className="automation-account-name">{credit.displayName}</span>
              </span>
              <span className="automation-pending-time">预计 {automationClock(credit.autoRedeemAt)} 自动使用</span>
              <button type="button" className="action-button automation-pending-cancel" disabled={pending}
                aria-busy={pending} aria-label={`取消本次 ${credit.displayName} 的自动重置`}
                onClick={() => onCancel(credit)}>
                {pending ? '正在取消…' : '取消本次'}
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

/**
 * `自动化 / 自动唤醒`: three provider switches, each with its enabled-account
 * chips nested directly underneath. No explanatory paragraph.
 */
export function AutomationWakeupView({ settings, accounts, saving, onSettings }: {
  settings: AutomationSettings
  accounts: readonly AccountView[]
  saving: boolean
  onSettings: (settings: AutomationSettings) => void
}) {
  const enabled = (provider: UsageProviderKind) =>
    accounts.filter((account) => account.enabled && account.provider === provider)

  return (
    <div className="automation-provider-list">
      {wakeupProviders.map((provider) => {
        const labelId = `automation-wakeup-${provider}`
        const switchId = `automation-wakeup-switch-${provider}`
        const providerAccounts = enabled(provider)
        const active = settings.resetWakeup.providers[provider]
        return (
          <div className="automation-provider" key={provider}>
            <div className="automation-setting-row">
              <label className="automation-setting-label" id={labelId} htmlFor={switchId}>
                <ProviderMark provider={provider} className="size-4" />
                {providerInfo[provider].label}
              </label>
              <span className="account-toggle">
                <input id={switchId} type="checkbox" role="switch" aria-labelledby={labelId}
                  checked={active} disabled={saving}
                  onChange={(event) => onSettings(withWakeupProvider(settings, provider, event.currentTarget.checked))} />
              </span>
            </div>
            {active && (
              <div className="automation-provider-detail">
                {providerAccounts.length > 0 ? (
                  <AccountChips accounts={providerAccounts}
                    excluded={settings.resetWakeup.excludedAccountIds} disabled={saving}
                    onChange={(accountId, excluded) => onSettings(withExclusion(settings, 'resetWakeup', accountId, excluded))} />
                ) : <p className="automation-hint">暂无已启用账号</p>}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

/**
 * `自动化 / 自动重置`: master switch, lead-time segmented control,
 * Codex account chips, and the pending-cancel strip whenever one exists.
 */
export function AutomationRedeemView({ settings, accounts, pendingCredits, saving, cancelling, onSettings,
  onCancelAutoRedeem }: {
  settings: AutomationSettings
  accounts: readonly AccountView[]
  pendingCredits: readonly PendingAutoRedeem[]
  saving: boolean
  cancelling: string
  onSettings: (settings: AutomationSettings) => void
  onCancelAutoRedeem: (credit: PendingAutoRedeem) => void
}) {
  const codexAccounts = accounts.filter((account) => account.enabled && account.provider === 'codex')
  const switchId = 'automation-codex-switch'
  const labelId = 'automation-codex-title'

  return (
    <>
      <div className="automation-setting-row">
        <label className="automation-setting-label" id={labelId} htmlFor={switchId}>
          <ProviderMark provider="codex" className="size-4" />
          Codex 自动重置
        </label>
        <span className="account-toggle">
          <input id={switchId} type="checkbox" role="switch" aria-labelledby={labelId}
            checked={settings.codexAutoRedeem.enabled} disabled={saving}
            onChange={(event) => onSettings({
              ...settings,
              codexAutoRedeem: { ...settings.codexAutoRedeem, enabled: event.currentTarget.checked }
            })} />
        </span>
      </div>
      {settings.codexAutoRedeem.enabled && (
        <div className="automation-redeem-detail">
          <fieldset className="automation-lead">
            <legend>提前提醒</legend>
            <div className="automation-lead-list">
              {codexLeadOptions.map((option) => {
                const checked = settings.codexAutoRedeem.leadMinutes === option.value
                return (
                  <label key={option.value} className="automation-lead-option" data-checked={checked}>
                    <input type="radio" className="automation-chip-input" name="automation-lead-minutes"
                      value={option.value} checked={checked} disabled={saving}
                      onChange={() => onSettings(withLeadMinutes(settings, option.value))} />
                    {option.label}
                  </label>
                )
              })}
            </div>
            <p className="automation-hint">重置券到期前 5 分钟自动使用</p>
          </fieldset>
          {codexAccounts.length > 0 ? (
            <AccountChips accounts={codexAccounts}
              excluded={settings.codexAutoRedeem.excludedAccountIds} disabled={saving}
              onChange={(accountId, excluded) => onSettings(withExclusion(settings, 'codexAutoRedeem', accountId, excluded))} />
          ) : <p className="automation-hint">暂无已启用账号</p>}
        </div>
      )}
      {pendingCredits.length > 0 && (
        <PendingStrip credits={pendingCredits} cancelling={cancelling} onCancel={onCancelAutoRedeem} />
      )}
    </>
  )
}

/** `自动化 / 执行记录`: pending strip first, then the latest 20 runs. */
export function AutomationHistoryView({ history, pendingCredits, cancelling, onCancelAutoRedeem }: {
  history: readonly AutomationHistoryEntry[]
  pendingCredits: readonly PendingAutoRedeem[]
  cancelling: string
  onCancelAutoRedeem: (credit: PendingAutoRedeem) => void
}) {
  return (
    <>
      {pendingCredits.length > 0 && (
        <PendingStrip credits={pendingCredits} cancelling={cancelling} onCancel={onCancelAutoRedeem} />
      )}
      {history.length === 0
        ? <p className="automation-history-empty">暂无执行记录</p>
        : (
          <ul className="automation-history">
            {history.slice(0, 20).map((entry) => {
              const status = automationHistoryStatus(entry)
              const ActionIcon = entry.kind === 'wakeup' ? Zap : Ticket
              return (
                <li key={entry.id}>
                  <time className="automation-history-time" dateTime={entry.timestamp}>{automationStamp(entry.timestamp)}</time>
                  <span className="automation-history-account" title={entry.displayName}>
                    <ProviderMark provider={entry.provider} className="size-3.5 shrink-0" />
                    <span className="automation-account-name">{entry.displayName}</span>
                  </span>
                  <span className="automation-history-action" title={entry.detail ?? entry.targetLabel}>
                    <ActionIcon size={13} strokeWidth={1.6} aria-hidden="true" />
                    <span className="automation-action-label">{automationActionLabel(entry.kind)}</span>
                  </span>
                  <span className="automation-status" data-outcome={status}>{automationOutcomeLabel(status)}</span>
                </li>
              )
            })}
          </ul>
        )}
    </>
  )
}

/**
 * One SettingsDialog page. The caller narrows its full SettingsSection union
 * to an automation section before rendering; there is no fallback page.
 */
export function AutomationSettingsPage({ section, automation }: {
  section: AutomationSettingsSection
  automation: AutomationSettingsController
}) {
  if (!automation.settings) {
    if (automation.failed) {
      return (
        <div className="automation-page">
          <div className="automation-notice" role="alert">
            <p>无法读取自动化设置。</p>
            <button type="button" className="action-button" onClick={automation.retry}>重试</button>
          </div>
          {section === 'automation-history' && historyPreviewToggle()}
        </div>
      )
    }
    return (
      <p className="automation-loading" role="status">
        <LoaderCircle size={14} className="motion-safe:animate-spin" aria-hidden="true" />
        正在读取自动化设置…
      </p>
    )
  }

  const settings = automation.settings
  const history = (
    <AutomationHistoryView history={automation.history} pendingCredits={automation.pendingCredits}
      cancelling={automation.cancelling} onCancelAutoRedeem={automation.cancelAutoRedeem} />
  )
  return (
    <div className="automation-page" aria-busy={automation.saving}>
      <p role="status" className="sr-only">{automation.saving ? '正在保存自动化设置…' : ''}</p>
      {automation.error && <p className="automation-error" role="alert">{automation.error}</p>}
      {automation.accountsFailed && (
        <div className="automation-notice" role="alert">
          <p>无法读取账号列表，账号排除项可能不完整。</p>
          <button type="button" className="action-button" onClick={automation.retryAccounts}>重试</button>
        </div>
      )}
      {section === 'automation-redeem' ? (
        <AutomationRedeemView settings={settings} accounts={automation.accounts}
          pendingCredits={automation.pendingCredits} saving={automation.saving} cancelling={automation.cancelling}
          onSettings={automation.applySettings} onCancelAutoRedeem={automation.cancelAutoRedeem} />
      ) : section === 'automation-history' ? (
        DevHistoryPreview
          ? <DevHistoryPreview renderExample={exampleHistoryView}>{history}</DevHistoryPreview>
          : history
      ) : (
        <AutomationWakeupView settings={settings} accounts={automation.accounts}
          saving={automation.saving} onSettings={automation.applySettings} />
      )}
    </div>
  )
}
