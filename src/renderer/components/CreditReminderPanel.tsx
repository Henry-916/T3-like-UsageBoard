import { X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { PendingAutoRedeem } from '../../shared/automationTypes'
import { automationClock, automationCountdown, automationPendingKey } from '../automationPresentation'
import { useAutomationSnapshot } from '../hooks/useAutomationData'
import { ProviderMark } from './ProviderMark'
import '../styles/credit-reminder.css'

export function CreditReminderView({ credits, now, loading, cancelling, dismissing, error, onCancel, onDismiss }: {
  credits: readonly PendingAutoRedeem[]
  now: number
  loading: boolean
  /** `${accountKey}:${creditId}` currently being cancelled. */
  cancelling: string
  dismissing: boolean
  error: string
  onCancel: (credit: PendingAutoRedeem) => void
  onDismiss: () => void
}) {
  return (
    <section className="credit-reminder" role="dialog" aria-label="Codex 重置券提醒">
      <header className="credit-reminder-header">
        <h1><ProviderMark provider="codex" className="size-4" />Codex 重置券即将过期</h1>
        <button type="button" className="credit-reminder-close" title="暂时关闭（不取消自动使用）"
          aria-label="暂时关闭（不取消自动使用）" disabled={dismissing} onClick={onDismiss}>
          <X size={14} aria-hidden="true" />
        </button>
      </header>
      {loading ? <p className="credit-reminder-empty" role="status">正在读取提醒…</p>
        : credits.length === 0 ? <p className="credit-reminder-empty">暂无待处理的 Codex 重置券。</p>
          : (
            <ul className="credit-reminder-list">
              {credits.map((credit) => {
                const key = automationPendingKey(credit)
                const pending = cancelling === key
                const standardSchedule = Date.parse(credit.expiresAt) - Date.parse(credit.autoRedeemAt) === 300_000
                return (
                  <li className="credit-reminder-item" key={key}>
                    <p className="credit-reminder-account" title={credit.displayName}>{credit.displayName}</p>
                    <p className="credit-reminder-meta">
                      <span className="credit-reminder-countdown">{automationCountdown(credit.expiresAt, now)}</span>
                      <span className="credit-reminder-auto">
                         将于 {automationClock(credit.autoRedeemAt)} 自动使用{standardSchedule && '（到期前 5 分钟）'}
                      </span>
                    </p>
                    <button type="button" className="credit-reminder-cancel" disabled={pending || dismissing}
                      aria-busy={pending} aria-label={`取消本次 ${credit.displayName} 的重置券自动使用`}
                      onClick={() => onCancel(credit)}>
                      {pending ? '正在取消…' : '取消本次'}
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
      {error && <p className="credit-reminder-error" role="alert">{error}</p>}
    </section>
  )
}

export function CreditReminderPanel() {
  const { snapshot, failed, getRevision, applyResponse } = useAutomationSnapshot()
  const [now, setNow] = useState(() => Date.now())
  const [cancelling, setCancelling] = useState('')
  const [dismissing, setDismissing] = useState(false)
  const [error, setError] = useState('')
  const shell = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const tick = () => setNow(Date.now())
    const timer = window.setInterval(tick, 15_000)
    window.addEventListener('focus', tick)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', tick)
    }
  }, [])

  useEffect(() => {
    const node = shell.current
    if (!node) return
    let lastHeight = 0
    const resize = () => {
      const height = Math.ceil(node.getBoundingClientRect().height)
      if (height <= 0 || height === lastHeight) return
      lastHeight = height
      void window.usageApi.reminderResize(height).catch(() => undefined)
    }
    const observer = new ResizeObserver(resize)
    observer.observe(node)
    resize()
    return () => observer.disconnect()
  }, [snapshot])

  async function cancel(credit: PendingAutoRedeem) {
    const key = automationPendingKey(credit)
    if (cancelling) return
    setCancelling(key)
    setError('')
    const revision = getRevision()
    try {
      applyResponse(await window.usageApi.cancelAutoRedeem({ accountKey: credit.accountKey, creditId: credit.creditId }), revision)
    } catch {
      setError('取消失败，请稍后重试。')
    } finally {
      setCancelling('')
    }
  }

  async function dismiss() {
    if (dismissing) return
    setDismissing(true)
    setError('')
    try {
      await window.usageApi.dismissCreditReminder()
    } catch {
      setError('无法关闭提醒，请稍后重试。')
    } finally {
      setDismissing(false)
    }
  }

  return (
    <div ref={shell} className="credit-reminder-shell">
      <CreditReminderView credits={snapshot?.pendingCredits ?? []} now={now} loading={!snapshot && !failed}
        cancelling={cancelling} dismissing={dismissing}
        error={error || (failed ? '无法读取提醒，请稍后重试。' : '')}
        onCancel={(credit) => void cancel(credit)} onDismiss={() => void dismiss()} />
    </div>
  )
}
