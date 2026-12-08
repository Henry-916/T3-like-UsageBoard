import { Check, ChevronDown, LoaderCircle, Ticket, Zap } from 'lucide-react'
import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react'
import {
  type AutomationHistoryEntry, type AutomationSettings, type CodexLeadMinutes,
  type PendingAutoRedeem, type WakeupProvider
} from '../../shared/automationTypes'
import type { AccountView } from '../../shared/limitsTypes'
import type { UsageProviderKind } from '../../shared/types'
import {
  AUTOMATION_CLEAR_CONFIRM_MS, automationClock, automationDurationDetail,
  automationHistoryAction, automationHistoryActionOptions, automationHistoryFilters, automationHistoryGroups,
  automationHistoryMatches, automationHistoryMatchesAction, automationHistoryNote, automationHistoryStatus,
  automationHistoryTimestamp, automationHistoryTitle, automationOutcomeLabel, automationPendingKey, codexLeadOptions,
  type AutomationHistoryActionFilter, type AutomationHistoryFilter, type AutomationHistoryGroup, wakeupProviders
} from '../automationPresentation'
import { useAccountsReport, useAutomationSnapshot } from '../hooks/useAutomationData'
import { providerInfo } from '../usagePresentation'
import { ProviderMark } from './ProviderMark'
import { Segmented } from './TopBar'
import '../styles/automation.css'

export type AutomationSettingsSection = 'automation-wakeup' | 'automation-redeem' | 'automation-history'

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
  /** Only read while a page that lists exclusion chips is open. */
  accounts: AccountView[]
  failed: boolean
  accountsFailed: boolean
  saving: boolean
  /** `${accountKey}:${creditId}` currently being cancelled. */
  cancelling: string
  clearing: boolean
  error: string
  retry: () => void
  retryAccounts: () => void
  applySettings: (settings: AutomationSettings) => void
  cancelAutoRedeem: (credit: PendingAutoRedeem) => void
  clearHistory: () => void
}

