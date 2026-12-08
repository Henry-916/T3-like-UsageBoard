import { join } from 'node:path'
import {
  AUTOMATION_HISTORY_DETAILS, CREDIT_FAILURE_FALLBACK, CREDIT_FAILURE_SUMMARIES,
  LEGACY_CREDIT_DETAILS, WAKEUP_FAILURE_FALLBACK, WAKEUP_FAILURE_SUMMARIES,
  isCreditRemainingDetail,
  type AutomationHistoryEntry, type AutomationHistoryTrigger, type PersistedCreditState
} from '../../shared/automationTypes'
import type { UsageProviderKind } from '../../shared/types'
import { readJson, writeJsonAtomic } from '../jsonFile'

export const DEFAULT_HISTORY_LIMIT = 100
export const DEFAULT_TERMINAL_TTL_MS = 30 * 24 * 60 * 60 * 1000

export interface WakeupCooldown {
  lastAttemptAt: number
  lastSuccessAt?: number
  /** Timestamp of the last failed attempt; a new attempt cycle needs a full cooldown since it. */
  lastFailureAt?: number
  consecutiveFailures: number
  nextAllowedAt: number
}

export interface AutomationState {
  wakeupCooldowns: Record<string, WakeupCooldown>
  creditStates: Record<string, PersistedCreditState>
  history: AutomationHistoryEntry[]
}

export interface AutomationStateLimits {
  maxHistory: number
  terminalTtlMs: number
}

export interface AutomationStateStoreOptions {
  /** Directory that receives `automation-state.json`. */
  userData?: string
  /** Exact state file path. Takes precedence over `userData`. */
  file?: string
  now?: () => number
  maxHistory?: number
  terminalTtlMs?: number
}

export interface AutomationStateStore {
  readonly file?: string
  load(): Promise<AutomationState>
  get(): AutomationState
  commit(next?: AutomationState): Promise<AutomationState>
  update(edit: (draft: AutomationState) => AutomationState | void): Promise<AutomationState>
  /** Drops only `history`, without a prune, so cooldowns and credit states are untouched. */
  clearHistory(): Promise<AutomationState>
  /** Resolves once every queued atomic write has settled. */
  flush(): Promise<void>
}

const CREDIT_STATUSES = new Set<PersistedCreditState['status']>(['reminded', 'cancelled', 'redeemed', 'skipped', 'failed'])
const TERMINAL_STATUSES = new Set<PersistedCreditState['status']>(['cancelled', 'redeemed', 'skipped', 'failed'])
const HISTORY_KINDS = new Set<AutomationHistoryEntry['kind']>([
  'wakeup', 'codex_credit_remind', 'codex_credit_redeem', 'codex_credit_cancel'
])
const HISTORY_OUTCOMES = new Set<AutomationHistoryEntry['outcome']>(['ok', 'skipped', 'cancelled', 'failed'])
const HISTORY_TRIGGERS = new Set<AutomationHistoryTrigger>(['transition', 'retry', 'scheduled', 'user'])
const PROVIDERS = new Set<UsageProviderKind>(['antigravity', 'opencode', 'codex', 'claude'])

export function emptyAutomationState(): AutomationState {
  return { wakeupCooldowns: {}, creditStates: {}, history: [] }
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : {}

const text = (value: unknown, max = 320): string | undefined => {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed && trimmed.length <= max ? trimmed : undefined
}

const finite = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

const positiveInteger = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined

const nonNegativeInteger = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined

const timestamp = (value: unknown): string | undefined => {
  const valueText = text(value)
  if (!valueText || !Number.isFinite(Date.parse(valueText))) return undefined
  return new Date(Date.parse(valueText)).toISOString()
}

const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/

/** A genuine ISO 8601 instant; `Date.parse('12')` and other loose inputs are refused. */
const strictTimestamp = (value: unknown): string | undefined => {
  const valueText = text(value)
  if (!valueText || !ISO_8601.test(valueText)) return undefined
  const ms = Date.parse(valueText)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
}

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{8,}\b/,
  /\b(?:ghp|gho|ghs|github_pat)_[A-Za-z0-9_]{10,}\b/,
  /\bBearer\s+\S{10,}/i,
  /\beyJ[A-Za-z0-9_-]{10,}/,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password)\b\s*[:=]/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/
]

/** Anything token-, URL- or newline-shaped is never persisted as a display value. */
const unsafeDisplayText = (value: string): boolean =>
  /[\r\n\t]/.test(value) || /[:]\/\//.test(value) || SECRET_PATTERNS.some(pattern => pattern.test(value))

/** A window label is one short human phrase: no path separators, URL, token or newline. */
function safeWindowLabel(value: unknown): string | undefined {
  const label = text(value, 80)
  if (!label || unsafeDisplayText(label) || /[\\/]/.test(label)) return undefined
  return label
}

