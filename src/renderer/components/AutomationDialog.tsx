import { Check, LoaderCircle } from 'lucide-react'
import { useState } from 'react'
import {
  type AutomationHistoryEntry, type AutomationSettings, type CodexLeadMinutes,
  type PendingAutoRedeem, type WakeupProvider
} from '../../shared/automationTypes'
import type { AccountView } from '../../shared/limitsTypes'
import type { UsageProviderKind } from '../../shared/types'
import {
  automationActionLabel, automationClock, automationOutcomeLabel, automationPendingKey,
  automationStamp, codexLeadOptions, wakeupProviders
} from '../automationPresentation'
import { useAccountsReport, useAutomationSnapshot } from '../hooks/useAutomationData'
import { providerInfo } from '../usagePresentation'
import { ProviderMark } from './ProviderMark'
import { UsageDialog } from './UsageDialog'
import '../styles/automation.css'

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

function AccountChips({ legend, accounts, excluded, disabled, onChange }: {
  legend: string
  accounts: readonly AccountView[]
  excluded: readonly string[]
  disabled: boolean
  onChange: (accountId: string, excluded: boolean) => void
}) {
  return (
    <fieldset className="automation-chips">
      <legend>{legend}</legend>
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
              <span className="automation-pending-account" title={credit.displayName}>{credit.displayName}</span>
              <span className="automation-pending-time">预计 {automationClock(credit.autoRedeemAt)} 自动使用</span>
              <button type="button" className="action-button automation-pending-cancel" disabled={pending}
                aria-busy={pending} aria-label={`取消本次 ${credit.displayName} 的重置券自动使用`}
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

function AutomationHistory({ history }: { history: readonly AutomationHistoryEntry[] }) {
  if (history.length === 0) return <p className="automation-history-empty">暂无执行记录</p>
  return (
    <ul className="automation-history">
      {history.slice(0, 20).map((entry) => (
        <li key={entry.id}>
          <time className="automation-history-time" dateTime={entry.timestamp}>{automationStamp(entry.timestamp)}</time>
          <span className="automation-history-account" title={entry.displayName}>{entry.displayName}</span>
          <span className="automation-history-action" title={entry.detail ?? entry.targetLabel}>
            {automationActionLabel(entry.kind)}
          </span>
          <span className="automation-status" data-outcome={entry.outcome}>{automationOutcomeLabel(entry.outcome)}</span>
        </li>
      ))}
    </ul>
  )
}

/**
 * Pure settings panel. Kept hook-free so the renderer tests can drive its
 * handlers directly; AutomationDialog owns the IPC wiring.
 */
export function AutomationDialogView({ settings, accounts, pendingCredits, history, saving, cancelling, error,
  accountsError, onSettings, onCancelAutoRedeem, onRetryAccounts }: {
  settings: AutomationSettings
  accounts: readonly AccountView[]
  pendingCredits: readonly PendingAutoRedeem[]
  history: readonly AutomationHistoryEntry[]
  saving: boolean
  /** `${accountKey}:${creditId}` currently being cancelled. */
  cancelling: string
  error: string
  accountsError?: string
  onSettings: (settings: AutomationSettings) => void
  onCancelAutoRedeem: (credit: PendingAutoRedeem) => void
  onRetryAccounts?: () => void
}) {
  const enabled = (provider: UsageProviderKind) =>
    accounts.filter((account) => account.enabled && account.provider === provider)
  const codexAccounts = enabled('codex')
  const codexSwitchId = 'automation-codex-switch'

  return (
    <div className="dialog-body automation-body" aria-busy={saving}>
      {error && <p className="automation-error" role="alert">{error}</p>}
      {accountsError && (
        <div className="automation-notice" role="alert">
          <p>{accountsError}</p>
          {onRetryAccounts && <button type="button" className="action-button" onClick={onRetryAccounts}>重试</button>}
        </div>
      )}
      <p role="status" className="sr-only">{saving ? '正在保存自动化设置…' : ''}</p>

      <section className="automation-section" aria-labelledby="automation-wakeup-title">
        <div className="automation-section-head">
          <h3 id="automation-wakeup-title">额度重置后自动发消息</h3>
          <p>额度重置后发送一条轻量消息刷新计时；已满额且未消耗的窗口不会触发。</p>
        </div>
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
                {active && providerAccounts.length > 0 && (
                  <AccountChips legend={`${providerInfo[provider].label} 参与账号`} accounts={providerAccounts}
                    excluded={settings.resetWakeup.excludedAccountIds} disabled={saving}
                    onChange={(accountId, excluded) => onSettings(withExclusion(settings, 'resetWakeup', accountId, excluded))} />
                )}
                {active && providerAccounts.length === 0 && <p className="automation-hint">暂无已启用账号。</p>}
              </div>
            )
          })}
        </div>
      </section>

      <section className="automation-section" aria-labelledby="automation-codex-title">
        <div className="automation-setting-row">
          <h3 id="automation-codex-title">
            <label className="automation-title-label" htmlFor={codexSwitchId}>Codex 重置券即将过期时自动使用</label>
          </h3>
          <span className="account-toggle">
            <input id={codexSwitchId} type="checkbox" role="switch" aria-labelledby="automation-codex-title"
              checked={settings.codexAutoRedeem.enabled} disabled={saving}
              onChange={(event) => onSettings({
                ...settings,
                codexAutoRedeem: { ...settings.codexAutoRedeem, enabled: event.currentTarget.checked }
              })} />
          </span>
        </div>
        {settings.codexAutoRedeem.enabled && (
          <div className="automation-codex-body">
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
              <p className="automation-hint">到期前 5 分钟自动使用，期间随时可取消。</p>
            </fieldset>
            {codexAccounts.length > 0 && (
              <AccountChips legend="Codex 参与账号" accounts={codexAccounts}
                excluded={settings.codexAutoRedeem.excludedAccountIds} disabled={saving}
                onChange={(accountId, excluded) => onSettings(withExclusion(settings, 'codexAutoRedeem', accountId, excluded))} />
            )}
            {codexAccounts.length === 0 && <p className="automation-hint">暂无已启用账号。</p>}
            {pendingCredits.length > 0 && (
              <PendingStrip credits={pendingCredits} cancelling={cancelling} onCancel={onCancelAutoRedeem} />
            )}
          </div>
        )}
      </section>

      <section className="automation-section" aria-labelledby="automation-history-title">
        <div className="automation-section-head">
          <h3 id="automation-history-title">最近执行记录</h3>
        </div>
        <AutomationHistory history={history} />
      </section>
    </div>
  )
}

export function AutomationDialog({ onClose }: { onClose: () => void }) {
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

  return (
    <UsageDialog title="自动化设置" onClose={onClose}>
      {settings ? (
        <AutomationDialogView settings={settings} accounts={accounts.report?.accounts ?? []}
          pendingCredits={snapshot?.pendingCredits ?? []} history={snapshot?.history ?? []}
          saving={saving} cancelling={cancelling} error={error}
          accountsError={accounts.failed ? '无法读取账号列表，账号排除项可能不完整。' : undefined}
          onRetryAccounts={accounts.retry} onSettings={(next) => void save(next)}
          onCancelAutoRedeem={(credit) => void cancel(credit)} />
      ) : (
        <div className="dialog-body automation-body">
          {failed ? (
            <div className="automation-notice" role="alert">
              <p>无法读取自动化设置。</p>
              <button type="button" className="action-button" onClick={retry}>重试</button>
            </div>
          ) : (
            <p className="price-placeholder" role="status">
              <LoaderCircle size={14} className="motion-safe:animate-spin" aria-hidden="true" />正在读取自动化设置…
            </p>
          )}
        </div>
      )}
    </UsageDialog>
  )
}
