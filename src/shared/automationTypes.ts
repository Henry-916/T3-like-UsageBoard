import { z } from 'zod'
import type { UsageProviderKind } from './types'

export const wakeupProviderSchema = z.enum(['antigravity', 'codex'])
export type WakeupProvider = z.infer<typeof wakeupProviderSchema>

export const codexLeadMinutesSchema = z.union([
  z.literal(30), z.literal(60), z.literal(180), z.literal(300), z.literal(1440),
  /** SPEC-015 §4.4: `0` disables the reminder; the ticket is redeemed silently five minutes before expiry. */
  z.literal(0)
])
export type CodexLeadMinutes = z.infer<typeof codexLeadMinutesSchema>

const providers = { antigravity: false, codex: false }
const excludedAccountIds = z.array(z.string().trim().min(1)).default([])

export const automationSettingsSchema = z.object({
  resetWakeup: z.object({
    providers: z.object({
      antigravity: z.boolean().default(false),
      codex: z.boolean().default(false)
    }).default(providers),
    excludedAccountIds
  }).default({ providers, excludedAccountIds: [] }),
  codexAutoRedeem: z.object({
    enabled: z.boolean().default(false),
    leadMinutes: codexLeadMinutesSchema.default(180),
    excludedAccountIds
  }).default({ enabled: false, leadMinutes: 180, excludedAccountIds: [] })
})
export type AutomationSettings = z.infer<typeof automationSettingsSchema>

const creditKeyPart = z.string().trim().min(1).max(512)
export const cancelAutoRedeemSchema = z.strictObject({ accountKey: creditKeyPart, creditId: creditKeyPart })

export interface PendingAutoRedeem {
  accountId: string
  accountKey: string
  displayName: string
  creditId: string
  expiresAt: string
  autoRedeemAt: string
}

export interface PersistedCreditState extends Omit<PendingAutoRedeem, 'accountKey'> {
  status: 'reminded' | 'cancelled' | 'redeemed' | 'skipped' | 'failed'
  updatedAt: number
  detail?: string
}

export type AutomationHistoryTrigger = 'transition' | 'retry' | 'scheduled' | 'user'

export interface AutomationHistoryEntry {
  id: string
  timestamp: string
  kind: 'wakeup' | 'codex_credit_remind' | 'codex_credit_redeem' | 'codex_credit_cancel'
  provider: UsageProviderKind
  displayName: string
  targetLabel: string
  outcome: 'ok' | 'skipped' | 'cancelled' | 'failed'
  detail?: string
  /** 具体目标额度窗口短标签，如 `Gemini · 5h`、`Claude & GPT · 5h`、`5-Hour`、`重置券` */
  windowLabel?: string
  /** 触发方式：首次重置触发 / 自动重试 / 定时到期 / 用户手动取消 */
  trigger?: AutomationHistoryTrigger
  /** 本次实际选用的模型名称（仅自动唤醒记录） */
  model?: string
  /** 本次执行耗时（毫秒） */
  durationMs?: number
  /** 失败后的下次自动重试或冷却恢复时间（ISO 8601） */
  nextRetryAt?: string
  /** 当前周期累计失败次数（仅失败记录） */
  failureCount?: number
}

export interface AutomationSnapshot {
  settings: AutomationSettings
  pendingCredits: PendingAutoRedeem[]
  history: AutomationHistoryEntry[]
}

/**
 * SPEC 020 §4.1.3 locked wakeup failure wording. Both the service (live writes) and the state
 * store (persisted projection) read this one map so they can never drift apart.
 */
export const WAKEUP_FAILURE_SUMMARIES = {
  models_timeout: '获取模型列表超时',
  send_timeout: '发送消息超时',
  timeout: '发送消息超时',
  auth_expired: '登录已失效',
  cli_not_found: '未找到命令行工具',
  no_model: '未找到可用模型',
  no_account: '未找到对应账号',
  unsafe_path: '命令行路径异常',
  cancelled: '操作已取消',
  spawn_error: '启动命令行失败',
  cli_error: '命令行执行失败'
} as const

