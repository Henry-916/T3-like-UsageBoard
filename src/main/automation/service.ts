import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  AUTOMATION_HISTORY_DETAILS, CREDIT_FAILURE_FALLBACK, CREDIT_FAILURE_SUMMARIES,
  WAKEUP_FAILURE_FALLBACK, wakeupFailureSummary as resolveWakeupFailureSummary,
  type AutomationHistoryEntry, type AutomationSettings, type AutomationSnapshot,
  type PendingAutoRedeem, type PersistedCreditState
} from '../../shared/automationTypes'
import type {
  ConsumeResetCreditOutcome, LimitAccountReading, LimitsReport, LimitWindow
} from '../../shared/limitsTypes'
import type { UsageProviderKind } from '../../shared/types'
import { antigravityFamilyKey } from '../../shared/usageLimits'
import { identityKey, normalizeEmail } from '../accounts/identities'
import {
  createAutomationStateStore, DEFAULT_HISTORY_LIMIT, type AutomationState, type WakeupCooldown
} from './stateStore'
import type { WakeupResult } from './wakeup'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
/** SPEC 020 §5.1: a weekly window without a reported duration falls back to one week. */
const WEEKLY_FALLBACK_MINUTES = 7 * 24 * 60
const SESSION_FALLBACK_MINUTES = 5 * 60
const RESET_REFRESH_LAG = 15_000
const UNTOUCHED_TOLERANCE = 90_000
const SESSION_START_ALIGNMENT_SLOP = 5_000
const WAKEUP_COOLDOWN = 4 * HOUR
const WAKEUP_RETRY_MS = 5 * MINUTE
const AUTO_REDEEM_LEAD = 5 * MINUTE
const LATE_CANCEL_BUFFER = 60_000
const LATE_MIN_REMAINING = 20_000
const AUTO_REDEEM_MARGIN = 10_000
const MAX_TIMEOUT = 2_000_000_000
const WAKEUP_REFRESH_DELAY = 3_000
/** Internal write-ahead marker; a crash here must never replay an irreversible redemption. */
const PENDING_REDEEM_DETAIL = 'auto-redeem:submitted'

/** Fixed, whitelisted summaries only; executor messages are never persisted verbatim. */
const summaryForWakeupError = (value: unknown, fallback: string): string => {
  const message = value instanceof Error ? value.message.trim()
    : typeof value === 'string' ? value.trim() : ''
  // Arbitrary unknown text always resolves to the locked fallback inside the shared resolver.
  return message ? resolveWakeupFailureSummary(message) : fallback
}

const WAKEUP_PROVIDERS = ['antigravity', 'codex'] as const
type WakeupProvider = typeof WAKEUP_PROVIDERS[number]

export interface AutomationAccount {
  id: string
  provider: WakeupProvider
  displayName: string
  enabled: boolean
  current?: boolean
}

export interface AutomationTimers {
  setTimeout(handler: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface AutomationNotice {
  title: string
  body: string
  tone: 'success' | 'failure'
}

/** Optional confirmed remaining credit count after a successful reset (index-derived). */
export interface AutomationCreditResult {
  outcome: ConsumeResetCreditOutcome
  remainingCredits?: number
}

export interface AutomationServiceOptions {
  userData?: string
  stateFile?: string
  getSettings: () => AutomationSettings | Promise<AutomationSettings>
  getReport?: () => LimitsReport | undefined
  /** `limits.refreshForAutomation(includeAccountIds?)`: waits any in-flight refresh, then starts a fresh one. */
  refresh: (includeAccountIds?: string[]) => Promise<LimitsReport>
  /** `limits.exclusiveAutomation()`: waits switches/manual redemptions without blocking refresh. */
  exclusive?: <T>(operation: () => Promise<T>) => Promise<T>
  /** `limits.consumeResetCredit(accountId, expectedCreditId)`. */
  consumeCredit?: (
    accountId: string, expectedCreditId: string
  ) => Promise<ConsumeResetCreditOutcome | AutomationCreditResult>
  /** Returns the executor's typed result; a legacy rejection is still summarized safely. */
  wakeup: (account: AutomationAccount, window: LimitWindow) => Promise<WakeupResult | void>
  publish?: (snapshot: AutomationSnapshot) => void
  showReminder?: (pending: PendingAutoRedeem[]) => void
  dismissReminder?: () => void
  notify?: (notice: AutomationNotice) => void
  now?: () => number
  timers?: AutomationTimers
  delay?: (ms: number) => Promise<void>
}

export interface AutomationService {
  ready: Promise<void>
  start(): void
  /** Clears timers immediately, refuses new work, then drains jobs and queued state writes. */
  stop(): Promise<void>
  /** Feed every `limits` onUpdate report; progress reports are observed but only settled ones transition. */
  observe(report: LimitsReport): void
  /** Waits queued report work, serialized account work and one-shot checks (tests / shutdown). */
  idle(): Promise<void>
  settingsChanged(next?: AutomationSettings): Promise<void>
  getSnapshot(): AutomationSnapshot
  cancelAutoRedeem(accountKey: string, creditId: string): Promise<AutomationSnapshot>
  /** Clears only `history`: cooldowns and pending credits keep running (SPEC 020 §4.1.4). */
  clearHistory(): Promise<AutomationSnapshot>
  dismissCreditReminder(): void
}

const DEFAULT_SETTINGS: AutomationSettings = {
  resetWakeup: {
    providers: { antigravity: false, codex: false },
    excludedAccountIds: []
  },
  codexAutoRedeem: { enabled: false, leadMinutes: 180, excludedAccountIds: [] }
}

const defaultTimers: AutomationTimers = {
  setTimeout(handler, ms) {
    const handle = globalThis.setTimeout(handler, ms)
    ;(handle as { unref?: () => void }).unref?.()
    return handle
  },
  clearTimeout(handle) {
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>)
  }
}

const cloneSettings = (settings: AutomationSettings): AutomationSettings => ({
  resetWakeup: {
    providers: {
      antigravity: settings.resetWakeup.providers.antigravity === true,
      codex: settings.resetWakeup.providers.codex === true
    },
    excludedAccountIds: [...settings.resetWakeup.excludedAccountIds]
  },
  codexAutoRedeem: {
    enabled: settings.codexAutoRedeem.enabled === true,
    leadMinutes: settings.codexAutoRedeem.leadMinutes,
    excludedAccountIds: [...settings.codexAutoRedeem.excludedAccountIds]
  }
})

const maskEmail = (email: string): string => {
  const [local, domain] = email.split('@')
  return `${local.slice(0, 1)}***@${domain}`
}

/** Persist/notify only a projection: real e-mail addresses never leave the renderer view. */
export function maskAccountName(value: string): string {
  const email = normalizeEmail(value)
  if (email) return maskEmail(email)
  const clean = value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 40)
  return clean || '账号'
}

/** Convert executor failures to a fixed whitelisted label; raw messages are never stored. */
export function safeFailureSummary(value: unknown, fallback: string): string {
  return summaryForWakeupError(value, fallback)
}

/** A wakeup executor result carries an already-normalized reason: map it exactly. */
function wakeupFailureSummary(result: WakeupResult): string {
  if (result.ok) return WAKEUP_FAILURE_FALLBACK
  return resolveWakeupFailureSummary(result.reason)
}

/**
 * Codex reset-credit failures are limited to three short reasons (SPEC 020 §4.1.3). A typed
 * `cause` from the limits consumer wins over the legacy test seam's raw message.
 */
