import { z } from 'zod'
import { providerSchema } from './types'
import type { UsageProviderKind } from './types'

export const accountProviderOrder = ['codex', 'claude', 'opencode', 'antigravity'] as const

export interface LimitWindow {
  id: string
  kind: 'session' | 'weekly' | 'monthly' | 'other'
  label: string
  usedPercent: number
  resetsAt?: string
  windowDurationMins?: number
  modelIds?: string[]
}

export type LimitFailureReason =
  | 'expired' | 'cli_missing' | 'failed' | 'unsupported_auth_method' | 'statusline_unconfigured' | 'statusline_waiting'

export type LimitsProbeResult = {
  kind: 'ok'
  windows: LimitWindow[]
  fingerprint?: string
  plan?: string
  resetCredits?: number
  resetCreditsExpiresAt?: string
  nextResetCreditId?: string
} | { kind: 'unsupported' } | { kind: 'failed'; reason?: LimitFailureReason }

export interface LimitsProbeContext {
  signal: AbortSignal
  fetch: typeof globalThis.fetch
  readCredential: (path: string) => Promise<unknown>
  /**
   * Compare-and-swap write-back for a managed credential file. Implementations must refuse
   * unsafe paths, verify the on-disk content still matches `expectedRaw`, and never overwrite
   * an externally changed credential.
   */
  updateCredential?: (filePath: string, expectedRaw: string, nextRaw: string) => Promise<boolean>
  reportEmail?: (email: string) => Promise<void>
  manualApiKey?: string
  /**
   * Sandbox disposal only (SPEC 020 §2.4): hand the scheduler a cleanup that must keep this
   * probe's concurrency slot occupied even though the probe already reported a failure — used
   * when plaintext token removal could not be confirmed. The slot is released when it settles.
   */
  retainSlot?: (cleanup: Promise<unknown>) => void
}

export type AccountOrigin = 'native' | 'manual'
export interface LimitAccountReading {
  current?: boolean
  canSwitch?: boolean
  id: string
  provider: UsageProviderKind
  displayName: string
  origin: AccountOrigin
  plan?: string
  windows: LimitWindow[]
  checkedAt: string
  stale: boolean
  resetCredits?: number
  resetCreditsExpiresAt?: string
  nextResetCreditId?: string
  previous?: { checkedAt: string; windows: LimitWindow[] }
}

export interface LimitAccountIssue {
  id: string
  provider: UsageProviderKind
  displayName: string
  origin: AccountOrigin
  reason: LimitFailureReason
  cached: boolean
}

export interface LimitsReport {
  accounts: LimitAccountReading[]
  issues?: LimitAccountIssue[]
  checkedAt: string | null
  refreshing: boolean
}

export interface LimitsRefreshOptions {
  includeInactiveAntigravity?: boolean
  /** Targeted re-check: these accounts are probed even when they are inactive Antigravity. */
  includeAccountIds?: string[]
}

export type ClaudeStatusLineState = 'not_configured' | 'active' | 'overridden'

export interface ClaudeStatusLineStatus {
  state: ClaudeStatusLineState
  configDir: string
  hasUpstream: boolean
  hasSnapshot: boolean
  capturedAt?: string
}

export type ConsumeResetCreditOutcome = 'reset' | 'nothingToReset' | 'noCredit' | 'alreadyRedeemed'

export interface ConsumeResetCreditResult {
  outcome: ConsumeResetCreditOutcome
  report: LimitsReport
  warning?: string
}

export interface AccountView {
  current?: boolean
  canSwitch?: boolean
  id: string
  provider: UsageProviderKind
  displayName: string
  origin: AccountOrigin
  enabled: boolean
  dataDir?: string
  hasCredential: boolean
}

export interface AccountsReport {
  hiddenAutoCount: number
  accounts: AccountView[]
}

const displayName = z.string().trim().min(1).max(120)

export type AccountLoginPhase = 'idle' | 'starting' | 'waiting_browser' | 'waiting_code' | 'verifying' | 'succeeded' | 'failed' | 'cancelled'

export interface AccountLoginState {
  phase: AccountLoginPhase
  flowId: string | null
  provider: UsageProviderKind | null
  authorizationUrl: string | null
  message: string | null
}

export const startAccountLoginSchema = z.object({
  provider: z.enum(['antigravity', 'codex']),
  displayName: displayName.optional()
})
export type StartAccountLoginInput = z.infer<typeof startAccountLoginSchema>
export const addManualAccountSchema = z.object({
  provider: providerSchema,
  displayName: z.string().trim().max(120).optional(),
  mode: z.enum(['directory', 'apiKey']),
  apiKey: z.string().trim().min(1).max(8192).optional()
}).refine(({ provider, mode, apiKey }) =>
  mode === 'directory' ? apiKey === undefined
    : provider === 'opencode' && Boolean(apiKey))
export type AddManualAccount = z.infer<typeof addManualAccountSchema>

export const accountChangesSchema = z.object({
  enabled: z.boolean().optional(),
  displayName: displayName.optional()
})
export type AccountChanges = z.infer<typeof accountChangesSchema>