/** A model id may be `name` or `provider/name` (never a path, URL or token). */
function safeModelName(value: unknown): string | undefined {
  const model = text(value, 120)
  if (!model || unsafeDisplayText(model) || /\\/.test(model)) return undefined
  if (/^[A-Za-z]:/.test(model) || model.startsWith('/') || model.includes('..')) return undefined
  const segments = model.split('/')
  if (segments.length > 3) return undefined
  const segment = /^[A-Za-z0-9][A-Za-z0-9._:@+-]*$/
  return segments.every(part => segment.test(part)) ? model : undefined
}

/** Legacy or current locked detail only; anything else becomes a kind-safe umbrella reason. */
function safeHistoryDetail(
  value: unknown, kind: AutomationHistoryEntry['kind'], outcome: AutomationHistoryEntry['outcome']
): string | undefined {
  const raw = text(value, 200)
  if (!raw) return undefined
  const legacy = LEGACY_CREDIT_DETAILS[raw]
  const candidate = legacy ?? raw
  if (isKnownDetailForKind(candidate, kind)) return candidate
  if (outcome === 'failed') {
    return kind === 'wakeup' ? WAKEUP_FAILURE_FALLBACK : CREDIT_FAILURE_FALLBACK
  }
  if (outcome === 'skipped') {
    return kind === 'wakeup' ? WAKEUP_FAILURE_FALLBACK : AUTOMATION_HISTORY_DETAILS.creditSkippedUnavailable
  }
  if (outcome === 'cancelled' && kind === 'codex_credit_cancel') {
    return AUTOMATION_HISTORY_DETAILS.creditCancelled
  }
  return undefined
}

const WAKEUP_DETAILS = new Set<string>([
  ...Object.values(WAKEUP_FAILURE_SUMMARIES), WAKEUP_FAILURE_FALLBACK
])

const CREDIT_DETAILS = new Set<string>([
  ...Object.values(AUTOMATION_HISTORY_DETAILS),
  ...Object.values(CREDIT_FAILURE_SUMMARIES), CREDIT_FAILURE_FALLBACK
])

function isKnownDetailForKind(detail: string, kind: AutomationHistoryEntry['kind']): boolean {
  if (kind === 'wakeup') return WAKEUP_DETAILS.has(detail)
  return CREDIT_DETAILS.has(detail) || isCreditRemainingDetail(detail)
}

function normalizeCooldown(raw: unknown): WakeupCooldown | undefined {
  const row = record(raw)
  const lastAttemptAt = finite(row.lastAttemptAt)
  const nextAllowedAt = finite(row.nextAllowedAt)
  if (lastAttemptAt === undefined || nextAllowedAt === undefined) return undefined
  const failures = finite(row.consecutiveFailures)
  const lastSuccessAt = finite(row.lastSuccessAt)
  const lastFailureAt = finite(row.lastFailureAt)
  return {
    lastAttemptAt,
    ...(lastSuccessAt !== undefined ? { lastSuccessAt } : {}),
    ...(lastFailureAt !== undefined ? { lastFailureAt } : {}),
    consecutiveFailures: failures === undefined ? 0 : Math.max(0, Math.trunc(failures)),
    nextAllowedAt
  }
}

function normalizeCredit(raw: unknown): PersistedCreditState | undefined {
  const row = record(raw)
  const status = row.status as PersistedCreditState['status']
  if (!CREDIT_STATUSES.has(status)) return undefined
  const accountId = text(row.accountId)
  const displayName = text(row.displayName)
  const creditId = text(row.creditId)
  const expiresAt = timestamp(row.expiresAt)
  const autoRedeemAt = timestamp(row.autoRedeemAt)
  const updatedAt = finite(row.updatedAt)
  if (!accountId || !displayName || !creditId || !expiresAt || !autoRedeemAt || updatedAt === undefined) return undefined
  const detail = text(row.detail, 200)
  return {
    status, accountId, displayName, creditId, expiresAt, autoRedeemAt, updatedAt,
    ...(detail ? { detail } : {})
  }
}

