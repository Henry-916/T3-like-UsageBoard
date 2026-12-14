import { Check, Copy, Eye, EyeOff, LoaderCircle, Plus, Trash2 } from 'lucide-react'
import {
  Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState,
  type FormEvent, type Ref
} from 'react'
import type { ChannelDefinition, ChannelsReport } from '../../shared/channelTypes'
import { channelAccountName, channelUpdatedText } from '../channelPresentation'
import { useChannelsData } from '../hooks/useChannelsData'
import { ChannelMark } from './ChannelMark'

/** The settings host leaves this page only when no edit is unsaved or verifying. */
export type ExternalChannelsPanelGuard = { prepareLeave: () => Promise<boolean> }

type ChannelState = ChannelsReport['states'][number]
type Tone = 'quiet' | 'warning'

type Editing = { channelId: string; instanceId?: string; initialName: string }
type Draft = { displayName: string; credentials: Record<string, string> }

/**
 * Every message shown here is local copy. Upstream text never reaches the
 * renderer, and a raw IPC error is only used to pick one of these labels.
 */
const issueLabels: Record<string, string> = {
  auth_failed: '凭据无效或已失效',
  permission_denied: '凭据权限不足',
  rate_limited: '请求过于频繁，稍后自动重试',
  service_unavailable: '渠道服务暂时不可用',
  invalid_data: '渠道返回的数据无法识别',
  network_error: '网络连接失败',
  decrypt_failed: '无法解密已保存的凭据',
  policy_denied: '请求未通过安全校验',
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
  if (issue) return { tone: 'warning', text: issueLabel(issue.code) }
  const at = channelUpdatedText(state.lastSuccessAt)
  if (state.stale) return { tone: 'warning', text: at ? `余额可能已过期 · ${at}` : '余额可能已过期' }
  return at ? { tone: 'quiet', text: at } : { tone: 'quiet', text: '等待首次刷新' }
}