export function useAutomationSettings({ withAccounts }: { withAccounts: boolean }): AutomationSettingsController {
  const { snapshot, failed, retry, getRevision, applyResponse } = useAutomationSnapshot()
  const accounts = useAccountsReport(withAccounts)
  const [draft, setDraft] = useState<AutomationSettings | null>(null)
  const [saving, setSaving] = useState(false)
  const [clearing, setClearing] = useState(false)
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

  async function clear() {
    if (clearing) return
    const revision = getRevision()
    setClearing(true)
    try {
      applyResponse(await window.usageApi.clearAutomationHistory(), revision)
    } catch {
      // A rejected clear keeps the records; the page only needs the confirm pair
      // to come back so it can be tried again. No extra copy belongs in this page.
    } finally {
      setClearing(false)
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
    clearing,
    error,
    retry,
    retryAccounts: accounts.retry,
    applySettings: (next) => { void save(next) },
    cancelAutoRedeem: (credit) => { void cancel(credit) },
    clearHistory: () => { void clear() }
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
 * `自动化 / 自动唤醒`: one switch per provider, each with its enabled-account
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

function placeActionPopover(panel: HTMLDivElement | null, trigger: HTMLButtonElement | null) {
  if (typeof CSS === 'undefined' || CSS.supports('position-area: block-end span-inline-start')) return
  if (!panel?.matches(':popover-open') || !trigger) return
  const anchor = trigger.getBoundingClientRect()
  const { width, height } = panel.getBoundingClientRect()
  const edge = 8
  const gap = 6
  const left = anchor.right - width
  const below = anchor.bottom + gap
  const above = anchor.top - gap - height
  const top = below + height > window.innerHeight - edge && above >= edge ? above : below
  panel.style.left = `${Math.max(edge, Math.min(left, window.innerWidth - width - edge))}px`
  panel.style.top = `${Math.max(edge, Math.min(top, window.innerHeight - height - edge))}px`
}

function focusActionMenuItem(panel: HTMLDivElement | null, index: number) {
  const items = panel?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')
  if (!items || items.length === 0) return
  items[(index + items.length) % items.length]?.focus()
}

/** Filter row, action picker popover and the two-step clear action, shown above the list. */
export function AutomationHistoryToolbar({ filter, action, confirming, busy, triggerRef, cancelRef,
  actionMenuId = 'automation-history-action-menu', actionMenuOpen = false, actionTriggerRef, actionPanelRef,
  onFilter, onAction, onActionTriggerKey, onActionMenuToggle, onClearRequest, onConfirmClear, onCancelClear }: {
  filter: AutomationHistoryFilter
  action: AutomationHistoryActionFilter
  confirming: boolean
  busy: boolean
  /** The `清空` action, so canceling the confirmation can hand focus back to it. */
  triggerRef: RefObject<HTMLButtonElement | null>
  /** The `取消` action, focused while the confirmation is up. */
  cancelRef: RefObject<HTMLButtonElement | null>
  actionMenuId?: string
  actionMenuOpen?: boolean
  actionTriggerRef?: RefObject<HTMLButtonElement | null>
  actionPanelRef?: RefObject<HTMLDivElement | null>
  onFilter: (filter: AutomationHistoryFilter) => void
  onAction: (action: AutomationHistoryActionFilter) => void
  onActionTriggerKey?: (event: ReactKeyboardEvent<HTMLButtonElement>) => void
  onActionMenuToggle?: (open: boolean, panel: HTMLDivElement) => void
  onClearRequest: () => void
  onConfirmClear: () => void
  onCancelClear: () => void
}) {
  const selectedOption = automationHistoryActionOptions.find((option) => option.value === action)
    ?? automationHistoryActionOptions[0]
  const allOption = automationHistoryActionOptions[0]
  const concreteOptions = automationHistoryActionOptions.slice(1)

  function onMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const panel = event.currentTarget
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape' || event.shiftKey) event.preventDefault()
      if (event.key === 'Escape') event.stopPropagation()
      panel.hidePopover?.()
      actionTriggerRef?.current?.focus()
      return
    }
    const items = [...panel.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
    if (items.length === 0) return
    const current = items.indexOf(document.activeElement as HTMLButtonElement)
    let next: number
    switch (event.key) {
      case 'ArrowDown': next = current < 0 ? 0 : (current + 1) % items.length; break
      case 'ArrowUp': next = current < 0 ? items.length - 1 : (current - 1 + items.length) % items.length; break
      case 'Home': next = 0; break
      case 'End': next = items.length - 1; break
      default: return
    }
    event.preventDefault()
    items[next]?.focus()
  }

  function selectAction(value: AutomationHistoryActionFilter, target?: EventTarget | null) {
    onAction(value)
    const panel = actionPanelRef?.current
      ?? (typeof Element !== 'undefined' && target instanceof Element ? target.closest<HTMLDivElement>('[popover]') : null)
    panel?.hidePopover?.()
    actionTriggerRef?.current?.focus({ preventScroll: true })
  }

  return (
    <div className="automation-history-toolbar">
      <Segmented label="执行记录筛选" value={filter} options={automationHistoryFilters} onChange={onFilter} />
      <div className="automation-history-tools">
        <button ref={actionTriggerRef} type="button" className="automation-history-action-trigger"
          data-active={action !== 'all'} aria-haspopup="menu" aria-controls={actionMenuId}
          aria-expanded={actionMenuOpen} aria-label="按动作筛选" onKeyDown={onActionTriggerKey}
          {...({ commandfor: actionMenuId, command: 'toggle-popover' } as Record<string, string>)}>
          {selectedOption.provider && <ProviderMark provider={selectedOption.provider} className="size-3 shrink-0" />}
          <span className="automation-history-action-label">{selectedOption.label}</span>
          <ChevronDown size={12} strokeWidth={1.6} className="automation-history-action-caret" aria-hidden="true" />
        </button>
        <div id={actionMenuId} ref={actionPanelRef} popover="auto" className="automation-history-action-menu"
          role="menu" aria-label="按动作筛选" onKeyDown={onMenuKeyDown}
          onToggle={(event) => {
            const panel = event.currentTarget
            onActionMenuToggle?.(panel.matches(':popover-open'), panel)
          }}>
          <button type="button" role="menuitemradio" aria-checked={action === allOption.value}
            onClick={(event) => selectAction(allOption.value, event?.currentTarget)}>
            <span className="automation-history-action-check" aria-hidden="true">
              {action === allOption.value && <Check size={12} strokeWidth={2} />}
            </span>
            <span>{allOption.label}</span>
          </button>
          <hr className="menu-separator" />
          <div role="group" aria-label="动作类型">
            {concreteOptions.map((option) => {
              const checked = action === option.value
              return (
                <button key={option.value} type="button" role="menuitemradio" aria-checked={checked}
                  onClick={(event) => selectAction(option.value, event?.currentTarget)}>
                  <span className="automation-history-action-check" aria-hidden="true">
                    {checked && <Check size={12} strokeWidth={2} />}
                  </span>
                  {option.provider && <ProviderMark provider={option.provider} className="size-3.5 shrink-0" />}
                  <span>{option.label}</span>
                </button>
              )
            })}
          </div>
        </div>
        {confirming ? (
          <div className="automation-history-clear-group">
            <button type="button" className="automation-history-clear" data-tone="danger" disabled={busy}
              onClick={onConfirmClear}>确认清空</button>
            <button type="button" className="automation-history-clear" ref={cancelRef} disabled={busy}
              onClick={onCancelClear}>取消</button>
          </div>
        ) : (
          <button type="button" className="automation-history-clear" ref={triggerRef} disabled={busy}
            onClick={onClearRequest}>清空</button>
        )}
      </div>
    </div>
  )
}

/** One collapsible run: the compact row plus its detail, attached underneath. */
export function AutomationHistoryRow({ entry, expanded, onToggle }: {
  entry: AutomationHistoryEntry
  expanded: boolean
  onToggle: (id: string) => void
}) {
  const status = automationHistoryStatus(entry)
  const ActionIcon = entry.kind === 'wakeup' ? Zap : Ticket

  return (
    <li className="automation-history-row">
      <button type="button" className="automation-history-row-main" aria-expanded={expanded}
        onClick={() => onToggle(entry.id)}>
        <time className="automation-history-time" dateTime={entry.timestamp}>{automationClock(entry.timestamp)}</time>
        <span className="automation-history-account" title={entry.displayName}>
          <ProviderMark provider={entry.provider} className="size-3.5 shrink-0" />
          <span className="automation-account-name">{entry.displayName}</span>
        </span>
        <span className="automation-history-event">
          <span className="automation-history-label">
            <ActionIcon size={12} strokeWidth={1.6} aria-hidden="true" />
            <span className="automation-history-window">{automationHistoryTitle(entry)}</span>
            {entry.trigger === 'retry' && <span className="automation-history-retry">· 重试</span>}
          </span>
        </span>
        <span className="automation-status" data-outcome={status} aria-label={automationOutcomeLabel(status)}>
          <span className="automation-status-dot" aria-hidden="true" />
          <ChevronDown size={12} strokeWidth={1.6} className="automation-history-chevron" aria-hidden="true" />
        </span>
      </button>
      {expanded && <AutomationHistoryDetail entry={entry} />}
    </li>
  )
}

/** Only fields that carry a value are rendered; no placeholder rows. */
function AutomationHistoryDetail({ entry }: { entry: AutomationHistoryEntry }) {
  const stamp = automationHistoryTimestamp(entry.timestamp)
  const note = automationHistoryNote(entry)
  const duration = automationDurationDetail(entry.durationMs)
  const model = entry.model?.trim() ?? ''

  return (
    <div className="automation-history-detail" data-failed={entry.outcome === 'failed'}>
      <dl>
        <div className="automation-history-fact">
          <dt>动作</dt>
          <dd>{automationHistoryAction(entry)}</dd>
        </div>
        {model && (
          <div className="automation-history-fact">
            <dt>模型</dt>
            <dd>{model}</dd>
          </div>
        )}
        {duration && (
          <div className="automation-history-fact">
            <dt>耗时</dt>
            <dd data-numeric>{duration}</dd>
          </div>
        )}
        {note && (
          <div className="automation-history-fact">
            <dt>说明</dt>
            <dd>{note}</dd>
          </div>
        )}
        {stamp && (
          <div className="automation-history-fact">
            <dt>时间</dt>
            <dd data-numeric>{stamp}</dd>
          </div>
        )}
      </dl>
    </div>
  )
}

/** Newest day first; only one run detail can stay expanded at a time. */
export function AutomationHistoryList({ groups, expandedId, onToggle, collapsedDays, onToggleDay }: {
  groups: readonly AutomationHistoryGroup[]
  expandedId: string | null
  onToggle: (id: string) => void
  collapsedDays: ReadonlySet<string>
  onToggleDay: (key: string) => void
}) {
  return (
    <div className="automation-history-groups">
      {groups.map((group) => {
        const collapsed = collapsedDays.has(group.key)
        return (
          <section className="automation-history-group" key={group.key || 'invalid'}>
            <div className="automation-history-day">
              <h4 className="automation-history-day-title">
                <span>{group.label}</span>
                <button type="button" className="automation-history-group-toggle" aria-expanded={!collapsed}
                  aria-label={collapsed ? `展开${group.label}的执行记录` : `收起${group.label}的执行记录`}
                  onClick={() => onToggleDay(group.key)}>
                  <ChevronDown size={12} strokeWidth={1.6} aria-hidden="true" />
                </button>
              </h4>
            </div>
            {!collapsed && (
              <ul className="automation-history">
                {group.entries.map((entry) => (
                  <AutomationHistoryRow key={entry.id} entry={entry} expanded={expandedId === entry.id} onToggle={onToggle} />
                ))}
              </ul>
            )}
          </section>
        )
      })}
    </div>
  )
}

/**
 * `自动化 / 执行记录`: pending strip first, then the filter row and the runs
 * grouped by local day. Defaults to successful runs; days start open and only
 * one run detail stays expanded at a time.
 */
export function AutomationHistoryView({ history, pendingCredits, cancelling, clearing, now, onCancelAutoRedeem,
  onClear }: {
  history: readonly AutomationHistoryEntry[]
  pendingCredits: readonly PendingAutoRedeem[]
  cancelling: string
  clearing: boolean
  now?: number
  onCancelAutoRedeem: (credit: PendingAutoRedeem) => void
  onClear: () => void
}) {
  const [filter, setFilter] = useState<AutomationHistoryFilter>('ok')
  const [action, setAction] = useState<AutomationHistoryActionFilter>('all')
  const [actionMenuOpen, setActionMenuOpen] = useState(false)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [collapsedDays, setCollapsedDays] = useState<ReadonlySet<string>>(() => new Set<string>())
  const [confirming, setConfirming] = useState(false)
  const actionMenuId = useId()
  const actionTriggerRef = useRef<HTMLButtonElement>(null)
  const actionPanelRef = useRef<HTMLDivElement>(null)
  const pendingActionFocus = useRef<number | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const confirmHadFocus = useRef(false)

  const groups = automationHistoryGroups(history.filter((entry) =>
    automationHistoryMatches(entry, filter) && automationHistoryMatchesAction(entry, action)), now)

  useEffect(() => {
    if (typeof window === 'undefined') return
    if (typeof CSS !== 'undefined' && CSS.supports('position-area: block-end span-inline-start')) return
    const reposition = () => placeActionPopover(actionPanelRef.current, actionTriggerRef.current)
    window.addEventListener('resize', reposition)
    return () => window.removeEventListener('resize', reposition)
  }, [])

  useEffect(() => {
    if (!confirming) return
    const timer = setTimeout(() => setConfirming(false), AUTOMATION_CLEAR_CONFIRM_MS)
    return () => clearTimeout(timer)
  }, [confirming])

  useEffect(() => {
    if (!confirming) return
    // Escape anywhere backs out of the confirmation: capturing it keeps the settings
    // dialog from closing on the same key press, whatever element has focus.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setConfirming(false)
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [confirming])

  // The confirm pair replaces the button that was just pressed, so keyboard focus is
  // moved onto `取消` and handed back to `清空` when the confirmation goes away.
  useEffect(() => {
    if (confirming) {
      confirmHadFocus.current = true
      cancelRef.current?.focus()
      return
    }
    if (!confirmHadFocus.current) return
    confirmHadFocus.current = false
    triggerRef.current?.focus()
  }, [confirming])

  function toggle(id: string) {
    setExpandedId((current) => (current === id ? null : id))
  }

  function toggleDay(key: string) {
    setCollapsedDays((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  function onActionTriggerKey(event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const index = event.key === 'ArrowDown' ? 0 : automationHistoryActionOptions.length - 1
    const panel = actionPanelRef.current
    if (panel?.matches(':popover-open')) {
      focusActionMenuItem(panel, index)
      return
    }
    pendingActionFocus.current = index
    event.currentTarget.click()
  }

  function onActionMenuToggle(open: boolean, panel: HTMLDivElement) {
    setActionMenuOpen(open)
    if (open) {
      placeActionPopover(panel, actionTriggerRef.current)
      if (pendingActionFocus.current !== null) {
        focusActionMenuItem(panel, pendingActionFocus.current)
      }
    }
    pendingActionFocus.current = null
  }

  return (
    <div className="automation-history-page"
      onFocusCapture={(event) => {
        const target = event.target instanceof Element ? event.target : null
        confirmHadFocus.current = Boolean(target?.closest('.automation-history-clear-group'))
      }}>
      {pendingCredits.length > 0 && (
        <PendingStrip credits={pendingCredits} cancelling={cancelling} onCancel={onCancelAutoRedeem} />
      )}
      {history.length === 0 ? (
        <p className="automation-history-empty">暂无执行记录</p>
      ) : (
        <>
          <AutomationHistoryToolbar filter={filter} action={action} confirming={confirming} busy={clearing}
            triggerRef={triggerRef} cancelRef={cancelRef} actionMenuId={actionMenuId} actionMenuOpen={actionMenuOpen}
            actionTriggerRef={actionTriggerRef} actionPanelRef={actionPanelRef}
            onFilter={(next) => { setFilter(next); setExpandedId(null) }}
            onAction={(next) => { setAction(next); setExpandedId(null) }}
            onActionTriggerKey={onActionTriggerKey} onActionMenuToggle={onActionMenuToggle}
            onClearRequest={() => setConfirming(true)} onCancelClear={() => setConfirming(false)}
            onConfirmClear={() => { setConfirming(false); onClear() }} />
          {groups.length === 0
            ? <p className="automation-history-empty">没有符合条件的记录</p>
            : <AutomationHistoryList groups={groups} expandedId={expandedId} onToggle={toggle}
                collapsedDays={collapsedDays} onToggleDay={toggleDay} />}
        </>
      )}
    </div>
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
      cancelling={automation.cancelling} clearing={automation.clearing}
      onCancelAutoRedeem={automation.cancelAutoRedeem} onClear={automation.clearHistory} />
  )
  return (
    <div className="automation-page" aria-busy={automation.saving}>
      <p role="status" className="sr-only">{automation.saving ? '正在保存自动化设置…' : ''}</p>
      {/* A save or cancel failure belongs to the page that caused it; the history page
          shows no copy of its own beyond the records. */}
      {automation.error && section !== 'automation-history' &&
        <p className="automation-error" role="alert">{automation.error}</p>}
      {automation.accountsFailed && section !== 'automation-history' && (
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
        history
      ) : (
        <AutomationWakeupView settings={settings} accounts={automation.accounts}
          saving={automation.saving} onSettings={automation.applySettings} />
      )}
    </div>
  )
}
