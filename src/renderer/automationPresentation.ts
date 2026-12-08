import type { AutomationHistoryEntry, CodexLeadMinutes, PendingAutoRedeem, WakeupProvider } from '../shared/automationTypes'

export const wakeupProviders = ['antigravity', 'codex'] as const satisfies readonly WakeupProvider[]

export const codexLeadOptions: readonly { value: CodexLeadMinutes; label: string }[] = [
  { value: 0, label: '无' },
  { value: 30, label: '30 分钟' },
  { value: 60, label: '1 小时' },
  { value: 180, label: '3 小时' },
  { value: 300, label: '5 小时' },
  { value: 1440, label: '1 天' }
]

const pad = (value: number) => String(value).padStart(2, '0')

function asDate(value: string): Date | null {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

/** `HH:mm`, in the user's local time. */
export function automationClock(value: string): string {
  const date = asDate(value)
  return date ? `${pad(date.getHours())}:${pad(date.getMinutes())}` : ''
}

/** Time left until a reset credit expires, e.g. `剩余 2小时58分钟`. */
export function automationCountdown(expiresAt: string, now: number): string {
  const expiry = Date.parse(expiresAt)
  if (!Number.isFinite(expiry)) return ''
  const remaining = expiry - now
  if (remaining <= 0) return '即将到期'
  const minutes = Math.ceil(remaining / 60_000)
  if (minutes < 60) return `剩余 ${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  const restMinutes = minutes % 60
  if (hours < 24) return restMinutes ? `剩余 ${hours}小时${restMinutes}分钟` : `剩余 ${hours}小时`
  const days = Math.floor(hours / 24)
  const restHours = hours % 24
  return restHours ? `剩余 ${days}天${restHours}小时` : `剩余 ${days}天`
}

export function automationPendingKey(credit: Pick<PendingAutoRedeem, 'accountKey' | 'creditId'>): string {
  return `${credit.accountKey}:${credit.creditId}`
}

type HistoryStatus = AutomationHistoryEntry['outcome'] | 'reminded'

const outcomeLabels: Record<HistoryStatus, string> = {
  ok: '成功',
  reminded: '已提醒',
  skipped: '已跳过',
  cancelled: '已取消',
  failed: '失败'
}

export function automationHistoryStatus({ kind, outcome }: Pick<AutomationHistoryEntry, 'kind' | 'outcome'>): HistoryStatus {
  return kind === 'codex_credit_remind' && outcome === 'ok' ? 'reminded' : outcome
}

export function automationOutcomeLabel(outcome: HistoryStatus): string {
  return outcomeLabels[outcome]
}

/** The three toolbar filters; `成功` and `失败` map straight onto the stored outcome. */
export type AutomationHistoryFilter = 'all' | 'ok' | 'failed'

export const automationHistoryFilters: readonly { value: AutomationHistoryFilter; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'ok', label: '成功' },
  { value: 'failed', label: '失败' }
]

/** A failed clear-confirm reverts on its own after this long without a click. */
export const AUTOMATION_CLEAR_CONFIRM_MS = 4_000

export function automationHistoryMatches({ outcome }: Pick<AutomationHistoryEntry, 'outcome'>,
  filter: AutomationHistoryFilter): boolean {
  // `成功` includes a reminder that went out, because a delivered reminder is stored as `ok`.
  return filter === 'all' || outcome === filter
}

/** Toolbar action filter; icons distinguish Codex vs Antigravity entries. */
export type AutomationHistoryActionFilter =
  | 'all'
  | 'codex-redeem'
  | 'codex-weekly'
  | 'antigravity-gemini'
  | 'antigravity-claude-gpt'

export interface AutomationHistoryActionOption {
  value: AutomationHistoryActionFilter
  label: string
  provider?: WakeupProvider
}

export const automationHistoryActionOptions: readonly AutomationHistoryActionOption[] = [
  { value: 'all', label: '全部动作' },
  { value: 'codex-redeem', label: '自动重置', provider: 'codex' },
  { value: 'codex-weekly', label: 'Weekly', provider: 'codex' },
  { value: 'antigravity-gemini', label: 'Gemini · Weekly', provider: 'antigravity' },
  { value: 'antigravity-claude-gpt', label: 'Claude & GPT · Weekly', provider: 'antigravity' }
]

export function automationHistoryMatchesAction(
  entry: Pick<AutomationHistoryEntry, 'kind' | 'provider' | 'windowLabel'>,
  action: AutomationHistoryActionFilter
): boolean {
  if (action === 'all') return true
  if (action === 'codex-redeem') return entry.kind !== 'wakeup'
  if (entry.kind !== 'wakeup') return false
  if (action === 'codex-weekly') return entry.provider === 'codex'
  const label = entry.windowLabel?.trim() ?? ''
  if (action === 'antigravity-gemini') return entry.provider === 'antigravity' && label.startsWith('Gemini')
  return entry.provider === 'antigravity' && label.startsWith('Claude & GPT')
}

/** The short window/kind label each row leads with. */
export function automationHistoryTitle(entry: AutomationHistoryEntry): string {
  const label = entry.windowLabel?.trim()
  if (label) return label
  return entry.kind === 'wakeup' ? 'Weekly' : '自动重置'
}

/** `动作` in the expanded detail. */
export function automationHistoryAction(entry: AutomationHistoryEntry): string {
  if (entry.kind === 'wakeup') return entry.trigger === 'retry' ? '自动唤醒 · 重试' : '自动唤醒'
  if (entry.kind === 'codex_credit_remind') return '到期提醒'
  if (entry.kind === 'codex_credit_cancel') return '取消自动重置'
  return '自动重置'
}

/** Spelled-out run time for the expanded detail: `18.4 秒`. */
export function automationDurationDetail(ms: number | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return ''
  return `${(Math.round(ms) / 1_000).toFixed(1).replace(/\.0$/, '')} 秒`
}

/** `说明`: the readable note, with the failure countdown folded into it. */
export function automationHistoryNote(entry: AutomationHistoryEntry): string {
  const detail = entry.detail?.trim() ?? ''
  const retryAt = entry.nextRetryAt ? automationClock(entry.nextRetryAt) : ''
  if (entry.outcome !== 'failed' || !retryAt) return detail
  const failures = entry.failureCount ?? 0
  if (failures >= 2) {
    return detail
      ? `${detail}（连续失败 ${failures} 次，${retryAt} 后恢复）`
      : `连续失败 ${failures} 次，${retryAt} 后恢复`
  }
  return detail ? `${detail}，${retryAt} 自动重试` : `${retryAt} 自动重试`
}

/** `YYYY-MM-DD HH:mm:ss`, in the user's local time. */
export function automationHistoryTimestamp(value: string): string {
  const date = asDate(value)
  if (!date) return ''
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

export interface AutomationHistoryGroup {
  /** Local calendar day (`YYYY-MM-DD`), or `''` for a timestamp that does not parse. */
  key: string
  label: string
  entries: AutomationHistoryEntry[]
}

function localDayKey(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function dayLabel(day: Date, now: Date): string {
  const today = localDayKey(now)
  if (localDayKey(day) === today) return '今天'
  if (localDayKey(day) === localDayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))) return '昨天'
  const monthDay = `${pad(day.getMonth() + 1)}-${pad(day.getDate())}`
  return day.getFullYear() === now.getFullYear() ? monthDay : `${day.getFullYear()}-${monthDay}`
}

/**
 * Splits history into local-calendar-day sections, newest day first. Entries keep
 * their incoming (newest-first) order inside a section.
 */
export function automationHistoryGroups(entries: readonly AutomationHistoryEntry[], now = Date.now()): AutomationHistoryGroup[] {
  const reference = new Date(now)
  const groups = new Map<string, AutomationHistoryGroup>()
  for (const entry of entries) {
    const date = asDate(entry.timestamp)
    const key = date ? localDayKey(date) : ''
    let group = groups.get(key)
    if (!group) {
      group = { key, label: date ? dayLabel(date, reference) : '', entries: [] }
      groups.set(key, group)
    }
    group.entries.push(entry)
  }
  return [...groups.values()].sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0))
}