function ChannelRow({ state, expanded, busy, onEdit, onToggle, onPin, onRemove, onRemoved }: {
  state: ChannelState
  expanded: boolean
  busy: boolean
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

export function ExternalChannelsPanel({ guardRef, onLockedChange }: {
  guardRef?: Ref<ExternalChannelsPanelGuard>
  onLockedChange?: (locked: boolean) => void
}) {
  const { report } = useChannelsData()
  const [editing, setEditing] = useState<Editing | null>(null)
  const [draft, setDraft] = useState<Draft>({ displayName: '', credentials: {} })
  const [revealed, setRevealed] = useState<Record<string, boolean>>({})
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState('')
  const [actionError, setActionError] = useState('')
  const [leaveNotice, setLeaveNotice] = useState(false)
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const [guideOpen, setGuideOpen] = useState(false)
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set())
  const [removingId, setRemovingId] = useState<string | null>(null)
  const formId = useId()
  const nameField = useRef<HTMLInputElement>(null)
  const credentialFields = useRef(new Map<string, HTMLInputElement>())
  const addButtons = useRef(new Map<string, HTMLButtonElement>())
  const formTrigger = useRef<HTMLButtonElement | null>(null)
  const copyTimer = useRef<number | null>(null)

  const definitions: ChannelDefinition[] = report?.definitions ?? []
  const installedIds: string[] = report?.installedChannelIds ?? []
  const groups = installedIds
    .map((id) => definitions.find((definition) => definition.id === id))
    .filter((definition): definition is ChannelDefinition => Boolean(definition))
  const states: ChannelState[] = report?.states ?? []
  // A form whose channel vanished (or that mounts before the first report) is
  // dropped rather than shown against an unknown definition.
  const activeEditing = editing && (report === null ||
    groups.some((group: ChannelDefinition) => group.id === editing.channelId))
    ? editing : null
  const dirty = activeEditing ? isDirty(activeEditing, draft) : false
  const editingKey = activeEditing ? `${activeEditing.channelId}:${activeEditing.instanceId ?? 'new'}` : ''

  const prepareLeave = useCallback(async () => {
    if (saving || dirty) {
      setLeaveNotice(true)
      return false
    }
    return true
  }, [saving, dirty])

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
    onLockedChange?.(saving)
    return () => { onLockedChange?.(false) }
  }, [saving, onLockedChange])

  useLayoutEffect(() => {
    if (!editingKey) return
    nameField.current?.focus()
  }, [editingKey])

  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
  }, [])

  function openForm(definition: ChannelDefinition, instance: ChannelState | null, trigger: HTMLButtonElement | null) {
    const next: Editing = {
      channelId: definition.id,
      instanceId: instance?.instanceId,
      initialName: instance?.displayName ?? ''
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
    setCopyState('idle')
    // SPEC 027 §3.2 — the guide opens for a new form and folds for an existing one;
    // nothing below re-initialises it while this form stays open.
    setGuideOpen(!next.instanceId)
    setEditing(next)
    setDraft({ displayName: next.initialName, credentials: {} })
  }

  function closeForm(restoreFocus = true) {
    const trigger = formTrigger.current
    formTrigger.current = null
    setEditing(null)
    setDraft({ displayName: '', credentials: {} })
    setRevealed({})
    setFormError('')
    setLeaveNotice(false)
    setCopyState('idle')
    setGuideOpen(false)
    if (restoreFocus) trigger?.focus()
  }

  async function copyPolicy(text: string) {
    try {
      await window.usageApi.copyText(text)
      setCopyState('copied')
    } catch {
      setCopyState('failed')
    }
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
    copyTimer.current = window.setTimeout(() => setCopyState('idle'), 2400)
  }

  async function submitForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!activeEditing || saving) return
    const definition = groups.find((group: ChannelDefinition) => group.id === activeEditing.channelId)
    if (!definition) return
    const displayName = draft.displayName.trim()
    if (!displayName) {
      setFormError('请填写账号名称。')
      nameField.current?.focus()
      return
    }
    const credentials: Record<string, string> = {}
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
    setSaving(true)
    setFormError('')
    setLeaveNotice(false)
    setActionError('')
    try {
      await window.usageApi.saveChannelInstance({
        instanceId: activeEditing.instanceId,
        channelId: definition.id,
        displayName,
        credentials
      })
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

  function renderForm(definition: ChannelDefinition) {
    const current = activeEditing
    if (!current) return null
    const adding = !current.instanceId
    const guide = definition.setupGuide
    const fieldId = (key: string) => `${formId}-${key}`
    const copyLabel = copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : guide?.copyableLabel ?? '复制'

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
          {definition.credentials.map((field) => (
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
          ))}
        </div>
        {!adding && <p className="channel-form-note">留空的凭据字段将保留原值。</p>}
        {guide && (
          <details className="channel-guide" open={guideOpen}
            onToggle={(event) => setGuideOpen(event.currentTarget.open)}>
            <summary className="channel-guide-summary">{guide.title}</summary>
            <div className="channel-guide-body">
              {guide.note && <p className="channel-guide-note">{guide.note}</p>}
              {guide.steps.length > 0 && <ol>{guide.steps.map((step) => <li key={step}>{step}</li>)}</ol>}
              {guide.copyableText && (
                <div className="channel-guide-copy">
                  <button type="button" className="action-button channel-guide-button"
                    onClick={() => void copyPolicy(guide.copyableText ?? '')}>
                    {copyState === 'copied' ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                    {copyLabel}
                  </button>
                </div>
              )}
            </div>
          </details>
        )}
        {formError && <p className="channel-form-error" role="alert">{formError}</p>}
        {leaveNotice && (
          <p className="channel-form-notice" role="alert">
            {saving ? '正在连接渠道验证凭据，请稍候。' : '有尚未保存的更改，请先「保存并验证」或「取消」。'}
          </p>
        )}
        <div className="channel-form-actions">
          <button type="button" className="action-button" disabled={saving} onClick={() => closeForm()}>取消</button>
          <button type="submit" className="action-button primary-action" disabled={saving}>
            {saving && <LoaderCircle size={13} className="motion-safe:animate-spin" aria-hidden="true" />}
            {saving ? '正在验证…' : '保存并验证'}
          </button>
        </div>
      </form>
    )
  }

  if (!report) return <p className="channels-loading" role="status">正在读取外部渠道…</p>

  if (groups.length === 0) return <p className="channels-loading">尚未安装可用的外部渠道。</p>

  return (
    <div className="channels-page" aria-busy={saving}>
      {actionError && <p className="channels-alert" role="alert">{actionError}</p>}
      {groups.map((definition: ChannelDefinition) => {
        const instances = states.filter((state: ChannelState) => state.channelId === definition.id)
        const adding = Boolean(activeEditing && activeEditing.channelId === definition.id && !activeEditing.instanceId)
        const headingId = `${formId}-heading-${definition.id}`
        return (
          <section key={definition.id} className="channels-group" aria-labelledby={headingId}>
            <header className="channels-group-head">
              <ChannelMark definition={definition} size={26} />
              <div className="channels-group-ident">
                <strong id={headingId}>{definition.name}</strong>
                <span>{instances.length > 0 ? `${instances.length} 个账号 · ` : ''}{refreshLabel(definition.refreshIntervalSec)}</span>
              </div>
              <button type="button" className="action-button channels-add" disabled={saving}
                ref={(node) => {
                  if (node) addButtons.current.set(definition.id, node)
                  else addButtons.current.delete(definition.id)
                }}
                onClick={(event) => openForm(definition, null, event.currentTarget)}>
                <Plus size={13} aria-hidden="true" />
                添加账号
              </button>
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
