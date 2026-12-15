import { ArrowLeft, Check, Copy, Download, Eye, EyeOff, ExternalLink, LoaderCircle, Plus, RefreshCw, Trash2 } from 'lucide-react'
import {
  Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState,
  type FormEvent, type Ref
} from 'react'
import type {
  AnyChannelDefinition, ChannelDefinition, ChannelsReport, LocalChannelImportPreview, SaveChannelInput
} from '../../shared/channelTypes'
import {
  catalogStatusText, channelAccountName, channelCheckText, channelGuideLinkOpenable, channelLedgerConfig,
  channelMarkDefinition, channelMetricEstimated, channelPermissionSummary, channelSourceLabel, channelUpdatedText,
  installedStatusText, isLocalChannelDefinition, isRegistryEntryChanged, ledgerBalanceCents, ledgerBalanceInput,
  ledgerDateTimeInput, ledgerStartedAtIso, registryResultText, uninstallErrorText,
  type ChannelLedgerConfig
} from '../channelPresentation'
import { useChannelsData } from '../hooks/useChannelsData'
import { ChannelMark } from './ChannelMark'

/** The settings host leaves this page only when no edit is unsaved or verifying. */
export type ExternalChannelsPanelGuard = { prepareLeave: () => Promise<boolean> }

type ChannelState = ChannelsReport['states'][number]
type Tone = 'quiet' | 'warning'

type Editing = {
  channelId: string
  instanceId?: string
  initialName: string
  /** SPEC 026 §3.3 — the stored local ledger values the form compares against. */
  initialStartedAt: string
  initialBalance: string
}
type Draft = {
  displayName: string
  credentials: Record<string, string>
  startedAt: string
  initialBalance: string
}
const emptyDraft: Draft = { displayName: '', credentials: {}, startedAt: '', initialBalance: '' }
/** SPEC 027 §3.2 — the two copy actions report success and failure independently. */
type CopyTarget = 'policy' | 'prompt'
type CopyFeedback = 'idle' | 'copied' | 'failed'
const idleCopyFeedback: Record<CopyTarget, CopyFeedback> = { policy: 'idle', prompt: 'idle' }

/**
 * Every message shown here is local copy. Upstream text never reaches the
 * renderer, and a raw IPC error is only used to pick one of these labels.
 */
const issueLabels: Record<string, string> = {
  auth_failed: '凭据无效或已失效',
  permission_denied: '凭据权限不足',
  rate_limited: '请求过于频繁，稍后自动重试',
  service_unavailable: '渠道服务暂时不可用',
  channel_unavailable: '渠道规则暂不可用，账号信息已保留',
  channel_revoked: '该渠道已停用，账号信息已保留',
  invalid_data: '渠道返回的数据无法识别',
  network_error: '网络连接失败',
  decrypt_failed: '无法解密已保存的凭据',
  policy_denied: '请求未通过安全校验',
  insufficient_usage: '用量不足，暂时无法估算',
  unknown: '暂时无法读取余额'
}

const saveErrorLabels: Record<string, string> = {
  auth_failed: '凭据验证失败，请检查后重试',
  permission_denied: '凭据权限不足，请检查后重试',
  rate_limited: '请求过于频繁，请稍后重试',
  service_unavailable: '渠道服务暂时不可用，请稍后重试',
  invalid_data: '渠道返回的数据无法识别',
  network_error: '网络连接失败，请检查网络后重试',
  decrypt_failed: '无法读取已保存的凭据，请重新填写',
  policy_denied: '请求未通过安全校验',
  not_found: '账号已不存在，请刷新后重试'
}

function issueLabel(code: string): string {
  return issueLabels[code] ?? issueLabels.unknown
}

function refreshLabel(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '定期自动刷新'
  const minutes = Math.max(1, Math.round(seconds / 60))
  return minutes >= 60 && minutes % 60 === 0 ? `每 ${minutes / 60} 小时刷新` : `每 ${minutes} 分钟刷新`
}

function isDirty(editing: Editing | null, draft: Draft): boolean {
  if (!editing) return false
  if (draft.displayName.trim() !== editing.initialName) return true
  if (draft.startedAt !== editing.initialStartedAt) return true
  if (draft.initialBalance.trim() !== editing.initialBalance.trim()) return true
  return Object.values(draft.credentials).some((value) => value.trim() !== '')
}

function saveErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  for (const [code, label] of Object.entries(saveErrorLabels)) {
    if (message.includes(code)) return `${label}。`
  }
  return '保存失败，请稍后重试。'
}

function statusOf(state: ChannelState): { tone: Tone; text: string } {
  if (state.refreshing) return { tone: 'quiet', text: '正在刷新余额…' }
  if (!state.enabled) return { tone: 'quiet', text: '已停用，不再自动刷新' }
  const issue = state.issue
  if (issue) return { tone: 'warning', text: issueLabel(issue.code as string) }
  const at = channelUpdatedText(state.lastSuccessAt)
  if (state.stale) return { tone: 'warning', text: at ? `余额可能已过期 · ${at}` : '余额可能已过期' }
  return at ? { tone: 'quiet', text: at } : { tone: 'quiet', text: '等待首次刷新' }
}

