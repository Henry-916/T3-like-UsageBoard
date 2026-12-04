import { z } from 'zod'
import type { UsageProviderKind } from './types'

export const wakeupProviderSchema = z.enum(['antigravity', 'codex', 'claude'])
export type WakeupProvider = z.infer<typeof wakeupProviderSchema>

export const codexLeadMinutesSchema = z.union([
  z.literal(30), z.literal(60), z.literal(180), z.literal(300), z.literal(1440),
  /** SPEC-015 §4.4: `0` disables the reminder; the ticket is redeemed silently five minutes before expiry. */
  z.literal(0)
])
export type CodexLeadMinutes = z.infer<typeof codexLeadMinutesSchema>

const providers = { antigravity: false, codex: false, claude: false }
const excludedAccountIds = z.array(z.string().trim().min(1)).default([])

export const automationSettingsSchema = z.object({
  resetWakeup: z.object({
    providers: z.object({
      antigravity: z.boolean().default(false),
      codex: z.boolean().default(false),
      claude: z.boolean().default(false)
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

export interface AutomationHistoryEntry {
  id: string
  timestamp: string
  kind: 'wakeup' | 'codex_credit_remind' | 'codex_credit_redeem' | 'codex_credit_cancel'
  provider: UsageProviderKind
  displayName: string
  targetLabel: string
  outcome: 'ok' | 'skipped' | 'cancelled' | 'failed'
  detail?: string
}

export interface AutomationSnapshot {
  settings: AutomationSettings
  pendingCredits: PendingAutoRedeem[]
  history: AutomationHistoryEntry[]
}