function normalizeHistory(raw: unknown): AutomationHistoryEntry | undefined {
  const row = record(raw)
  const id = text(row.id, 120)
  const timestampValue = timestamp(row.timestamp)
  const kind = row.kind as AutomationHistoryEntry['kind']
  const provider = row.provider as UsageProviderKind
  const displayName = text(row.displayName)
  const targetLabel = text(row.targetLabel)
  const outcome = row.outcome as AutomationHistoryEntry['outcome']
  if (!id || !timestampValue || !HISTORY_KINDS.has(kind) || !PROVIDERS.has(provider)
    || !displayName || !targetLabel || !HISTORY_OUTCOMES.has(outcome)) return undefined
  const detail = safeHistoryDetail(row.detail, kind, outcome)
  const windowLabel = safeWindowLabel(row.windowLabel)
  const trigger = row.trigger as AutomationHistoryTrigger
  const model = safeModelName(row.model)
  const durationMs = nonNegativeInteger(row.durationMs)
  const nextRetryAt = strictTimestamp(row.nextRetryAt)
  const failureCount = positiveInteger(row.failureCount)
  return {
    id, timestamp: timestampValue, kind, provider, displayName, targetLabel, outcome,
    ...(detail ? { detail } : {}),
    ...(windowLabel ? { windowLabel } : {}),
    ...(HISTORY_TRIGGERS.has(trigger) ? { trigger } : {}),
    ...(model ? { model } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(nextRetryAt ? { nextRetryAt } : {}),
    ...(failureCount !== undefined ? { failureCount } : {})
  }
}

/** Defensive projection: unknown fields are dropped and malformed rows are ignored. */
export function normalizeAutomationState(raw: unknown): AutomationState {
  const row = record(raw)
  const cooldowns: Record<string, WakeupCooldown> = {}
  for (const [key, value] of Object.entries(record(row.wakeupCooldowns))) {
    if (!key || key.length > 320) continue
    const cooldown = normalizeCooldown(value)
    if (cooldown) cooldowns[key] = cooldown
  }
  const credits: Record<string, PersistedCreditState> = {}
  for (const [key, value] of Object.entries(record(row.creditStates))) {
    if (!key || key.length > 500) continue
    const credit = normalizeCredit(value)
    if (credit) credits[key] = credit
  }
  const history = (Array.isArray(row.history) ? row.history : [])
    .flatMap(item => { const entry = normalizeHistory(item); return entry ? [entry] : [] })
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
  return { wakeupCooldowns: cooldowns, creditStates: credits, history }
}

export function pruneAutomationState(
  state: AutomationState,
  nowMs: number,
  limits: Partial<AutomationStateLimits> = {}
): AutomationState {
  const maxHistory = Math.max(0, Math.trunc(limits.maxHistory ?? DEFAULT_HISTORY_LIMIT))
  const terminalTtlMs = Math.max(0, limits.terminalTtlMs ?? DEFAULT_TERMINAL_TTL_MS)
  const normalized = normalizeAutomationState(state)
  const creditStates: Record<string, PersistedCreditState> = {}
  for (const [key, credit] of Object.entries(normalized.creditStates)) {
    if (!TERMINAL_STATUSES.has(credit.status)) {
      creditStates[key] = credit
      continue
    }
    if (nowMs - credit.updatedAt <= terminalTtlMs) {
      creditStates[key] = credit
      continue
    }
    // A cancellation must outlive the normal TTL while its ticket is still valid.
    const expiresAt = Date.parse(credit.expiresAt)
    if (credit.status === 'cancelled' && Number.isFinite(expiresAt) && expiresAt > nowMs) {
      creditStates[key] = credit
    }
  }
  return {
    wakeupCooldowns: normalized.wakeupCooldowns,
    creditStates,
    history: normalized.history
      .slice()
      .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
      .slice(0, maxHistory)
  }
}

export function createAutomationStateStore(options: AutomationStateStoreOptions = {}): AutomationStateStore {
  const now = options.now ?? Date.now
  const limits: AutomationStateLimits = {
    maxHistory: options.maxHistory ?? DEFAULT_HISTORY_LIMIT,
    terminalTtlMs: options.terminalTtlMs ?? DEFAULT_TERMINAL_TTL_MS
  }
  const file = options.file ?? (options.userData ? join(options.userData, 'automation-state.json') : undefined)
  let state = emptyAutomationState()
  let loaded: Promise<AutomationState> | undefined
  let writes: Promise<void> = Promise.resolve()

  const commitNow = (next?: AutomationState): AutomationState => {
    state = pruneAutomationState(next ?? state, now(), limits)
    return state
  }

  function load(): Promise<AutomationState> {
    if (loaded) return loaded
    loaded = (async () => {
      let raw: unknown
      if (file) {
        try { raw = await readJson(file) } catch { raw = undefined }
      }
      state = pruneAutomationState(normalizeAutomationState(raw), now(), limits)
      return state
    })()
    return loaded
  }

  function commit(next?: AutomationState): Promise<AutomationState> {
    return persist(commitNow(next))
  }

  function persist(snapshot: AutomationState): Promise<AutomationState> {
    if (!file) return Promise.resolve(snapshot)
    const write = writes.catch(() => undefined).then(() => writeJsonAtomic(file, snapshot))
    writes = write.catch(() => undefined)
    return write.then(() => snapshot)
  }

  async function update(edit: (draft: AutomationState) => AutomationState | void): Promise<AutomationState> {
    const draft = structuredClone(state)
    const result = edit(draft)
    return commit(result ?? draft)
  }

  /** SPEC 020 §4.1.4: clear the activity list only; never prune running automation state. */
  function clearHistory(): Promise<AutomationState> {
    state = { ...state, history: [] }
    return persist(state)
  }

  return {
    file,
    load,
    get: () => state,
    commit,
    update,
    clearHistory,
    flush: () => writes
  }
}