/** The generic host mark for a catalog entry whose definition is not on this machine yet. */
const unknownChannelMark = { color: '#8b93a7', iconKey: 'generic' } as ChannelDefinition

function ChannelRow({ state, expanded, busy, estimated, onEdit, onToggle, onPin, onRemove, onRemoved }: {
  state: ChannelState
  expanded: boolean
  busy: boolean
  estimated: boolean
  onEdit: (trigger: HTMLButtonElement) => void
  onToggle: (enabled: boolean) => void
  onPin: (pinned: boolean) => void
  onRemove: () => Promise<boolean>
  onRemoved: () => void
}) {
  const removeTrigger = useRef<HTMLButtonElement>(null)
  const [confirming, setConfirming] = useState(false)
  const [removing, setRemoving] = useState(false)
  const disabled = busy || removing
  const isEnv = state.source === 'env'
  const accountName = channelAccountName(state)
  const status = statusOf(state)

  function cancelRemove() {
    setConfirming(false)
    removeTrigger.current?.focus()
  }

  async function confirmRemove() {
    if (removing) return
    setRemoving(true)
    const removed = await onRemove()
    setRemoving(false)
    if (!removed) return
    setConfirming(false)
    onRemoved()
  }

  return (
    <li className="channel-row" data-enabled={state.enabled}>
      <div className="channel-line">
        <div className="channel-ident">
          <span className="channel-name" title={accountName.full}>
            {accountName.text}
            {estimated && <span className="channel-estimated">估算余额</span>}
            {accountName.env && <span className="sr-only">：{accountName.full}</span>}
          </span>
          <span className="channel-status" data-tone={status.tone}>
            {state.refreshing && <LoaderCircle size={11} className="motion-safe:animate-spin" aria-hidden="true" />}
            {status.text}
          </span>
        </div>
        <div className="channel-actions">
          <label className="account-toggle channel-toggle" title="启用或停用自动更新">
            <input type="checkbox" role="switch" checked={state.enabled} disabled={disabled}
              aria-label={`启用 ${state.displayName}`} onChange={(event) => onToggle(event.currentTarget.checked)} />
            <span>启用</span>
          </label>
          <label className="account-toggle channel-toggle" title="固定在系统托盘显示">
            <input type="checkbox" role="switch" checked={state.pinToTray} disabled={disabled}
              aria-label={`固定 ${state.displayName} 到托盘`} onChange={(event) => onPin(event.currentTarget.checked)} />
            <span>托盘</span>
          </label>
          {!isEnv && (
            <>
              <button type="button" className="action-button channel-edit" disabled={disabled}
                aria-expanded={expanded} onClick={(event) => onEdit(event.currentTarget)}>编辑</button>
              <button ref={removeTrigger} type="button" className="icon-button channel-remove" disabled={disabled}
                aria-label={`删除 ${state.displayName}`} title="删除" aria-expanded={confirming}
                onClick={() => setConfirming((open) => !open)}>
                <Trash2 size={15} aria-hidden="true" />
              </button>
            </>
          )}
        </div>
      </div>
      {!isEnv && confirming && (
        <div className="channel-confirm">
          <p>删除「<strong>{state.displayName}</strong>」并清除加密保存的凭据？</p>
          <div className="channel-confirm-actions">
            <button type="button" className="action-button" autoFocus disabled={removing} onClick={cancelRemove}>取消</button>
            <button type="button" className="action-button remove-action" disabled={removing}
              onClick={() => void confirmRemove()}>{removing ? '正在删除…' : '删除'}</button>
          </div>
        </div>
      )}
    </li>
  )
}

/** One row of 管理渠道: installed entries first, then the installable catalog. */
interface CatalogRowView {
  id: string
  name: string
  version: string
  source: string
  installed: boolean
  statusText: string | null
  installable: boolean
  entryStatus: string | undefined
  /** The catalog row to lock into the install dialog; absent for a local or legacy record. */
  entry: CatalogEntry | null
}

type CatalogEntry = ChannelsReport['catalog'][number]

/**
 * SPEC 026 §3.2 — the confirm dialog must ask about exactly what it shows. The snapshot is
 * taken when the dialog opens, so a background catalog update can never swap the version,
 * digest or permission behind the user's click.
 */
function lockCatalogEntry(entry: CatalogEntry): CatalogEntry {
  return {
    ...entry,
    grant: entry.grant ? { ...entry.grant } : undefined,
    permissions: entry.permissions ? { ...entry.permissions } : undefined
  }
}