export const WAKEUP_FAILURE_FALLBACK = '自动唤醒失败'
export const CREDIT_FAILURE_FALLBACK = '自动重置失败'

export const CREDIT_FAILURE_SUMMARIES = {
  auth_expired: '登录已失效',
  timeout: '发送请求超时'
} as const

/** Exact, user-visible history detail phrases for the activity list (SPEC 020 §4.1.3). */
export const AUTOMATION_HISTORY_DETAILS = {
  reminderCreated: '已发送到期提醒',
  reminderSkipped: '剩余时间不足，已跳过',
  creditSkippedNoTime: '剩余时间不足，已跳过',
  creditSkippedEnough: '额度充足，已跳过',
  creditSkippedUnavailable: '重置券已不可用',
  creditRedeemed: '已重置额度',
  creditAlreadyRedeemed: '已确认使用',
  creditCancelled: '已取消本次使用',
  creditInterrupted: '上次核销异常中断'
} as const

/** Old executor summaries still present in persisted state: migrate, never display verbatim. */
export const LEGACY_WAKEUP_FAILURE_REASONS: Record<string, string> = {
  expired: 'auth_expired',
  login_expired: 'auth_expired',
  login: 'auth_expired',
  cli_missing: 'cli_not_found',
  not_installed: 'cli_not_found',
  credential_missing: 'no_account',
  no_credential: 'no_account',
  failed: 'cli_error'
}

/** Resolve a wakeup reason (typed or legacy) to one locked summary. */
export function wakeupFailureSummary(code: string): string {
  const key = code.trim().toLowerCase()
  // The alias maps are plain objects: never trust inherited keys such as `__proto__`.
  const normalized = Object.hasOwn(LEGACY_WAKEUP_FAILURE_REASONS, key)
    ? LEGACY_WAKEUP_FAILURE_REASONS[key]
    : key
  return Object.hasOwn(WAKEUP_FAILURE_SUMMARIES, normalized)
    ? (WAKEUP_FAILURE_SUMMARIES as Record<string, string>)[normalized]
    : WAKEUP_FAILURE_FALLBACK
}

/** Old credit details seen on disk: mapped to the current locked phrases. */
export const LEGACY_CREDIT_DETAILS: Record<string, string> = {
  '剩余时间不足，已安全跳过': AUTOMATION_HISTORY_DETAILS.creditSkippedNoTime,
  '重置券已过期': AUTOMATION_HISTORY_DETAILS.creditSkippedUnavailable,
  '重置券已变化': AUTOMATION_HISTORY_DETAILS.creditSkippedUnavailable,
  '已无可用重置券': AUTOMATION_HISTORY_DETAILS.creditSkippedUnavailable,
  '实时复检未发现可重置额度': AUTOMATION_HISTORY_DETAILS.creditSkippedUnavailable,
  '当前无需重置': AUTOMATION_HISTORY_DETAILS.creditSkippedEnough,
  '未配置重置券核销通道': CREDIT_FAILURE_FALLBACK,
  '实时复检失败': CREDIT_FAILURE_FALLBACK,
  '自动使用失败': CREDIT_FAILURE_FALLBACK,
  '自动发消息失败': WAKEUP_FAILURE_FALLBACK,
  '执行超时': WAKEUP_FAILURE_SUMMARIES.timeout,
  '登录已过期': WAKEUP_FAILURE_SUMMARIES.auth_expired,
  '未安装所需的命令行工具': WAKEUP_FAILURE_SUMMARIES.cli_not_found,
  '未找到账号凭据': WAKEUP_FAILURE_SUMMARIES.no_account,
  '账号登录方式暂不支持': WAKEUP_FAILURE_FALLBACK,
  '当前账号不支持自动发消息': WAKEUP_FAILURE_FALLBACK,
  '请求受限，请稍后重试': WAKEUP_FAILURE_FALLBACK,
  '执行失败': WAKEUP_FAILURE_SUMMARIES.cli_error
}

const CREDIT_REMAINING = /^已重置额度，剩余 (\d{1,4}) 张$/

/** Bounded variant allowed on a successful redemption record. */
export function isCreditRemainingDetail(detail: string): boolean {
  return CREDIT_REMAINING.test(detail)
}