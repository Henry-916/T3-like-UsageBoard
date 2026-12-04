import type { AutomationHistoryEntry, CodexLeadMinutes, PendingAutoRedeem, WakeupProvider } from '../shared/automationTypes'

export const wakeupProviders = ['antigravity', 'codex', 'claude'] as const satisfies readonly WakeupProvider[]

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

/** `MM-DD HH:mm`, in the user's local time. */
export function automationStamp(value: string): string {
  const date = asDate(value)
  return date ? `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}` : ''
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

export function automationActionLabel(kind: AutomationHistoryEntry['kind']): string {
  return kind === 'wakeup' ? '自动唤醒' : '自动重置'
}

export function automationHistoryStatus({ kind, outcome }: Pick<AutomationHistoryEntry, 'kind' | 'outcome'>): HistoryStatus {
  return kind === 'codex_credit_remind' && outcome === 'ok' ? 'reminded' : outcome
}

export function automationOutcomeLabel(outcome: HistoryStatus): string {
  return outcomeLabels[outcome]
}