export function ExternalChannelsPanel({ guardRef, onLockedChange, managing, onManagingChange }: {
  guardRef?: Ref<ExternalChannelsPanelGuard>
  onLockedChange?: (locked: boolean) => void
  /** SPEC 028 §2.1 — the settings header carries the title while managing. */
  managing?: boolean
  onManagingChange?: (managing: boolean) => void
}) {
  const { report, registry } = useChannelsData()
  const [view, setView] = useState<'accounts' | 'manage'>('accounts')
  const [editing, setEditing] = useState<Editing | null>(null)
  const [draft, setDraft] = useState<Draft>(emptyDraft)
  const [revealed, setRevealed] = useState<Record<string, boolean>>({})
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState('')
  const [actionError, setActionError] = useState('')
  const [leaveNotice, setLeaveNotice] = useState(false)
  const [copyFeedback, setCopyFeedback] = useState<Record<CopyTarget, CopyFeedback>>(idleCopyFeedback)
  const [linkError, setLinkError] = useState('')
  const [guideOpen, setGuideOpen] = useState(false)
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set())
  const [removingId, setRemovingId] = useState<string | null>(null)
  // SPEC 026 §4 — the rule-library surface: one manual check at a time, one install at a time.
  const [checking, setChecking] = useState(false)
  const [registryNote, setRegistryNote] = useState('')
  const [installTarget, setInstallTarget] = useState<CatalogEntry | null>(null)
  const [installNotice, setInstallNotice] = useState('')
  const [installing, setInstalling] = useState(false)
  const [uninstallingId, setUninstallingId] = useState<string | null>(null)
  const [importPreview, setImportPreview] = useState<LocalChannelImportPreview | null>(null)
  const [importBusy, setImportBusy] = useState(false)
  const formId = useId()
  const nameField = useRef<HTMLInputElement>(null)
  const credentialFields = useRef(new Map<string, HTMLInputElement>())
  const addButtons = useRef(new Map<string, HTMLButtonElement>())
  const formTrigger = useRef<HTMLButtonElement | null>(null)
  const copyTimers = useRef(new Map<CopyTarget, number>())

  const definitions: AnyChannelDefinition[] = report?.definitions ?? []
  const installedIds: string[] = report?.installedChannelIds ?? []
  const groups = installedIds
    .map((id) => definitions.find((definition) => definition.id === id))
    .filter((definition): definition is AnyChannelDefinition => Boolean(definition))
  const states: ChannelState[] = report?.states ?? []
  // A form whose channel vanished (or that mounts before the first report) is
  // dropped rather than shown against an unknown definition.
  const activeEditing = editing && (report === null ||
    groups.some((group: AnyChannelDefinition) => group.id === editing.channelId))
    ? editing : null
  const dirty = activeEditing ? isDirty(activeEditing, draft) : false
  const editingKey = activeEditing ? `${activeEditing.channelId}:${activeEditing.instanceId ?? 'new'}` : ''
  const busyWrite = saving || installing || importBusy
  // SPEC 028 §2.1 — the settings host may own the view; a standalone mount keeps its own.
  const hostManaged = onManagingChange !== undefined
  const managingView = hostManaged ? Boolean(managing) : view === 'manage'

  function showView(next: 'accounts' | 'manage') {
    if (onManagingChange) onManagingChange(next === 'manage')
    else setView(next)
  }

  // Leaving the manage view drops everything that only belongs to it.
  useEffect(() => {
    if (managingView) return
    setInstallTarget(null)
    setInstallNotice('')
    setImportPreview(null)
  }, [managingView])

  const canLeaveForm = useCallback(() => {
    if (saving || dirty) {
      setLeaveNotice(true)
      return false
    }
    return true
  }, [saving, dirty])

  const prepareLeave = useCallback(async () => canLeaveForm(), [canLeaveForm])

  useLayoutEffect(() => {
    if (!guardRef) return
    const guard = { prepareLeave }
    if (typeof guardRef === 'function') {
      guardRef(guard)
      return () => { guardRef(null) }
    }
    guardRef.current = guard
    return () => { if (guardRef.current === guard) guardRef.current = null }
  }, [guardRef, prepareLeave])

  useLayoutEffect(() => {
    onLockedChange?.(busyWrite)
    return () => { onLockedChange?.(false) }
  }, [busyWrite, onLockedChange])

  useLayoutEffect(() => {
    if (!editingKey) return
    nameField.current?.focus()
  }, [editingKey])

  useEffect(() => () => {
    for (const timer of copyTimers.current.values()) window.clearTimeout(timer)
    copyTimers.current.clear()
  }, [])

  function resetGuideFeedback() {
    for (const timer of copyTimers.current.values()) window.clearTimeout(timer)
    copyTimers.current.clear()
    setCopyFeedback(idleCopyFeedback)
    setLinkError('')
  }

  function openForm(definition: AnyChannelDefinition, instance: ChannelState | null, trigger: HTMLButtonElement | null) {
    const ledger = instance ? channelLedgerConfig(instance) : null
    const next: Editing = {
      channelId: definition.id,
      instanceId: instance?.instanceId,
      initialName: instance?.displayName ?? '',
      initialStartedAt: ledger ? ledgerDateTimeInput(ledger.startedAt) : '',
      initialBalance: ledger ? ledgerBalanceInput(ledger.initialBalanceCents) : ''
    }
    if (activeEditing && activeEditing.channelId === next.channelId &&
        activeEditing.instanceId === next.instanceId) return
    if (activeEditing && isDirty(activeEditing, draft)) {
      setLeaveNotice(true)
      return
    }
    formTrigger.current = trigger
    setLeaveNotice(false)
    setFormError('')
    setActionError('')
    setRevealed({})
    resetGuideFeedback()
    // SPEC 027 §3.2 — the guide opens for a new form and folds for an existing one;
    // nothing below re-initialises it while this form stays open.
    setGuideOpen(!next.instanceId)
    setEditing(next)
    setDraft({
      displayName: next.initialName,
      credentials: {},
      startedAt: next.initialStartedAt,
      initialBalance: next.initialBalance
    })
  }

  function closeForm(restoreFocus = true) {
    const trigger = formTrigger.current
    formTrigger.current = null
    setEditing(null)
    setDraft(emptyDraft)
    setRevealed({})
    setFormError('')
    setLeaveNotice(false)
    resetGuideFeedback()
    setGuideOpen(false)
    if (restoreFocus) trigger?.focus()
  }

  /** SPEC 027 §3.2 — copy feedback is per button and never touches the rest of the form. */
  async function copyGuideText(target: CopyTarget, text: string) {
    try {
      await window.usageApi.copyText(text)
      setCopyFeedback((state) => ({ ...state, [target]: 'copied' }))
    } catch {
      setCopyFeedback((state) => ({ ...state, [target]: 'failed' }))
    }
    const pending = copyTimers.current.get(target)
    if (pending !== undefined) window.clearTimeout(pending)
    copyTimers.current.set(target, window.setTimeout(() => {
      copyTimers.current.delete(target)
      setCopyFeedback((state) => ({ ...state, [target]: 'idle' }))
    }, 2400))
  }

  /** Console shortcuts go through the host bridge; a refusal only shows an inline hint. */
  async function openGuideLink(url: string) {
    setLinkError('')
    try {
      await window.usageApi.openExternalUrl(url)
    } catch {
      setLinkError('无法打开该链接，请手动在浏览器访问对应页面。')
    }
  }

  async function submitForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!activeEditing || saving) return
    const definition = groups.find((group: AnyChannelDefinition) => group.id === activeEditing.channelId)
    if (!definition) return
    const displayName = draft.displayName.trim()
    if (!displayName) {
      setFormError('请填写账号名称。')
      nameField.current?.focus()
      return
    }
    let ledgerConfig: ChannelLedgerConfig | undefined
    if (isLocalChannelDefinition(definition)) {
      const startedAt = ledgerStartedAtIso(draft.startedAt)
      if (!startedAt) {
        setFormError('请填写起算时间。')
        return
      }
      const initialBalanceCents = ledgerBalanceCents(draft.initialBalance)
      if (initialBalanceCents === null) {
        setFormError('请填写有效的起始余额，最多两位小数。')
        return
      }
      ledgerConfig = { startedAt, initialBalanceCents }
    }
    const credentials: Record<string, string> = {}
    if (!isLocalChannelDefinition(definition)) {
      for (const field of definition.credentials) {
        const value = (draft.credentials[field.key] ?? '').trim()
        if (value) {
          credentials[field.key] = value
          continue
        }
        if (field.required && !activeEditing.instanceId) {
          setFormError(`请填写${field.label}。`)
          credentialFields.current.get(field.key)?.focus()
          return
        }
      }
    }
    setSaving(true)
    setFormError('')
    setLeaveNotice(false)
    setActionError('')
    try {
      // A local estimate never touches the network: the host only stores the baseline and
      // immediately recomputes the reading from the local OpenCode usage.
      const input: SaveChannelInput = {
        instanceId: activeEditing.instanceId,
        channelId: definition.id,
        displayName,
        credentials,
        ...(ledgerConfig ? { ledgerConfig } : {})
      }
      await window.usageApi.saveChannelInstance(input)
      // The main process publishes the new report to every window; no extra
      // refresh here, so saving never triggers a second network read.
      closeForm()
    } catch (error) {
      setFormError(saveErrorText(error))
    } finally {
      setSaving(false)
    }
  }

  async function updateInstance(instanceId: string, patch: { enabled?: boolean; pinToTray?: boolean }) {
    if (pendingIds.has(instanceId)) return
    setPendingIds((current) => new Set(current).add(instanceId))
    setActionError('')
    try {
      await window.usageApi.updateChannelInstance({ instanceId, ...patch })
    } catch {
      setActionError('更新失败，请稍后重试。')
    } finally {
      setPendingIds((current) => {
        const next = new Set(current)
        next.delete(instanceId)
        return next
      })
    }
  }

  async function removeInstance(instanceId: string): Promise<boolean> {
    if (removingId) return false
    setRemovingId(instanceId)
    setActionError('')
    try {
      await window.usageApi.removeChannelInstance(instanceId)
      if (editing?.instanceId === instanceId) closeForm(false)
      return true
    } catch {
      setActionError('删除失败，请稍后重试。')
      return false
    } finally {
      setRemovingId(null)
    }
  }

  function focusAddButton(channelId: string) {
    const button = addButtons.current.get(channelId)
    if (button && !button.disabled) button.focus()
  }

  function renderForm(definition: AnyChannelDefinition) {
    const current = activeEditing
    if (!current) return null
    const adding = !current.instanceId
    const localDefinition = isLocalChannelDefinition(definition) ? definition : null
    const remoteDefinition = isLocalChannelDefinition(definition) ? null : definition
    const guide = definition.setupGuide
    const fieldId = (key: string) => `${formId}-${key}`
    const copyLabel = (target: CopyTarget, fallback: string) => {
      const feedback = copyFeedback[target]
      if (feedback === 'copied') return '已复制'
      if (feedback === 'failed') return '复制失败'
      return fallback
    }
    const copyIcon = (target: CopyTarget) => copyFeedback[target] === 'copied'
      ? <Check size={13} aria-hidden="true" />
      : <Copy size={13} aria-hidden="true" />

    return (
      <form className="channel-form" onSubmit={(event) => void submitForm(event)} noValidate
        aria-label={`${adding ? '添加' : '编辑'}${definition.name}账号`}>
        <strong className="channel-form-heading">{adding ? '添加账号' : '编辑账号'}</strong>
        <div className="channel-form-fields">
          <div className="channel-field channel-field-name">
            <label htmlFor={fieldId('display-name')}>账号名称</label>
            <input ref={nameField} id={fieldId('display-name')} type="text" value={draft.displayName}
              maxLength={32} autoComplete="off" spellCheck={false} placeholder="例如：主账号"
              required aria-required="true"
              onChange={(event) => {
                const value = event.currentTarget.value
                setDraft((state) => ({ ...state, displayName: value }))
                if (formError) setFormError('')
              }} />
          </div>
          {localDefinition ? (
            <>
              <div className="channel-field">
                <label htmlFor={fieldId('started-at')}>起算时间</label>
                <input id={fieldId('started-at')} type="datetime-local" value={draft.startedAt}
                  required aria-required="true"
                  onChange={(event) => {
                    const value = event.currentTarget.value
                    setDraft((state) => ({ ...state, startedAt: value }))
                    if (formError) setFormError('')
                  }} />
              </div>
              <div className="channel-field">
                <label htmlFor={fieldId('initial-balance')}>
                  起始余额（{localDefinition.currency === 'USD' ? '美元' : '元'}）
                </label>
                <input id={fieldId('initial-balance')} type="text" inputMode="decimal" value={draft.initialBalance}
                  autoComplete="off" spellCheck={false} placeholder="例如：100.00"
                  required aria-required="true"
                  onChange={(event) => {
                    const value = event.currentTarget.value
                    setDraft((state) => ({ ...state, initialBalance: value }))
                    if (formError) setFormError('')
                  }} />
              </div>
            </>
          ) : remoteDefinition ? remoteDefinition.credentials.map((field) => (
            <div className="channel-field" key={field.key}>
              <label htmlFor={fieldId(field.key)}>
                {field.label}
                {field.required && adding && <span className="channel-field-required">必填</span>}
              </label>
              <span className="channel-secret">
                <input ref={(node) => {
                  if (node) credentialFields.current.set(field.key, node)
                  else credentialFields.current.delete(field.key)
                }} id={fieldId(field.key)} type={field.secret && !revealed[field.key] ? 'password' : 'text'}
                  value={draft.credentials[field.key] ?? ''} autoComplete="off" spellCheck={false}
                  placeholder={field.placeholder ?? ''}
                  onChange={(event) => {
                    const value = event.currentTarget.value
                    setDraft((state) => ({ ...state, credentials: { ...state.credentials, [field.key]: value } }))
                    if (formError) setFormError('')
                  }} />
                {field.secret && (
                  <button type="button" className="channel-reveal" aria-pressed={Boolean(revealed[field.key])}
                    aria-label={`${revealed[field.key] ? '隐藏' : '显示'}${field.label}`} title={revealed[field.key] ? '隐藏' : '显示'}
                    onClick={() => setRevealed((state) => ({ ...state, [field.key]: !state[field.key] }))}>
                    {revealed[field.key]
                      ? <EyeOff size={13} aria-hidden="true" />
                      : <Eye size={13} aria-hidden="true" />}
                  </button>
                )}
              </span>
            </div>
          )) : null}
        </div>
        {localDefinition ? (
          <p className="channel-form-note">
            统计本机 OpenCode 中 {localDefinition.ledger.modelPrefix}* 的全部用量，不区分账号。
          </p>
        ) : !adding && <p className="channel-form-note">留空的凭据字段将保留原值。</p>}
        {guide && (
          <details className="channel-guide" open={guideOpen}
            onToggle={(event) => setGuideOpen(event.currentTarget.open)}>
            <summary className="channel-guide-summary">{guide.title}</summary>
            <div className="channel-guide-body">
              {guide.note && <p className="channel-guide-note">{guide.note}</p>}
              {guide.steps.length > 0 && <ol>{guide.steps.map((step) => <li key={step}>{step}</li>)}</ol>}
              {guide.links && guide.links.length > 0 && (
                <div className="channel-guide-links">
                  {guide.links.map((link) => (channelGuideLinkOpenable(link.url) ? (
                    <button key={link.url} type="button" className="action-button channel-guide-link"
                      onClick={() => void openGuideLink(link.url)}>
                      <ExternalLink size={13} aria-hidden="true" />
                      {link.label}
                    </button>
                  ) : (
                    // SPEC 026 §3.2 — a link outside the host allowlist is plain text to copy.
                    <span key={link.url} className="channel-guide-url">{link.url}</span>
                  )))}
                </div>
              )}
              {(guide.copyableText || guide.aiPromptText) && (
                <div className="channel-guide-copy">
                  {guide.copyableText && (
                    <button type="button" className="action-button channel-guide-button"
                      onClick={() => void copyGuideText('policy', guide.copyableText ?? '')}>
                      {copyIcon('policy')}
                      {copyLabel('policy', guide.copyableLabel ?? '复制权限策略')}
                    </button>
                  )}
                  {guide.aiPromptText && (
                    <button type="button" className="action-button channel-guide-button"
                      onClick={() => void copyGuideText('prompt', guide.aiPromptText ?? '')}>
                      {copyIcon('prompt')}
                      {copyLabel('prompt', guide.aiPromptLabel ?? '复制 AI 引导提示词')}
                    </button>
                  )}
                </div>
              )}
              {linkError && <p className="channel-guide-hint" role="status">{linkError}</p>}
            </div>
          </details>
        )}
        {formError && <p className="channel-form-error" role="alert">{formError}</p>}
        {leaveNotice && (
          <p className="channel-form-notice" role="alert">
            {saving ? '正在保存账号，请稍候。' : '有尚未保存的更改，请先保存或取消。'}
          </p>
        )}
        <div className="channel-form-actions">
          <button type="button" className="action-button" disabled={saving} onClick={() => closeForm()}>取消</button>
          <button type="submit" className="action-button primary-action" disabled={saving}>
            {saving && <LoaderCircle size={13} className="motion-safe:animate-spin" aria-hidden="true" />}
            {saving ? (localDefinition ? '正在保存…' : '正在验证…') : (localDefinition ? '保存' : '保存并验证')}
          </button>
        </div>
      </form>
    )
  }

  /* ---------------------------------- SPEC 026 §4: 管理渠道 ---------------------------------- */

  async function checkRegistry() {
    if (!registry || checking) return
    setChecking(true)
    setRegistryNote('')
    try {
      const next = await registry.checkUpdates()
      setRegistryNote(next ? (registryResultText(next.registry) ?? '') : '暂时无法检查更新，仍可使用已安装的渠道')
    } catch {
      setRegistryNote('暂时无法检查更新，仍可使用已安装的渠道')
    } finally {
      setChecking(false)
    }
  }

  async function startLocalImport() {
    if (!registry || importBusy) return
    setImportBusy(true)
    setActionError('')
    try {
      const preview = await registry.previewImport()
      if (preview) setImportPreview(preview)
    } catch {
      setActionError('无法读取该文件，请确认它是本地规则 JSON。')
    } finally {
      setImportBusy(false)
    }
  }

  async function confirmLocalImport() {
    if (!registry || !importPreview || importBusy) return
    setImportBusy(true)
    setActionError('')
    try {
      await registry.confirmImport({ token: importPreview.token })
      setImportPreview(null)
    } catch {
      setActionError('导入失败，请重新选择文件。')
    } finally {
      setImportBusy(false)
    }
  }

  async function installEntry(entry: CatalogEntry) {
    if (!registry || installing) return
    setInstalling(true)
    setActionError('')
    setInstallNotice('')
    try {
      // Exactly the version, digest and permission the dialog showed and the user confirmed.
      await registry.install({
        channelId: entry.id,
        expectedSha256: entry.sha256,
        expectedGrantFingerprint: entry.grantFingerprint
      })
      setInstallTarget(null)
    } catch (error) {
      if (isRegistryEntryChanged(error)) {
        // SPEC 026 §3.2 — the catalog moved on. Re-lock the refreshed row and require a
        // second confirmation: the first click never installs something it did not show.
        const refreshed = await registry.reload()
        if (!refreshed) {
          setInstallTarget(null)
          setActionError('暂时无法获取最新渠道信息，请稍后重试。')
          return
        }
        const next = (refreshed.catalog ?? []).find((candidate) => candidate.id === entry.id)
        if (!next) {
          // The entry is gone: never fall through to installing the old snapshot.
          setInstallTarget(null)
          setActionError('该渠道已不在规则库中，无法安装。')
          return
        }
        setInstallTarget(lockCatalogEntry(next))
        setInstallNotice('渠道版本或权限已更新，请重新确认')
        return
      }
      setActionError('安装失败，请稍后重试。')
    } finally {
      setInstalling(false)
    }
  }

  async function uninstallRecord(channelId: string) {
    if (!registry || uninstallingId) return
    setUninstallingId(channelId)
    setActionError('')
    try {
      await registry.uninstall({ channelId })
    } catch (error) {
      setActionError(uninstallErrorText(error))
    } finally {
      setUninstallingId(null)
    }
  }

  function renderManage(activeReport: ChannelsReport) {
    const catalog: CatalogEntry[] = activeReport.catalog ?? []
    const installed = activeReport.installed ?? []
    const catalogById = new Map(catalog.map((entry) => [entry.id, entry]))
    const installedIdSet = new Set([
      ...installed.map((record) => record.id),
      // An installed channel without a catalog row (a local import) still never offers 安装.
      ...activeReport.installedChannelIds
    ])
    const definitionById = new Map(definitions.map((definition) => [definition.id, definition]))
    const rows: CatalogRowView[] = [
      ...installed.map((record) => ({
        id: record.id,
        name: record.name,
        version: record.version,
        source: record.source,
        installed: true,
        statusText: installedStatusText(record),
        installable: false,
        entryStatus: catalogById.get(record.id)?.status,
        entry: catalogById.get(record.id) ?? null
      })),
      ...catalog.filter((entry) => !installedIdSet.has(entry.id)).map((entry) => ({
        id: entry.id,
        name: entry.name,
        version: entry.version,
        source: entry.source,
        installed: false,
        statusText: catalogStatusText(entry),
        installable: entry.status === 'available',
        entryStatus: entry.status,
        entry
      }))
    ]
    // The dialog renders this snapshot, never the live catalog row.
    const target = installTarget
    const targetDefinition = target ? definitionById.get(target.id) ?? null : null
    const permission = target ? channelPermissionSummary(target, targetDefinition) : null
    const preview = importPreview

    return (
      <div className="channels-manage">
        <div className="channels-manage-head">
          {hostManaged ? (
            <p className="channels-manage-status">{channelCheckText(activeReport.registry?.lastCheckedAt)}</p>
          ) : (
            <div className="channels-manage-title">
              <button type="button" className="action-button channels-back" disabled={busyWrite}
                onClick={() => showView('accounts')}>
                <ArrowLeft size={13} aria-hidden="true" />返回
              </button>
              <strong>管理渠道</strong>
            </div>
          )}
          <div className="channels-manage-actions">
            <button type="button" className="action-button" disabled={importBusy || installing}
              onClick={() => void startLocalImport()}>
              <Download size={13} aria-hidden="true" />导入本地规则
            </button>
            <button type="button" className="action-button" disabled={checking || installing}
              onClick={() => void checkRegistry()}>
              {checking
                ? <LoaderCircle size={13} className="motion-safe:animate-spin" aria-hidden="true" />
                : <RefreshCw size={13} aria-hidden="true" />}
              {checking ? '正在检查…' : '检查更新'}
            </button>
          </div>
        </div>
        {!hostManaged && (
          <p className="channels-manage-status">{channelCheckText(activeReport.registry?.lastCheckedAt)}</p>
        )}
        {registryNote && <p className="channels-manage-note" role="status">{registryNote}</p>}

        <ul className="channel-catalog">
          {rows.map((row) => (
            <li key={row.id} className="channel-catalog-row" data-installed={row.installed ? 'true' : undefined}
              data-status={row.entryStatus}>
              <ChannelMark definition={definitionById.has(row.id)
                ? channelMarkDefinition(definitionById.get(row.id)!)
                : unknownChannelMark} size={22} />
              <div className="channel-catalog-ident">
                <span className="channel-catalog-name">{row.name}</span>
                <span className="channel-catalog-meta">
                  <span className="channel-catalog-version">v{row.version}</span>
                  {/* SPEC 028 §2.2 — a local rule never updates itself; say so on hover. */}
                  <span className="channel-catalog-source" data-source={row.source}
                    title={row.source === 'local' ? '本地规则不会自动更新，需重新导入新版规则文件。' : undefined}>
                    {channelSourceLabel(row.source)}
                  </span>
                </span>
                {row.statusText && <span className="channel-catalog-status">{row.statusText}</span>}
              </div>
              <div className="channel-catalog-actions">
                {row.installed ? (
                  <button type="button" className="channel-catalog-uninstall" disabled={uninstallingId !== null || installing}
                    onClick={() => void uninstallRecord(row.id)}>卸载</button>
                ) : row.installable && row.entry ? (
                  <button type="button" className="action-button primary-action" disabled={installing}
                    onClick={() => {
                      setInstallNotice('')
                      // Lock what the dialog will show and the two values it will submit.
                      setInstallTarget(lockCatalogEntry(row.entry!))
                    }}>安装</button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>

        {target && (
          <section className="channel-dialog" role="dialog" aria-label={`安装 ${target.name}`}>
            <div className="channel-dialog-head">
              <ChannelMark definition={targetDefinition
                ? channelMarkDefinition(targetDefinition)
                : unknownChannelMark} size={20} />
              <strong>安装「{target.name}」</strong>
            </div>
            <dl className="channel-dialog-meta">
              <div><dt>来源</dt><dd>{channelSourceLabel(target.source)}</dd></div>
              <div><dt>版本</dt><dd>v{target.version}</dd></div>
              {permission && (
                <>
                  <div><dt>请求地址</dt><dd><code>{permission.url}</code></dd></div>
                  <div><dt>凭据字段</dt><dd>{permission.credentialKeys.join('、')}</dd></div>
                </>
              )}
            </dl>
            {target.status !== 'available' && (
              <p className="channel-dialog-line">{catalogStatusText(target) ?? '该渠道暂不可安装'}</p>
            )}
            {installNotice && <p className="channel-dialog-notice" role="alert">{installNotice}</p>}
            <div className="channel-form-actions">
              <button type="button" className="action-button" disabled={installing}
                onClick={() => { setInstallTarget(null); setInstallNotice('') }}>取消</button>
              <button type="button" className="action-button primary-action"
                disabled={installing || target.status !== 'available'}
                onClick={() => void installEntry(target)}>
                {installing && <LoaderCircle size={13} className="motion-safe:animate-spin" aria-hidden="true" />}
                确认安装
              </button>
            </div>
          </section>
        )}

        {preview && (
          <section className="channel-dialog" role="dialog" aria-label="本地规则导入">
            <div className="channel-dialog-head">
              <strong>{preview.mode === 'upgrade'
                ? `升级「${preview.definition.name}」`
                : `安装「${preview.definition.name}」`}</strong>
            </div>
            {preview.mode === 'upgrade' ? (
              <p className="channel-dialog-line">
                {preview.previousVersion ?? '—'} → {preview.definition.version}
              </p>
            ) : (
              <p className="channel-dialog-line">版本 v{preview.definition.version}</p>
            )}
            <p className="channel-dialog-line">
              {preview.mode === 'already_installed'
                ? '该版本已安装'
                : preview.mode === 'upgrade'
                  ? '将保留现有账号并按新价格表重新计算当前窗口余额'
                  : '仅读取本机 OpenCode 用量，不联网'}
            </p>
            <div className="channel-form-actions">
              {preview.mode === 'already_installed' ? (
                <button type="button" className="action-button" onClick={() => setImportPreview(null)}>关闭</button>
              ) : (
                <>
                  <button type="button" className="action-button" disabled={importBusy}
                    onClick={() => setImportPreview(null)}>取消</button>
                  <button type="button" className="action-button primary-action" disabled={importBusy}
                    onClick={() => void confirmLocalImport()}>
                    {importBusy && <LoaderCircle size={13} className="motion-safe:animate-spin" aria-hidden="true" />}
                    {preview.mode === 'upgrade' ? '确认升级' : '确认安装'}
                  </button>
                </>
              )}
            </div>
          </section>
        )}
      </div>
    )
  }

  if (!report) return <p className="channels-loading" role="status">正在读取外部渠道…</p>

  if (managingView && registry) {
    return <div className="channels-page" aria-busy={busyWrite}>
      {actionError && <p className="channels-alert" role="alert">{actionError}</p>}
      {renderManage(report)}
    </div>
  }

  return (
    <div className="channels-page" aria-busy={saving}>
      {actionError && <p className="channels-alert" role="alert">{actionError}</p>}
      {registry && (
        <div className="channels-viewbar">
          <button type="button" className="action-button channels-manage"
            onClick={() => { if (canLeaveForm()) showView('manage') }}>
            管理渠道
          </button>
        </div>
      )}
      {groups.length === 0 && <p className="channels-loading">尚未安装可用的外部渠道。</p>}
      {groups.map((definition: AnyChannelDefinition) => {
        const instances = states.filter((state: ChannelState) => state.channelId === definition.id)
        const adding = Boolean(activeEditing && activeEditing.channelId === definition.id && !activeEditing.instanceId)
        const headingId = `${formId}-heading-${definition.id}`
        const local = isLocalChannelDefinition(definition)
        // SPEC 028 §2.4 — a local ledger bucket holds exactly one account, so the button
        // is absent instead of disabled once that account exists.
        const showAdd = !(local && instances.length > 0)
        return (
          <section key={definition.id} className="channels-group" aria-labelledby={headingId}>
            <header className="channels-group-head">
              <ChannelMark definition={channelMarkDefinition(definition)} size={26} />
              <div className="channels-group-ident">
                <strong id={headingId}>{definition.name}</strong>
                <span>{instances.length > 0 ? `${instances.length} 个账号 · ` : ''}{refreshLabel(definition.refreshIntervalSec)}</span>
              </div>
              {showAdd && (
                <button type="button" className="action-button channels-add" disabled={saving}
                  ref={(node) => {
                    if (node) addButtons.current.set(definition.id, node)
                    else addButtons.current.delete(definition.id)
                  }}
                  onClick={(event) => openForm(definition, null, event.currentTarget)}>
                  <Plus size={13} aria-hidden="true" />
                  添加账号
                </button>
              )}
            </header>
            {adding && renderForm(definition)}
            {instances.length === 0 && !adding &&
              <p className="channel-empty">尚未添加账号。添加后可在「账号」页查看余额。</p>}
            {instances.length > 0 && (
              <ul className="channel-list">
                {instances.map((state: ChannelState) => (
                  <Fragment key={state.instanceId}>
                    <ChannelRow state={state}
                      expanded={activeEditing?.instanceId === state.instanceId}
                      busy={pendingIds.has(state.instanceId) || removingId === state.instanceId || saving}
                      estimated={channelMetricEstimated(state.metric)}
                      onEdit={(trigger) => openForm(definition, state, trigger)}
                      onToggle={(enabled) => void updateInstance(state.instanceId, { enabled })}
                      onPin={(pinToTray) => void updateInstance(state.instanceId, { pinToTray })}
                      onRemove={() => removeInstance(state.instanceId)}
                      onRemoved={() => focusAddButton(definition.id)} />
                    {activeEditing?.instanceId === state.instanceId &&
                      <li className="channel-form-slot">{renderForm(definition)}</li>}
                  </Fragment>
                ))}
              </ul>
            )}
          </section>
        )
      })}
    </div>
  )
}