function creditFailureSummary(value: unknown): string {
  const code = typeof value === 'object' && value !== null && 'cause' in value
    ? String((value as { cause?: unknown }).cause ?? '')
    : ''
  const message = value instanceof Error ? value.message.trim().toLowerCase()
    : typeof value === 'string' ? value.trim().toLowerCase() : ''
  const signal = `${code} ${message}`.toLowerCase()
  if (signal.includes('auth_expired') || signal.includes('expired') || signal.includes('login')
    || signal.includes('401') || signal.includes('unauthorized')) return CREDIT_FAILURE_SUMMARIES.auth_expired
  if (signal.includes('timeout') || signal.includes('timed out')) return CREDIT_FAILURE_SUMMARIES.timeout
  return CREDIT_FAILURE_FALLBACK
}

/** SPEC 020 §5.1 weekly short labels; Codex keeps `Weekly`, Antigravity names its family. */
function wakeupWindowLabel(provider: WakeupProvider, window: LimitWindow, familyKey: string): string {
  const label = typeof window.label === 'string' ? window.label.trim() : ''
  if (provider === 'codex') return label || 'Weekly'
  if (label) {
    const cleaned = label
      .replace(/\s*\(shared\)/gi, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (cleaned) return cleaned
  }
  return familyKey === '3p' ? 'Claude & GPT · Weekly' : 'Gemini · Weekly'
}

const tokenKey = (provider: string, accountKey: string, familyKey: string): string =>
  `${provider}:${accountKey}:${familyKey}`

const creditKey = (accountKey: string, creditId: string): string => `${accountKey}:${creditId}`

function parseCreditKey(key: string): { accountKey: string; creditId: string } {
  const split = key.indexOf(':')
  return split < 0
    ? { accountKey: key, creditId: '' }
    : { accountKey: key.slice(0, split), creditId: key.slice(split + 1) }
}

function parseTokenKey(key: string): { provider: WakeupProvider; accountKey: string; familyKey: string } | undefined {
  const first = key.indexOf(':')
  const second = key.indexOf(':', first + 1)
  if (first < 0 || second < 0) return undefined
  const provider = key.slice(0, first)
  if (!WAKEUP_PROVIDERS.includes(provider as WakeupProvider)) return undefined
  return { provider: provider as WakeupProvider, accountKey: key.slice(first + 1, second), familyKey: key.slice(second + 1) }
}

const isWakeupProvider = (provider: UsageProviderKind): provider is WakeupProvider =>
  WAKEUP_PROVIDERS.includes(provider as WakeupProvider)

/** SPEC 020 §5.1: Codex has a single weekly bucket; Antigravity tracks each model family. */
const familyKeyFor = (provider: WakeupProvider, windowId: string): string =>
  provider === 'antigravity' ? antigravityFamilyKey(windowId) : 'weekly'

const isTerminal = (status: PersistedCreditState['status']): boolean =>
  status === 'cancelled' || status === 'redeemed' || status === 'skipped' || status === 'failed'

function accountKeyFor(account: Pick<LimitAccountReading, 'provider' | 'displayName' | 'id'>): string {
  const email = normalizeEmail(account.displayName)
  return identityKey(account.provider, email ? `email:${email}` : `id:${account.id}`)
}

function toAccountView(account: LimitAccountReading): AutomationAccount {
  return {
    id: account.id,
    provider: account.provider as WakeupProvider,
    displayName: account.displayName,
    enabled: true,
    ...(account.current !== undefined ? { current: account.current } : {})
  }
}

/** The fields a `leadMinutes: 0` outcome row needs when no reminder was ever persisted. */
type CreditOutcomeSeed = Pick<
  PersistedCreditState, 'accountId' | 'creditId' | 'displayName' | 'expiresAt' | 'autoRedeemAt'
>

export function createAutomationService(options: AutomationServiceOptions): AutomationService {
  const now = options.now ?? Date.now
  const timers = options.timers ?? defaultTimers
  const delay = options.delay ?? ((ms: number) => sleep(ms, undefined, { ref: false }))
  const exclusive = options.exclusive ?? (<T>(operation: () => Promise<T>): Promise<T> => operation())
  const store = createAutomationStateStore({ userData: options.userData, file: options.stateFile, now })

  let settings = cloneSettings(DEFAULT_SETTINGS)
  let settingsTouched = false
  let booted = false
  let stopped = false
  let started = false
  let initialReport: LimitsReport | undefined
  let latestSettled: LimitsReport | undefined
  let pendingKeys = new Set<string>()
  const dismissedKeys = new Set<string>()
  /** `${provider}:${accountKey}:${window.id}` -> last live weekly reading. */
  const observed = new Map<string, { usedPercent: number; resetsAt?: string; checkedAt: number }>()
  let liveAccounts = new Map<string, LimitAccountReading>()
  const timerHandles = new Map<string, unknown>()
  const accountChains = new Map<string, Promise<unknown>>()
  const pendingJobs = new Set<Promise<unknown>>()
  const runningWakeups = new Set<string>()
  const runningCredits = new Set<string>()
  /** Runtime-only retry intents; deliberately not rebuilt from persisted failures after reboot. */
  const retryEpisodes = new Map<string, number>()
  const cancelIntents = new Set<string>()
  const dispatchedCredits = new Set<string>()
  /** Keys whose write-ahead marker was created by the silent (`leadMinutes: 0`) path. */
  const silentMarkers = new Set<string>()
  /** Guards a plan re-armed by a settings change while that key's evaluation is still in flight. */
  let settingsVersion = 0
  const runningCreditVersion = new Map<string, number>()
  const rerunCredits = new Set<string>()
  let reportQueue: Promise<void> = Promise.resolve()
  let releaseStop: () => void = () => undefined
  const stoppedSignal = new Promise<void>(resolve => { releaseStop = resolve })

  const iso = (ms: number): string => new Date(ms).toISOString()

  function track<T>(promise: Promise<T>): Promise<T> {
    pendingJobs.add(promise)
    void promise.then(
      () => pendingJobs.delete(promise),
      () => pendingJobs.delete(promise)
    )
    return promise
  }

  function serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = accountChains.get(key) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(task)
    accountChains.set(key, next)
    void next.then(
      () => { if (accountChains.get(key) === next) accountChains.delete(key) },
      () => { if (accountChains.get(key) === next) accountChains.delete(key) }
    )
    return track(next)
  }

  function clearTimer(key: string): void {
    const handle = timerHandles.get(key)
    if (handle === undefined) {
      timerHandles.delete(key)
      return
    }
    timers.clearTimeout(handle)
    timerHandles.delete(key)
  }

  function armTimer(key: string, at: number, task: () => Promise<void> | void): void {
    clearTimer(key)
    if (stopped) return
    const wait = Math.max(0, at - now())
    const handle = timers.setTimeout(() => {
      timerHandles.delete(key)
      if (stopped) return
      if (now() < at) {
        armTimer(key, at, task)
        return
      }
      track(Promise.resolve().then(task).catch(() => undefined))
    }, Math.min(wait, MAX_TIMEOUT))
    timerHandles.set(key, handle)
  }

  function addHistory(
    draft: AutomationState,
    entry: Omit<AutomationHistoryEntry, 'id' | 'timestamp'>,
    accountKey?: string
  ): void {
    const id = accountKey ? `${accountKey}:${randomUUID()}` : randomUUID()
    draft.history.unshift({ id, timestamp: iso(now()), ...entry })
    if (draft.history.length > DEFAULT_HISTORY_LIMIT) draft.history.length = DEFAULT_HISTORY_LIMIT
  }

  const cooldownFor = (key: string): WakeupCooldown | undefined => store.get().wakeupCooldowns[key]

  function excluded(excludedIds: readonly string[], account: LimitAccountReading): boolean {
    return excludedIds.includes(account.id) || excludedIds.includes(accountKeyFor(account))
  }

  function wakeupEnabled(account: LimitAccountReading): boolean {
    if (!isWakeupProvider(account.provider)) return false
    // Inactive Antigravity accounts participate again: their wakeup runs in an isolated sandbox.
    return settings.resetWakeup.providers[account.provider] === true
      && !excluded(settings.resetWakeup.excludedAccountIds, account)
  }

  function creditEnabled(account: LimitAccountReading): boolean {
    return account.provider === 'codex' && settings.codexAutoRedeem.enabled === true
      && !excluded(settings.codexAutoRedeem.excludedAccountIds, account)
  }

  /** True while the active plan is the silent `leadMinutes: 0` mode (SPEC-015 §4.4). */
  function silentCreditPlan(): boolean {
    return settings.codexAutoRedeem.enabled === true && settings.codexAutoRedeem.leadMinutes === 0
  }

  function findWeeklyWindow(account: LimitAccountReading, familyKey: string): LimitWindow | undefined {
    if (!isWakeupProvider(account.provider)) return undefined
    // SPEC 020 §5.1: only a `weekly` window is ever monitored; a 5-hour reset never wakes.
    return account.windows.find(window => window.kind === 'weekly'
      && familyKeyFor(account.provider as WakeupProvider, window.id) === familyKey)
  }

  function durationMs(window: LimitWindow): number {
    const fallback = window.kind === 'session' ? SESSION_FALLBACK_MINUTES : WEEKLY_FALLBACK_MINUTES
    return (window.windowDurationMins ?? fallback) * MINUTE
  }

  function windowKey(account: LimitAccountReading, window: LimitWindow): string {
    return `${account.provider}:${accountKeyFor(account)}:${window.id}`
  }

  /**
   * For Codex, a manual request right after reset (within `UNTOUCHED_TOLERANCE`) can consume 5-hour
   * quota while weekly still rounds to 0%. Block only when the 5-hour window started with (or
   * after) this weekly cycle, so older pre-reset 5-hour usage never suppresses a weekly reset.
   */
  function codexSessionAlreadyStartedCycle(
    account: LimitAccountReading,
    base: number,
    weeklyStart?: number
  ): boolean {
    if (account.provider !== 'codex') return false
    return account.windows.some(session => {
      if (session.kind !== 'session' || !Number.isFinite(session.usedPercent) || session.usedPercent <= 0) return false
      const sessionReset = Date.parse(session.resetsAt ?? '')
      if (!Number.isFinite(sessionReset)) return true
      const sessionDuration = durationMs(session)
      if (Math.abs(sessionReset - base - sessionDuration) > UNTOUCHED_TOLERANCE) return false
      const sessionStart = sessionReset - sessionDuration
      return weeklyStart === undefined || sessionStart >= weeklyStart - SESSION_START_ALIGNMENT_SLOP
    })
  }

  /**
   * A runtime drop from consumed -> 0% where the new weekly countdown has not started yet.
   * Covers both natural expiration and early resets (official reset / reset credit).
   */
  function isResetTransition(
    account: LimitAccountReading,
    window: LimitWindow,
    previous: { usedPercent: number; resetsAt?: string } | undefined,
    nowMs: number
  ): boolean {
    if (!previous || previous.usedPercent <= 0) return false
    return isWindowUnstarted(account, window, nowMs)
  }

  /** Transition and retry eligibility based on the current reading's unstarted-window boundary. */
  function isWindowUnstarted(account: LimitAccountReading, window: LimitWindow, nowMs: number): boolean {
    if (window.usedPercent !== 0) return false
    const checkedAt = Date.parse(account.checkedAt)
    const base = Number.isFinite(checkedAt) ? checkedAt : nowMs
    if (!window.resetsAt) return !codexSessionAlreadyStartedCycle(account, base)
    const reset = Date.parse(window.resetsAt)
    if (!Number.isFinite(reset)) return !codexSessionAlreadyStartedCycle(account, base)
    if (reset <= base) return !codexSessionAlreadyStartedCycle(account, base)
    const duration = durationMs(window)
    if (Math.abs(reset - base - duration) > UNTOUCHED_TOLERANCE) return false
    return !codexSessionAlreadyStartedCycle(account, base, reset - duration)
  }

  function buildSnapshot(): AutomationSnapshot {
    const current = now()
    const pending: PendingAutoRedeem[] = []
    if (settings.codexAutoRedeem.enabled) {
      for (const credit of Object.values(store.get().creditStates)) {
        if (credit.status !== 'reminded') continue
        const expiresAt = Date.parse(credit.expiresAt)
        const autoRedeemAt = Date.parse(credit.autoRedeemAt)
        if (!Number.isFinite(expiresAt) || !Number.isFinite(autoRedeemAt) || expiresAt <= current) continue
        // Only a fresh report for the same identity and exact ticket with credits left may surface a reminder.
        const account = liveAccounts.get(credit.accountId)
        if (!account || account.stale || !creditEnabled(account)) continue
        if (account.nextResetCreditId !== credit.creditId) continue
        if (typeof account.resetCredits !== 'number' || account.resetCredits <= 0) continue
        pending.push({
          accountId: account.id,
          accountKey: credit.accountId,
          displayName: account.displayName,
          creditId: credit.creditId,
          expiresAt: iso(expiresAt),
          autoRedeemAt: iso(autoRedeemAt)
        })
      }
    }
    pending.sort((a, b) => Date.parse(a.autoRedeemAt) - Date.parse(b.autoRedeemAt))
    return {
      settings: cloneSettings(settings),
      pendingCredits: pending,
      history: store.get().history.slice(0, DEFAULT_HISTORY_LIMIT).map(entry => {
        // New ids carry the hashed identity so the renderer can show the live e-mail
        // after restart while the persisted record itself stays masked.
        const match = /^([a-f0-9]{64}):/.exec(entry.id)
        const account = match ? liveAccounts.get(match[1]) : undefined
        return account ? { ...entry, displayName: account.displayName } : { ...entry }
      })
    }
  }

  function emit(): void {
    if (stopped) return
    const snapshot = buildSnapshot()
    options.publish?.(snapshot)
    const nextKeys = new Set(snapshot.pendingCredits.map(item => `${item.accountKey}:${item.creditId}`))
    for (const key of [...dismissedKeys]) {
      if (store.get().creditStates[key]?.status !== 'reminded') dismissedKeys.delete(key)
    }
    const added = [...nextKeys].some(key => !pendingKeys.has(key) && !dismissedKeys.has(key))
    const emptied = nextKeys.size === 0 && pendingKeys.size > 0
    pendingKeys = nextKeys
    if (emptied) options.dismissReminder?.()
    else if (added) options.showReminder?.(snapshot.pendingCredits)
  }

  function rememberReport(report: LimitsReport): void {
    if (report.refreshing) return
    latestSettled = report
    liveAccounts = new Map(report.accounts.map(account => [accountKeyFor(account), account]))
  }

  function enqueueProcess(report: LimitsReport): Promise<void> {
    const next = reportQueue.then(async () => {
      if (stopped) return
      await processReport(report)
    })
    reportQueue = next.catch(() => undefined)
    return reportQueue
  }

  function observe(report: LimitsReport): void {
    rememberReport(report)
    if (!booted) {
      if (!report.refreshing) initialReport = report
      return
    }
    if (!report.refreshing) enqueueProcess(report)
  }

  async function processReport(report: LimitsReport): Promise<void> {
    if (stopped || report.refreshing) return
    const nowMs = now()
    for (const account of report.accounts) {
      if (account.stale || !isWakeupProvider(account.provider)) continue
      if (!report.checkedAt) continue
      for (const window of account.windows) {
        if (window.kind !== 'weekly' || !Number.isFinite(window.usedPercent)) continue
        const familyKey = familyKeyFor(account.provider, window.id)
        const key = windowKey(account, window)
        const previous = observed.get(key)
        if (previous && previous.checkedAt > Date.parse(account.checkedAt)) continue
        const transition = isResetTransition(account, window, previous, nowMs)
        observed.set(key, { usedPercent: window.usedPercent, resetsAt: window.resetsAt, checkedAt: Date.parse(account.checkedAt) })
        if (transition && wakeupEnabled(account)) {
          requestWakeup(account.provider, accountKeyFor(account), familyKey, 'transition')
        }
      }
    }
    // The queued report may be older than a settled report installed synchronously by observe();
    // never regress liveAccounts/latestSettled, and schedule decisions from the newest report.
    const latest = latestSettled ?? report
    scheduleResetRefresh(latest, nowMs)
    await reconcileCredits(latest, nowMs)
    reconcileRetryEpisodes(nowMs)
    emit()
  }

  function scheduleResetRefresh(report: LimitsReport, nowMs: number): void {
    clearTimer('reset-refresh')
    const pending: { accountId: string; target: number }[] = []
    for (const account of report.accounts) {
      if (account.stale || !wakeupEnabled(account)) continue
      for (const window of account.windows) {
        if (window.kind !== 'weekly' || window.usedPercent <= 0) continue
        const reset = Date.parse(window.resetsAt ?? '')
        if (!Number.isFinite(reset)) continue
        const target = reset + RESET_REFRESH_LAG
        // Keep the supplemental check when a periodic report lands inside [resetsAt, resetsAt+15s]
        // and the window still shows usage; do not let the re-arm drop it.
        if (target <= nowMs) continue
        pending.push({ accountId: account.id, target })
      }
    }
    if (!pending.length) return
    const earliest = Math.min(...pending.map(entry => entry.target))
    // Targeted recheck: only the accounts due at the earliest boundary (an inactive Antigravity
    // account must be probed at its own boundary); later windows keep their own batch.
    const dueAccountIds = [...new Set(pending.filter(entry => entry.target <= earliest + 1000)
      .map(entry => entry.accountId))]
    armTimer('reset-refresh', earliest, async () => {
      try {
        const reportAfter = await options.refresh(dueAccountIds)
        observe(reportAfter)
      } catch { /* the regular polling interval still retries. */ }
    })
  }

  function requestWakeup(
    provider: WakeupProvider,
    accountKey: string,
    familyKey: string,
    mode: 'transition' | 'retry'
  ): void {
    const key = tokenKey(provider, accountKey, familyKey)
    if (runningWakeups.has(key)) return
    if (mode === 'retry' && !retryEpisodes.has(key)) return
    runningWakeups.add(key)
    void serialize(accountKey, () => runWakeup(key, provider, accountKey, familyKey, mode))
      .catch(() => undefined)
      .finally(() => runningWakeups.delete(key))
  }

  function armRetry(key: string, at: number): void {
    if (stopped || !retryEpisodes.has(key)) return
    armTimer(`wakeup-retry:${key}`, at, () => {
      if (!retryEpisodes.has(key)) return
      const parsed = parseTokenKey(key)
      if (!parsed) return
      requestWakeup(parsed.provider, parsed.accountKey, parsed.familyKey, 'retry')
    })
  }

  function reconcileRetryEpisodes(nowMs: number): void {
    for (const [key, nextAllowedAt] of retryEpisodes) {
      const parsed = parseTokenKey(key)
      const account = parsed ? liveAccounts.get(parsed.accountKey) : undefined
      const window = parsed && account ? findWeeklyWindow(account, parsed.familyKey) : undefined
      if (!parsed || !account || account.stale || !wakeupEnabled(account) || !window
        || window.usedPercent > 0 || !isWindowUnstarted(account, window, nowMs)) {
        retryEpisodes.delete(key)
        clearTimer(`wakeup-retry:${key}`)
        continue
      }
      armRetry(key, nextAllowedAt)
    }
  }

  async function runWakeup(
    key: string,
    provider: WakeupProvider,
    accountKey: string,
    familyKey: string,
    mode: 'transition' | 'retry'
  ): Promise<void> {
    if (stopped) return
    if (mode === 'retry' && !retryEpisodes.has(key)) return
    const account = liveAccounts.get(accountKey)
    if (!account || account.stale || !wakeupEnabled(account) || account.provider !== provider) return
    const window = findWeeklyWindow(account, familyKey)
    if (!window || !isWindowUnstarted(account, window, now())) return
    const cooldown = cooldownFor(key)
    if (cooldown && now() < cooldown.nextAllowedAt) return
    if (mode === 'retry' && cooldown?.consecutiveFailures !== 1) return

    await exclusive(async () => {
      if (stopped) return
      if (mode === 'retry' && !retryEpisodes.has(key)) return

      if (mode === 'retry') {
        // A delayed retry must re-probe instead of trusting the report that scheduled it.
        const knownId = liveAccounts.get(accountKey)?.id
        try { await refreshForDecision(knownId ? [knownId] : undefined) } catch {
          retryEpisodes.delete(key)
          clearTimer(`wakeup-retry:${key}`)
          return
        }
        if (stopped || !retryEpisodes.has(key)) return
        const retryAccount = liveAccounts.get(accountKey)
        const retryWindow = retryAccount ? findWeeklyWindow(retryAccount, familyKey) : undefined
        if (!retryAccount || retryAccount.stale || retryAccount.provider !== provider
          || !wakeupEnabled(retryAccount) || !retryWindow
          || retryWindow.usedPercent > 0
          || !isWindowUnstarted(retryAccount, retryWindow, now())) {
          retryEpisodes.delete(key)
          clearTimer(`wakeup-retry:${key}`)
          return
        }
      }

      const live = liveAccounts.get(accountKey)
      if (!live || live.stale || live.provider !== provider || !wakeupEnabled(live)) return
      const liveWindow = findWeeklyWindow(live, familyKey)
      if (!liveWindow || !isWindowUnstarted(live, liveWindow, now())) return
      const currentCooldown = cooldownFor(key)
      if (currentCooldown && now() < currentCooldown.nextAllowedAt) return
      if (mode === 'retry' && currentCooldown?.consecutiveFailures !== 1) return

      if (mode === 'transition' && currentCooldown && currentCooldown.consecutiveFailures > 0) {
        // Only a full cooldown since the last failure starts a fresh two-attempt budget. A
        // transition (including one after a reboot, or a retry that was dropped) must never erase
        // a recorded failure, so two failures in one cycle reliably reach the four-hour stop.
        const lastFailureAt = currentCooldown.lastFailureAt ?? currentCooldown.lastAttemptAt
        if (now() - lastFailureAt >= WAKEUP_COOLDOWN) {
          await store.update(draft => {
            const row = draft.wakeupCooldowns[key]
            if (row) row.consecutiveFailures = 0
          })
          retryEpisodes.delete(key)
          clearTimer(`wakeup-retry:${key}`)
        }
      }

      const attemptedAt = now()
      await store.update(draft => {
        const row = draft.wakeupCooldowns[key] ?? { lastAttemptAt: 0, consecutiveFailures: 0, nextAllowedAt: 0 }
        row.lastAttemptAt = attemptedAt
        draft.wakeupCooldowns[key] = row
      })

      // Settings, identity or window consumption may change while the attempt marker is written.
      if (stopped) return
      const launch = liveAccounts.get(accountKey)
      const launchWindow = launch ? findWeeklyWindow(launch, familyKey) : undefined
      if (!launch || launch.stale || launch.provider !== provider || !wakeupEnabled(launch)
        || !launchWindow) {
        retryEpisodes.delete(key)
        clearTimer(`wakeup-retry:${key}`)
        return
      }
      if (launchWindow.usedPercent > 0 || !isWindowUnstarted(launch, launchWindow, now())) {
        retryEpisodes.delete(key)
        clearTimer(`wakeup-retry:${key}`)
        return
      }
      const launchCooldown = cooldownFor(key)
      if (launchCooldown && now() < launchCooldown.nextAllowedAt) return

      const windowLabel = wakeupWindowLabel(provider, launchWindow, familyKey)
      // A thrown rejection is still a failure; a typed executor result names its own reason.
      let succeeded = false
      let failureDetail: string | undefined
      let usedModel: string | undefined
      try {
        const result = await options.wakeup(toAccountView(launch), launchWindow)
        if (result === undefined) {
          succeeded = true
        } else if (result.ok) {
          succeeded = true
          usedModel = result.model
        } else {
          failureDetail = wakeupFailureSummary(result)
          usedModel = result.model
        }
      } catch (error) {
        failureDetail = safeFailureSummary(error, WAKEUP_FAILURE_FALLBACK)
      }
      const durationMs = Math.max(0, Math.round(now() - attemptedAt))

      if (succeeded) {
        retryEpisodes.delete(key)
        await store.update(draft => {
          const row = draft.wakeupCooldowns[key] ?? { lastAttemptAt: attemptedAt, consecutiveFailures: 0, nextAllowedAt: 0 }
          row.lastAttemptAt = attemptedAt
          row.lastSuccessAt = now()
          row.consecutiveFailures = 0
          row.nextAllowedAt = now() + WAKEUP_COOLDOWN
          draft.wakeupCooldowns[key] = row
          addHistory(draft, {
            kind: 'wakeup', provider, displayName: maskAccountName(launch.displayName),
            targetLabel: '额度重置自动发消息', outcome: 'ok', windowLabel, trigger: mode,
            durationMs, ...(usedModel ? { model: usedModel } : {})
          }, accountKey)
        })
        clearTimer(`wakeup-retry:${key}`)
        emit()
        try {
          await Promise.race([delay(WAKEUP_REFRESH_DELAY), stoppedSignal])
          if (stopped) return
          observe(await options.refresh([launch.id]))
        } catch { /* the next regular poll re-evaluates the window. */ }
        return
      }

      const detail = failureDetail ?? WAKEUP_FAILURE_FALLBACK
      let failures = 0
      let nextAllowedAt = 0
      await store.update(draft => {
        const row = draft.wakeupCooldowns[key] ?? { lastAttemptAt: attemptedAt, consecutiveFailures: 0, nextAllowedAt: 0 }
        failures = Math.min(2, (row.consecutiveFailures ?? 0) + 1)
        row.lastAttemptAt = attemptedAt
        row.lastFailureAt = now()
        row.consecutiveFailures = failures
        // The SPEC's 15-minute second backoff is folded under the mandatory 4-hour cooldown;
        // a reset cycle never gets a third automated attempt.
        row.nextAllowedAt = now() + (failures <= 1 ? WAKEUP_RETRY_MS : WAKEUP_COOLDOWN)
        nextAllowedAt = row.nextAllowedAt
        draft.wakeupCooldowns[key] = row
        addHistory(draft, {
          kind: 'wakeup', provider, displayName: maskAccountName(launch.displayName),
          targetLabel: '额度重置自动发消息', outcome: 'failed', detail, windowLabel, trigger: mode,
          durationMs, failureCount: failures, nextRetryAt: iso(nextAllowedAt),
          ...(usedModel ? { model: usedModel } : {})
        }, accountKey)
      })
      emit()
      options.notify?.({
        title: '自动发消息失败',
        body: `${maskAccountName(launch.displayName)} · ${detail}`,
        tone: 'failure'
      })
      if (failures === 1) {
        retryEpisodes.set(key, nextAllowedAt)
        armRetry(key, nextAllowedAt)
      } else {
        retryEpisodes.delete(key)
        clearTimer(`wakeup-retry:${key}`)
      }
    })
  }

  function armCreditCheck(key: string, at: number): void {
    if (stopped || !Number.isFinite(at)) return
    if (at <= now()) {
      scheduleCreditCheck(key)
      return
    }
    armTimer(`credit:${key}`, at, () => scheduleCreditCheck(key))
  }

  function scheduleCreditCheck(key: string): void {
    if (stopped) return
    if (runningCredits.has(key)) {
      // A settings change can arm a plan that is already due while this key is still being
      // evaluated; remember it so the only immediate opportunity is not silently dropped.
      if (runningCreditVersion.get(key) !== settingsVersion) rerunCredits.add(key)
      return
    }
    const { accountKey } = parseCreditKey(key)
    runningCredits.add(key)
    runningCreditVersion.set(key, settingsVersion)
    void serialize(accountKey, () => evaluateCredit(key))
      .catch(() => undefined)
      .finally(() => {
        runningCredits.delete(key)
        runningCreditVersion.delete(key)
        if (rerunCredits.delete(key)) scheduleCreditCheck(key)
      })
  }

  async function reconcileCredits(report: LimitsReport, nowMs: number): Promise<void> {
    if (latestSettled !== report) return
    const fresh = new Map<string, LimitAccountReading>()
    for (const account of report.accounts) {
      if (account.provider !== 'codex' || account.stale) continue
      fresh.set(accountKeyFor(account), account)
    }

    const seen = new Set<string>()
    for (const [accountKey, account] of fresh) {
      if (!creditEnabled(account)) continue
      const creditId = account.nextResetCreditId
      const expiresAt = Date.parse(account.resetCreditsExpiresAt ?? '')
      if (!creditId || !Number.isFinite(expiresAt) || expiresAt <= nowMs) continue
      if (typeof account.resetCredits !== 'number' || account.resetCredits <= 0) continue
      const key = creditKey(accountKey, creditId)
      seen.add(key)
      const state = store.get().creditStates[key]
      if (state && isTerminal(state.status)) {
        clearTimer(`credit:${key}`)
        continue
      }
      if (state?.status === 'reminded') {
        // A reminder persisted by an earlier process keeps its original autoRedeemAt: SPEC 3.1.2
        // already required the cancellable notice then, so no extra post-restart grace is added.
        armCreditCheck(key, Date.parse(state.autoRedeemAt))
        continue
      }
      // SPEC-015 §4.4: `leadMinutes: 0` never creates a reminder; the ticket is first looked at
      // `AUTO_REDEEM_LEAD` before expiry. A `reminded` row persisted under an earlier lead keeps
      // its own cancellable `autoRedeemAt` (handled above) instead of being re-planned.
      const checkAt = settings.codexAutoRedeem.leadMinutes === 0
        ? expiresAt - AUTO_REDEEM_LEAD
        : expiresAt - settings.codexAutoRedeem.leadMinutes * MINUTE
      if (nowMs >= checkAt) scheduleCreditCheck(key)
      else armCreditCheck(key, checkAt)
    }

    for (const [key, credit] of Object.entries(store.get().creditStates)) {
      if (latestSettled !== report) return
      if (credit.status !== 'reminded') {
        clearTimer(`credit:${key}`)
        continue
      }
      if (seen.has(key)) continue
      if (Date.parse(credit.expiresAt) <= nowMs) {
        await finalizeCredit(key, 'skipped', AUTOMATION_HISTORY_DETAILS.creditSkippedUnavailable, 'skipped', 'codex_credit_redeem')
        continue
      }
      // Stale, absent, disabled and excluded accounts keep the persisted reminder and only
      // lose their timer: a later fresh report re-verifies identity and ticket before acting.
      const account = fresh.get(credit.accountId)
      if (!account || !creditEnabled(account)) {
        clearTimer(`credit:${key}`)
        continue
      }
      if (account.nextResetCreditId && account.nextResetCreditId !== credit.creditId) {
        await finalizeCredit(key, 'skipped', AUTOMATION_HISTORY_DETAILS.creditSkippedUnavailable, 'skipped', 'codex_credit_redeem')
        continue
      }
      if (account.resetCredits === undefined) {
        // Credits metadata was lost transiently: keep the persisted reminder but do not act.
        clearTimer(`credit:${key}`)
        continue
      }
      if (account.resetCredits <= 0) {
        await finalizeCredit(key, 'skipped', AUTOMATION_HISTORY_DETAILS.creditSkippedUnavailable, 'skipped', 'codex_credit_redeem')
        continue
      }
      clearTimer(`credit:${key}`)
    }
  }

  async function evaluateCredit(key: string): Promise<void> {
    const state = store.get().creditStates[key]
    if (state) {
      if (state.status !== 'reminded') {
        clearTimer(`credit:${key}`)
        return
      }
      const autoRedeemAt = Date.parse(state.autoRedeemAt)
      if (!Number.isFinite(autoRedeemAt)) return
      if (now() < autoRedeemAt) {
        armCreditCheck(key, autoRedeemAt)
        return
      }
      await dispatchRedemption(key, false)
      return
    }
    // SPEC-015 §4.4: with no lead the ticket is never reminded, only rechecked silently.
    if (settings.codexAutoRedeem.leadMinutes === 0) {
      await dispatchRedemption(key, true)
      return
    }
    await remindCredit(key)
  }

  async function refreshForDecision(includeAccountIds?: string[]): Promise<LimitsReport> {
    const report = await options.refresh(includeAccountIds)
    observe(report)
    return report
  }

  function liveCreditAccount(report: LimitsReport, accountKey: string): LimitAccountReading | undefined {
    return report.accounts.find(account =>
      account.provider === 'codex' && !account.stale && accountKeyFor(account) === accountKey)
  }

  /** Re-plan against the newest settled report after a marker rollback dropped the plan. */
  function requeueCreditReconcile(): void {
    if (stopped || !latestSettled) return
    void enqueueProcess(latestSettled)
  }

  async function remindCredit(key: string): Promise<void> {
    const { accountKey, creditId } = parseCreditKey(key)
    let report: LimitsReport
    try { report = await refreshForDecision() } catch { return }
    if (stopped) return
    // The user may have picked 「无」 while this probe was in flight: the reconcile pass that
    // accompanied the toggle owns the silent plan from here, so never surface a reminder.
    if (settings.codexAutoRedeem.leadMinutes === 0) return
    const account = liveCreditAccount(report, accountKey)
    if (!account || !creditEnabled(account)) return
    if (typeof account.resetCredits !== 'number' || account.resetCredits <= 0) return
    if (account.nextResetCreditId !== creditId) return
    const expiresAt = Date.parse(account.resetCreditsExpiresAt ?? '')
    if (!Number.isFinite(expiresAt) || expiresAt <= now()) return
    const hasUsage = account.windows.some(window => window.usedPercent > 0)
    if (!hasUsage) return
    const remaining = expiresAt - now()
    if (remaining < LATE_MIN_REMAINING) {
      // Never expose a reminder that cannot offer a real cancellation buffer: write a terminal
      // skip directly so no snapshot can briefly show it.
      const displayName = maskAccountName(account.displayName)
      const detail = AUTOMATION_HISTORY_DETAILS.creditSkippedNoTime
      await store.update(draft => {
        if (draft.creditStates[key]) return
        draft.creditStates[key] = {
          status: 'skipped', accountId: accountKey, displayName, creditId,
          expiresAt: iso(expiresAt), autoRedeemAt: iso(now()), updatedAt: now(), detail
        }
        addHistory(draft, {
          kind: 'codex_credit_remind', provider: 'codex', displayName,
          targetLabel: 'Codex 重置券', outcome: 'skipped', detail,
          windowLabel: '自动重置', trigger: 'scheduled'
        }, accountKey)
      })
      emit()
      return
    }
    const autoRedeemAt = remaining > AUTO_REDEEM_LEAD
      ? expiresAt - AUTO_REDEEM_LEAD
      : Math.min(expiresAt - AUTO_REDEEM_MARGIN, now() + LATE_CANCEL_BUFFER)
    const displayName = maskAccountName(account.displayName)
    cancelIntents.delete(key)
    const updated = await store.update(draft => {
      const existing = draft.creditStates[key]
      if (existing && existing.status !== 'reminded' && isTerminal(existing.status)) return
      draft.creditStates[key] = {
        status: 'reminded',
        accountId: accountKey,
        displayName,
        creditId,
        expiresAt: iso(expiresAt),
        autoRedeemAt: iso(autoRedeemAt),
        updatedAt: now()
      }
      addHistory(draft, {
        kind: 'codex_credit_remind', provider: 'codex', displayName,
        targetLabel: 'Codex 重置券', outcome: 'ok', detail: AUTOMATION_HISTORY_DETAILS.reminderCreated,
        windowLabel: '自动重置', trigger: 'scheduled'
      }, accountKey)
    })
    if (updated.creditStates[key]?.status !== 'reminded') return
    emit()
    armCreditCheck(key, autoRedeemAt)
  }

  /**
   * The single redemption path (SPEC-014 §3.1, SPEC-015 §4.4): live recheck, write-ahead crash
   * marker, the irreversible `consumeResetCredit` call, history and notification.
   *
   * `silent` (`leadMinutes: 0`) never had a reminder, so its row is created immediately before
   * dispatch and deleted again if the process aborts before anything was submitted. A departed
   * reminder is restored to `reminded` instead, exactly as before.
   */
  async function dispatchRedemption(key: string, silent: boolean): Promise<void> {
    const { accountKey, creditId } = parseCreditKey(key)
    const seedFor = (account: LimitAccountReading, expiresAt: number): CreditOutcomeSeed => ({
      accountId: accountKey,
      creditId,
      displayName: maskAccountName(account.displayName),
      expiresAt: iso(expiresAt),
      autoRedeemAt: iso(expiresAt - AUTO_REDEEM_LEAD)
    })

    await exclusive(async () => {
      if (stopped) return
      if (silent) {
        // A durable decision (reminder, cancellation or outcome) owns the ticket from here on.
        if (store.get().creditStates[key] || !silentCreditPlan()) return
      } else {
        const gateway = store.get().creditStates[key]
        if (!gateway || gateway.status !== 'reminded') return
        if (cancelIntents.has(key)) return
      }

      let silentSeed: CreditOutcomeSeed | undefined
      if (silent) {
        const known = liveAccounts.get(accountKey)
        // A stale/disabled/excluded reading must not settle the ticket: leave it unplanned so a
        // later fresh report decides again.
        if (!known || known.stale || !creditEnabled(known) || known.nextResetCreditId !== creditId) return
        const knownExpires = Date.parse(known.resetCreditsExpiresAt ?? '')
        if (!Number.isFinite(knownExpires) || knownExpires <= now()) return
        // Never start before the five-minute window (clock skew or a replayed plan).
        if (now() < knownExpires - AUTO_REDEEM_LEAD) {
          armCreditCheck(key, knownExpires - AUTO_REDEEM_LEAD)
          return
        }
        // Cheap margin guard: a doomed redemption is skipped without spending a refresh.
        if (knownExpires - now() < AUTO_REDEEM_MARGIN) {
          await finalizeCredit(key, 'skipped', AUTOMATION_HISTORY_DETAILS.creditSkippedNoTime, 'skipped', 'codex_credit_redeem',
            seedFor(known, knownExpires))
          return
        }
        silentSeed = seedFor(known, knownExpires)
      }

      let report: LimitsReport
      try { report = await refreshForDecision() } catch (error) {
        if (stopped) return
        // The plan changed while refreshing: a terminal failure here would block the new plan.
        if (silent ? !silentCreditPlan() : settings.codexAutoRedeem.leadMinutes === 0) return
        if (!silent && cancelIntents.has(key)) return
        const detail = creditFailureSummary(error)
        if (silent) {
          if (!silentSeed) return
          await finalizeCredit(key, 'failed', detail, 'failed', 'codex_credit_redeem', silentSeed)
        } else {
          await finalizeCredit(key, 'failed', detail, 'failed', 'codex_credit_redeem')
        }
        options.notify?.({ title: 'Codex 重置券自动使用失败', body: '实时复检失败，已停止自动使用。', tone: 'failure' })
        return
      }
      if (stopped) return

      // Every await above is a cancellation/settings/quit boundary.
      if (silent) {
        if (store.get().creditStates[key] || !silentCreditPlan()) return
      } else {
        const stillReminded = store.get().creditStates[key]
        if (!stillReminded || stillReminded.status !== 'reminded') return
        if (cancelIntents.has(key)) return
      }

      const account = liveCreditAccount(report, accountKey)
      if (!account || !creditEnabled(account)) return
      const expiresAt = Date.parse(account.resetCreditsExpiresAt ?? '')
      const hasUsage = account.windows.some(window => window.usedPercent > 0)
      if (silent) {
        if (account.nextResetCreditId !== creditId) return
        if (typeof account.resetCredits !== 'number' || !Number.isFinite(expiresAt)) return
        const seed = seedFor(account, expiresAt)
        if (account.resetCredits <= 0) {
          await finalizeCredit(key, 'skipped', AUTOMATION_HISTORY_DETAILS.creditSkippedUnavailable, 'skipped', 'codex_credit_redeem', seed)
          return
        }
        if (expiresAt <= now()) {
          await finalizeCredit(key, 'skipped', AUTOMATION_HISTORY_DETAILS.creditSkippedUnavailable, 'skipped', 'codex_credit_redeem', seed)
          return
        }
        // Post-refresh margin: the refresh itself may have eaten the remaining time.
        if (expiresAt - now() < AUTO_REDEEM_MARGIN) {
          await finalizeCredit(key, 'skipped', AUTOMATION_HISTORY_DETAILS.creditSkippedNoTime, 'skipped', 'codex_credit_redeem', seed)
          return
        }
        if (now() < expiresAt - AUTO_REDEEM_LEAD) {
          armCreditCheck(key, expiresAt - AUTO_REDEEM_LEAD)
          return
        }
        if (!hasUsage) {
          await finalizeCredit(key, 'skipped', AUTOMATION_HISTORY_DETAILS.creditSkippedEnough, 'skipped', 'codex_credit_redeem', seed)
          return
        }
        silentSeed = seed
      } else {
        const creditUsable = (account.resetCredits ?? 0) > 0
          && account.nextResetCreditId === creditId
          && Number.isFinite(expiresAt) && expiresAt > now()
        if (!creditUsable) {
          await finalizeCredit(key, 'skipped', AUTOMATION_HISTORY_DETAILS.creditSkippedUnavailable, 'skipped', 'codex_credit_redeem')
          return
        }
        if (!hasUsage) {
          await finalizeCredit(key, 'skipped', AUTOMATION_HISTORY_DETAILS.creditSkippedEnough, 'skipped', 'codex_credit_redeem')
          return
        }
      }

      if (!options.consumeCredit) {
        await finalizeCredit(key, 'failed', '自动重置失败', 'failed', 'codex_credit_redeem',
          silent ? silentSeed : undefined)
        return
      }

      // Write ahead: an irreversible network/CLI redemption must never be replayed from a crash.
      if (silent) {
        const seed = silentSeed
        if (!seed) return
        silentMarkers.add(key)
        try {
          await store.update(draft => {
            if (draft.creditStates[key]) return
            draft.creditStates[key] = {
              ...seed, status: 'redeemed', updatedAt: now(), detail: PENDING_REDEEM_DETAIL
            }
          })
        } catch {
          // The marker never became durable: dispatching now could be replayed after a crash.
          silentMarkers.delete(key)
          return
        }
      } else {
        await store.update(draft => {
          const row = draft.creditStates[key]
          if (!row || row.status !== 'reminded') return
          row.status = 'redeemed'
          row.detail = PENDING_REDEEM_DETAIL
          row.updatedAt = now()
        })
      }
      const written = store.get().creditStates[key]
      if (!written || written.status !== 'redeemed' || written.detail !== PENDING_REDEEM_DETAIL) {
        silentMarkers.delete(key)
        return
      }

      // Every await above is a cancellation/settings/quit boundary. Recheck before dispatch.
      if (stopped) {
        await releasePendingRedemption(key, silent)
        return
      }
      if (!silent && cancelIntents.has(key)) return
      if (silent && !silentCreditPlan()) {
        await releasePendingRedemption(key, true)
        // `settingsChanged` reconciled against the temporary terminal marker, so nothing re-armed
        // this key. Re-plan the newest report; the settings-version guard keeps it to one rerun.
        requeueCreditReconcile()
        return
      }
      const launch = liveAccounts.get(accountKey)
      if (!launch || launch.stale || !creditEnabled(launch)) {
        await releasePendingRedemption(key, silent)
        return
      }
      const launchExpires = Date.parse(launch.resetCreditsExpiresAt ?? '')
      const launchCreditUsable = launch.nextResetCreditId === creditId
        && (launch.resetCredits ?? 0) > 0
        && Number.isFinite(launchExpires) && launchExpires > now()
      if (!launchCreditUsable) {
        await finalizeCredit(key, 'skipped', AUTOMATION_HISTORY_DETAILS.creditSkippedUnavailable, 'skipped', 'codex_credit_redeem',
          silent ? silentSeed : undefined)
        return
      }
      if (!launch.windows.some(window => window.usedPercent > 0)) {
        await finalizeCredit(key, 'skipped', AUTOMATION_HISTORY_DETAILS.creditSkippedEnough, 'skipped', 'codex_credit_redeem',
          silent ? silentSeed : undefined)
        return
      }
      if (silent) {
        // The marker write is another await: a revised ticket must not be consumed early…
        if (now() < launchExpires - AUTO_REDEEM_LEAD) {
          await releasePendingRedemption(key, true)
          armCreditCheck(key, launchExpires - AUTO_REDEEM_LEAD)
          return
        }
        // …and never with less than the safety margin left (SPEC-015 §4.4: skip **and** record).
        if (launchExpires - now() < AUTO_REDEEM_MARGIN) {
          await finalizeCredit(key, 'skipped', AUTOMATION_HISTORY_DETAILS.creditSkippedNoTime, 'skipped', 'codex_credit_redeem',
            silentSeed)
          return
        }
      }
      if (stopped) {
        await releasePendingRedemption(key, silent)
        return
      }

      const displayName = maskAccountName(launch.displayName)
      dispatchedCredits.add(key)
      try {
        const consumed = await options.consumeCredit(launch.id, creditId)
        const outcome = typeof consumed === 'string' ? consumed : consumed.outcome
        const remainingCredits = typeof consumed === 'string' ? undefined : consumed.remainingCredits
        if (outcome === 'reset' || outcome === 'alreadyRedeemed') {
          const detail = outcome === 'alreadyRedeemed'
            ? AUTOMATION_HISTORY_DETAILS.creditAlreadyRedeemed
            : typeof remainingCredits === 'number' && Number.isInteger(remainingCredits)
              && remainingCredits >= 0 && remainingCredits <= 9999
              ? `${AUTOMATION_HISTORY_DETAILS.creditRedeemed}，剩余 ${remainingCredits} 张`
              : AUTOMATION_HISTORY_DETAILS.creditRedeemed
          await finalizeCredit(key, 'redeemed', detail, 'ok', 'codex_credit_redeem')
          options.notify?.({
            title: '已自动使用 Codex 重置券',
            body: `${displayName} · ${outcome === 'alreadyRedeemed' ? '已确认使用' : '额度已重置'}`,
            tone: 'success'
          })
        } else {
          await finalizeCredit(key, 'skipped',
            outcome === 'noCredit' ? AUTOMATION_HISTORY_DETAILS.creditSkippedUnavailable : AUTOMATION_HISTORY_DETAILS.creditSkippedEnough, 'skipped', 'codex_credit_redeem')
        }
      } catch (error) {
        const detail = creditFailureSummary(error)
        await finalizeCredit(key, 'failed', detail, 'failed', 'codex_credit_redeem')
        options.notify?.({ title: 'Codex 重置券自动使用失败', body: `${displayName} · ${detail}`, tone: 'failure' })
      } finally {
        dispatchedCredits.delete(key)
        silentMarkers.delete(key)
      }
    })
  }

  async function finalizeCredit(
    key: string,
    status: PersistedCreditState['status'],
    detail: string | undefined,
    outcome: AutomationHistoryEntry['outcome'],
    kind: AutomationHistoryEntry['kind'],
    /** Row template for outcomes that never had a reminder (`leadMinutes: 0`). */
    seed?: CreditOutcomeSeed
  ): Promise<void> {
    clearTimer(`credit:${key}`)
    silentMarkers.delete(key)
    const { accountKey } = parseCreditKey(key)
    let displayName = '账号'
    await store.update(draft => {
      const existing = draft.creditStates[key]
      if (!existing && !seed) return
      if (existing) {
        // A user cancellation always wins; a terminal result is never rewritten by a late callback.
        if (existing.status === 'cancelled' && status !== 'cancelled') return
        if (status !== 'cancelled' && isTerminal(existing.status)
          && !(existing.status === 'redeemed' && existing.detail === PENDING_REDEEM_DETAIL)) return
        existing.status = status
        existing.updatedAt = now()
        if (detail === undefined) delete existing.detail
        else existing.detail = detail
        displayName = existing.displayName
      } else if (seed) {
        draft.creditStates[key] = {
          ...seed, status, updatedAt: now(), ...(detail === undefined ? {} : { detail })
        }
        displayName = seed.displayName
      }
      addHistory(draft, {
        kind, provider: 'codex', displayName,
        targetLabel: 'Codex 重置券', outcome, ...(detail ? { detail } : {}),
        windowLabel: '自动重置', trigger: 'scheduled'
      }, accountKey)
    })
    emit()
  }

  async function restorePendingCredit(key: string): Promise<void> {
    await store.update(draft => {
      const credit = draft.creditStates[key]
      if (!credit || credit.status !== 'redeemed' || credit.detail !== PENDING_REDEEM_DETAIL) return
      credit.status = 'reminded'
      delete credit.detail
      credit.updatedAt = now()
    })
  }

  /** Undo a write-ahead marker that never reached the consumer: nothing irreversible happened. */
  async function releasePendingRedemption(key: string, silent: boolean): Promise<void> {
    silentMarkers.delete(key)
    if (!silent) {
      await restorePendingCredit(key)
      return
    }
    // A silent marker has no reminder to fall back to: drop it so a later report re-plans, and
    // never let it surface as (or turn into) a `reminded` row the user never saw.
    await store.update(draft => {
      const credit = draft.creditStates[key]
      if (!credit || credit.status !== 'redeemed' || credit.detail !== PENDING_REDEEM_DETAIL) return
      delete draft.creditStates[key]
    })
  }

  async function cancelAutoRedeem(accountKey: string, creditId: string): Promise<AutomationSnapshot> {
    const key = creditKey(accountKey, creditId)
    const row = store.get().creditStates[key]
    // SPEC-015 §4.4: only a reminder the user actually saw is cancellable. A `leadMinutes: 0`
    // ticket is never surfaced, so a guessed key must not poison its plan or write a record.
    const cancellable = row?.status === 'reminded'
      || (row?.status === 'redeemed' && row.detail === PENDING_REDEEM_DETAIL && !silentMarkers.has(key))
    if (!cancellable) return buildSnapshot()
    // Synchronous intent: a redemption still awaiting its write-ahead must see this before dispatch.
    cancelIntents.add(key)
    await store.update(draft => {
      const credit = draft.creditStates[key]
      if (!credit || dispatchedCredits.has(key)) return
      if (credit.status === 'cancelled') return
      const pending = credit.status === 'reminded'
        || (credit.status === 'redeemed' && credit.detail === PENDING_REDEEM_DETAIL)
      if (!pending) return
      credit.status = 'cancelled'
      credit.updatedAt = now()
      credit.detail = '用户取消本次自动使用'
      addHistory(draft, {
        kind: 'codex_credit_cancel', provider: 'codex', displayName: credit.displayName,
        targetLabel: 'Codex 重置券', outcome: 'cancelled', detail: AUTOMATION_HISTORY_DETAILS.creditCancelled,
        windowLabel: '自动重置', trigger: 'user'
      }, accountKey)
    })
    clearTimer(`credit:${key}`)
    emit()
    return buildSnapshot()
  }

  async function loadSettings(): Promise<AutomationSettings> {
    try {
      return cloneSettings(await options.getSettings())
    } catch {
      return cloneSettings(DEFAULT_SETTINGS)
    }
  }

  const ready: Promise<void> = (async () => {
    await store.load()
    if (!settingsTouched) settings = await loadSettings()
    // A process that died between the write-ahead marker and the result must not retry blindly.
    if (Object.values(store.get().creditStates).some(credit => credit.detail === PENDING_REDEEM_DETAIL)) {
      await store.update(draft => {
        for (const [key, credit] of Object.entries(draft.creditStates)) {
          if (credit.detail !== PENDING_REDEEM_DETAIL) continue
          credit.status = 'failed'
          credit.detail = '上次自动使用结果未知，已停止重试'
          credit.updatedAt = now()
          // SPEC 020 §4.1.3: the crash-truncated result also leaves one readable history row.
          addHistory(draft, {
            kind: 'codex_credit_redeem', provider: 'codex', displayName: credit.displayName,
            targetLabel: 'Codex 重置券', outcome: 'failed', detail: AUTOMATION_HISTORY_DETAILS.creditInterrupted,
            windowLabel: '自动重置', trigger: 'scheduled'
          }, parseCreditKey(key).accountKey)
        }
      })
    }
    booted = true
    const bootstrap = initialReport ?? options.getReport?.()
    if (bootstrap) {
      rememberReport(bootstrap)
      if (!bootstrap.refreshing) enqueueProcess(bootstrap)
    }
    emit()
  })()

  return {
    ready,
    start(): void {
      if (started) return
      started = true
      void ready.then(() => emit()).catch(() => undefined)
    },
    async stop(): Promise<void> {
      stopped = true
      releaseStop()
      retryEpisodes.clear()
      cancelIntents.clear()
      rerunCredits.clear()
      for (const key of [...timerHandles.keys()]) clearTimer(key)
      await ready.catch(() => undefined)
      await reportQueue.catch(() => undefined)
      await Promise.allSettled([...pendingJobs])
      await store.flush()
    },
    observe,
    async idle(): Promise<void> {
      await ready.catch(() => undefined)
      for (let round = 0; round < 50; round += 1) {
        await reportQueue
        if (!pendingJobs.size) {
          await Promise.resolve()
          if (!pendingJobs.size) return
        }
        await Promise.allSettled([...pendingJobs])
      }
    },
    async settingsChanged(next?: AutomationSettings): Promise<void> {
      settingsTouched = true
      settings = next ? cloneSettings(next) : await loadSettings()
      settingsVersion += 1
      // Hide disabled/excluded reminders immediately, before any probe work.
      emit()
      clearTimer('reset-refresh')
      for (const key of [...timerHandles.keys()]) {
        if (key.startsWith('credit:') || key.startsWith('wakeup-retry:')) clearTimer(key)
      }
      if (latestSettled) {
        await enqueueProcess(latestSettled)
        reconcileRetryEpisodes(now())
      } else {
        reconcileRetryEpisodes(now())
      }
      emit()
    },
    getSnapshot: buildSnapshot,
    cancelAutoRedeem,
    async clearHistory(): Promise<AutomationSnapshot> {
      // SPEC 020 §4.1.4: history only; cooldowns and credit states keep running.
      await store.clearHistory()
      emit()
      return buildSnapshot()
    },
    dismissCreditReminder(): void {
      pendingKeys = new Set(buildSnapshot().pendingCredits.map(item => `${item.accountKey}:${item.creditId}`))
      for (const key of pendingKeys) dismissedKeys.add(key)
      options.dismissReminder?.()
    }
  }
}
