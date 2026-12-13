import { setTimeout as sleep } from 'node:timers/promises'
import { pathKey } from '../accounts/discovery'
import { identityKey } from '../accounts/identities'
import type { AccountView, ConsumeResetCreditOutcome, ConsumeResetCreditResult, LimitAccountIssue, LimitAccountReading, LimitsProbeContext, LimitsProbeResult, LimitsRefreshOptions, LimitsReport } from '../../shared/limitsTypes'
import type { DiscoveredAccount, UsageProviderKind } from '../../shared/types'
import { createLimitsCache } from './limitsCache'
import { waitForAntigravityRenewals } from './probes/antigravity'

type Probe = (account: DiscoveredAccount, context: LimitsProbeContext) => Promise<LimitsProbeResult>
/** Mirrors `accounts.listInternal` discovery options (SPEC 019 §2.2.2). */
export interface LimitsDiscoveryOptions {
  credentialScope?: object
  freshCredential?: boolean
}
interface Options {
  discover: (options?: LimitsDiscoveryOptions) => Promise<DiscoveredAccount[]>
  probes: Record<UsageProviderKind, Probe>
  readCredential: LimitsProbeContext['readCredential']
  getManualApiKey: (account: DiscoveredAccount) => Promise<string | undefined>
  recordIdentity?: (account: DiscoveredAccount, email?: string) => Promise<void>
  onUpdate: (report: LimitsReport) => void
  fetch?: typeof globalThis.fetch
  now?: () => number
  timeoutMs?: number
  intervalMs?: number
  userData?: string
  consumeCodexCredit?: (account: DiscoveredAccount, context: LimitsProbeContext, creditId?: string, exact?: boolean) => Promise<ConsumeResetCreditOutcome>
  resetRecheckDelaysMs?: readonly number[]
  progressThrottleMs?: number
  /** Maximum concurrent `agy` CLI probe processes; active accounts are scheduled first. */
  antigravityConcurrency?: number
  /** SPEC 023 §2.2.2: how long an inactive Antigravity account stays out of the probe queue. */
  inactiveAntigravityCooldownMs?: number
  /** SPEC 023 §2.2.3: random stagger applied before a non-active Antigravity probe. */
  antigravityInactiveDelayMs?: () => number
  /** Abortable sleep used for the stagger; a test seam so the 3–6 s wait never runs for real. */
  delay?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** Compare-and-swap write-back for sandbox-rotated provider credentials (SPEC 018 §2.1.1). */
  updateCredential?: LimitsProbeContext['updateCredential']
}

const rank = { native: 0, manual: 1 }
/** SPEC 023 §2.2.1: inactive Antigravity probes are strictly serialized (peak 1). */
const MAX_ANTIGRAVITY_CONCURRENCY = 1
/** SPEC 023 §2.2.2: an inactive Antigravity account is re-probed at most once per 10 minutes. */
const INACTIVE_ANTIGRAVITY_COOLDOWN_MS = 10 * 60_000
/** SPEC 023 §2.2.3: 3–6 second random stagger between non-active Antigravity probes. */
const INACTIVE_ANTIGRAVITY_DELAY_MIN_MS = 3_000
const INACTIVE_ANTIGRAVITY_DELAY_MAX_MS = 6_000
type Reading = {
  data: LimitAccountReading
  identity: string
}
type Snapshot = {
  readings: Map<string, Reading>
  issues: Map<string, LimitAccountIssue>
}

async function deadline<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    run().then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
  })
}

export interface ProbeLimiter {
  /**
   * `task` receives `retain`, which registers a cleanup that keeps the slot occupied after the
   * task's own promise settles. Used when a sandbox still holds plaintext: the result may fail
   * immediately, but no new process may take the slot until the scrub finishes.
   */
  run<T>(
    task: (retain: (cleanup: Promise<unknown>) => void) => Promise<T>,
    options?: { signal?: AbortSignal; priority?: boolean }
  ): Promise<T>
  active(): number
  queued(): number
}

/**
 * Bounded probe scheduler (SPEC 019 §2.2.3). At most `max` CLI processes run at once; higher
 * priority (the active Antigravity account) jumps ahead of waiting work. A queued task is
 * dropped as soon as its signal aborts, so a superseded refresh never occupies a slot.
 *
 * A task may retain its slot past its own result (SPEC 020 §2.4): the slot is only handed to
 * the next probe once every registered cleanup has settled, so a leaked sandbox is counted as
 * one of the `max` live units.
 */
export function createProbeLimiter(max: number): ProbeLimiter {
  const limit = Math.max(1, Math.floor(max))
  interface Waiting {
    priority: boolean
    signal?: AbortSignal
    start: () => void
    fail: (reason: unknown) => void
    abort: () => void
  }
  let running = 0
  let scheduled = false
  const queue: Waiting[] = []

  function pump(): void {
    while (running < limit && queue.length) {
      const index = queue.findIndex(entry => entry.priority)
      const [entry] = queue.splice(index === -1 ? 0 : index, 1)
      if (entry.signal) entry.signal.removeEventListener('abort', entry.abort)
      if (entry.signal?.aborted) {
        entry.fail(entry.signal.reason)
        continue
      }
      running += 1
      entry.start()
    }
  }

  /**
   * Admission is batched on a microtask: every probe a refresh enqueues in one tick is visible
   * together, so the active account wins a free slot instead of losing to discovery order.
   */
  function schedule(): void {
    if (scheduled) return
    scheduled = true
    void Promise.resolve().then(() => { scheduled = false; pump() })
  }

  return {
    run(task, options = {}) {
      const { signal, priority = false } = options
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason)
          return
        }
        const entry: Waiting = {
          priority,
          ...(signal ? { signal } : {}),
          start: () => {
            let settled = false
            let holds = 0
            let released = false
            const release = (): void => {
              if (released) return
              released = true
              running -= 1
              schedule()
            }
            const retain = (cleanup: Promise<unknown>): void => {
              holds += 1
              void Promise.resolve(cleanup).catch(() => undefined).then(() => {
                holds -= 1
                if (settled && holds === 0) release()
              })
            }
            // A synchronous throw must still release the slot, and a retained cleanup keeps it.
            Promise.resolve().then(() => task(retain)).then(resolve, reject).finally(() => {
              settled = true
              if (holds === 0) release()
            })
          },
          fail: reject,
          abort: () => {
            const index = queue.indexOf(entry)
            if (index === -1) return
            queue.splice(index, 1)
            reject(signal?.reason)
          }
        }
        signal?.addEventListener('abort', entry.abort, { once: true })
        queue.push(entry)
        schedule()
      })
    },
    active: () => running,
    queued: () => queue.length
  }
}

export function createLimitsService({
  discover, probes, readCredential, getManualApiKey, recordIdentity, onUpdate,
  fetch = globalThis.fetch, now = Date.now, timeoutMs = 60_000, intervalMs = 300_000, userData,
  consumeCodexCredit, resetRecheckDelaysMs = [0, 1000, 2000, 4000], progressThrottleMs = 120,
  antigravityConcurrency = MAX_ANTIGRAVITY_CONCURRENCY,
  inactiveAntigravityCooldownMs = INACTIVE_ANTIGRAVITY_COOLDOWN_MS,
  antigravityInactiveDelayMs = () => INACTIVE_ANTIGRAVITY_DELAY_MIN_MS
    + Math.random() * (INACTIVE_ANTIGRAVITY_DELAY_MAX_MS - INACTIVE_ANTIGRAVITY_DELAY_MIN_MS),
  delay = (ms: number, signal?: AbortSignal) => signal
    ? sleep(ms, undefined, { signal })
    : sleep(ms, undefined),
  updateCredential
}: Options) {
  const readings = new Map<string, Reading>()
  const issues = new Map<string, LimitAccountIssue>()
  const cache = userData === undefined ? undefined : createLimitsCache(userData)
  let report: LimitsReport = { accounts: [], checkedAt: null, refreshing: false }
  let inFlight: {
    controller: AbortController
    result: Promise<LimitsReport>
    includeInactiveAntigravity: boolean
    includeAccountIds: Set<string>
  } | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let accountViews: Map<string, AccountView> | undefined
  const resetting = new Set<string>()
  const runningProbes = new Set<Promise<LimitsProbeResult>>()
  const lifetime = new AbortController()
  let switching = false
  let switchDone: Promise<void> | undefined
  let automationActive = false
  let refreshDeferred = false
  let deferredIncludeInactiveAntigravity = false
  let deferredIncludeAccountIds = new Set<string>()
  let claudeSnapshots: Promise<LimitsReport> | undefined
  let automationTail: Promise<unknown> = Promise.resolve()
  const manualRedemptions = new Set<Promise<ConsumeResetCreditResult>>()
  // One shared scheduler: a superseding refresh queues behind the slots the old one still holds.
  // SPEC 023 §2.2.1 locks the cap to a single `agy` process even if a caller asks for more.
  const agyLimiter = createProbeLimiter(Math.min(MAX_ANTIGRAVITY_CONCURRENCY, antigravityConcurrency))
  /** SPEC 023 §2.2.2: in-memory attempt clock per inactive Antigravity `account.id`. */
  const inactiveAntigravityLastAttempt = new Map<string, number>()

  function publish(refreshing: boolean, checkedAt = report.checkedAt, source: Snapshot = { readings, issues }): LimitsReport {
    const groups = new Map<string, Reading>()
    for (const reading of source.readings.values()) {
      const prev = groups.get(reading.identity)
      if (!prev || Number(prev.data.stale) > Number(reading.data.stale)
        || (prev.data.stale === reading.data.stale && rank[prev.data.origin] < rank[reading.data.origin])) {
        groups.set(reading.identity, reading)
      }
    }
    const fresh = [...source.readings.values()].filter(({ data }) => !data.stale)
    const visibleIssues = [...source.issues.values()].filter(issue => !fresh.some(({ data, identity }) =>
      data.id !== issue.id && data.provider === issue.provider
      && ((data.displayName !== '未知账号' && data.displayName !== '正在识别…' && data.displayName === issue.displayName)
        || identity === source.readings.get(issue.id)?.identity)))
    report = {
      accounts: [...groups.values()].map(({ data }) => data),
      ...(visibleIssues.length ? { issues: visibleIssues } : {}),
      refreshing, checkedAt
    }
    onUpdate(report)
    return report
  }

  function applyReading(store: Snapshot, original: DiscoveredAccount, latest: DiscoveredAccount, result: LimitsProbeResult, before: Reading | undefined, checkedAt: string): void {
    const { id, displayName, origin, provider, current, canSwitch } = latest
    let prev = before
    if (current && before?.data.displayName !== displayName) {
      store.readings.delete(id)
      prev = undefined
    }
    if (result.kind === 'failed') {
      store.issues.set(id, { id, displayName, origin, provider, reason: result.reason ?? 'failed', cached: Boolean(prev) })
    } else {
      store.issues.delete(id)
    }
    if (result.kind === 'ok' && result.windows.length) {
      const fallback = original.dataDir ?? original.credentialPath ?? original.credentialPaths?.[0]
      const identity = latest.email ? `${provider}:email:${identityKey(latest.email)}`
        : result.fingerprint ? `${provider}:fp:${result.fingerprint}`
        : prev?.identity ?? `${provider}:path:${fallback ? pathKey(fallback) : id}`
      store.readings.set(id, {
        identity,
        data: {
          id, displayName, origin, provider, current, canSwitch, windows: result.windows, plan: result.plan, resetCredits: result.resetCredits,
          resetCreditsExpiresAt: result.resetCreditsExpiresAt, nextResetCreditId: result.nextResetCreditId,
          checkedAt, stale: false,
          previous: prev?.identity === identity ? { checkedAt: prev.data.checkedAt, windows: prev.data.windows } : undefined
        }
      })
    } else if (result.kind === 'failed' && prev) {
      store.readings.set(id, { ...prev, data: { ...prev.data, displayName, current, canSwitch, stale: true } })
    } else {
      store.readings.delete(id)
    }
  }

  async function hydrate(): Promise<void> {
    if (!cache) return
    const entries = await cache.load()
    if (!entries.length) return
    let active: ReadonlyMap<string, Pick<AccountView, 'provider' | 'origin' | 'displayName' | 'current' | 'canSwitch'>> | undefined = accountViews
    if (!active) {
      try {
        const discovered = await discover()
        active = accountViews ?? new Map(discovered.filter(account => account.enabled).map(account => [account.id, account]))
      } catch {
        active = accountViews
      }
    }
    if (!active) return
    let checkedAt: string | null = null
    for (const { id, identity, data } of entries) {
      const account = active.get(id)
      if (!account || account.provider !== data.provider || account.origin !== data.origin) continue
      if (account.current && account.displayName !== data.displayName) continue
      readings.set(id, { identity, data: { ...data, displayName: account.displayName, current: account.current, canSwitch: account.canSwitch, stale: true } })
      if (checkedAt === null || data.checkedAt > checkedAt) checkedAt = data.checkedAt
    }
    if (readings.size) publish(false, checkedAt)
    await cache.save(readings)
  }

  const ready = hydrate()

  /** One provider probe under a timeout signal, tracked so switch/quit can drain it. */
  function runProbe(
    account: DiscoveredAccount, timeout: AbortSignal,
    retain?: (cleanup: Promise<unknown>) => void
  ): Promise<LimitsProbeResult> {
    const source = account.credentialSource ?? account
    const job = (async () => {
      const manualApiKey = await getManualApiKey(source)
      timeout.throwIfAborted()
      return probes[account.provider](source, {
        signal: timeout, fetch, readCredential, manualApiKey,
        ...(updateCredential ? { updateCredential } : {}),
        ...(retain ? { retainSlot: retain } : {}),
        reportEmail: recordIdentity ? async email => {
          timeout.throwIfAborted()
          await recordIdentity(account, email)
        } : undefined
      })
    })()
    runningProbes.add(job)
    const forget = () => { runningProbes.delete(job) }
    void job.then(forget, forget)
    return job
  }

  async function run(
    controller: AbortController, includeInactiveAntigravity: boolean, includeAccountIds: ReadonlySet<string>
  ): Promise<LimitsReport> {
    const signal = controller.signal
    publish(true)
    let progressTimer: ReturnType<typeof setTimeout> | undefined
    let overlay: () => Snapshot = () => ({ readings, issues })
    const cancelProgress = () => {
      if (progressTimer !== undefined) {
        clearTimeout(progressTimer)
        progressTimer = undefined
      }
    }
    const scheduleProgress = () => {
      if (progressTimer !== undefined) return
      progressTimer = setTimeout(() => {
        progressTimer = undefined
        if (!signal.aborted) publish(true, report.checkedAt, overlay())
      }, progressThrottleMs)
      progressTimer.unref()
    }
    try {
      // One snapshot scope for this cycle: the reconciliation pass reuses the first CredMan read.
      const discovery: LimitsDiscoveryOptions = { credentialScope: {} }
      const accounts = (await discover(discovery)).filter(account => account.enabled)
      const activeIds = new Set(accounts.map(account => account.id))
      signal.throwIfAborted()
      let pruned = false
      for (const id of readings.keys()) if (!activeIds.has(id)) pruned = readings.delete(id) || pruned
      for (const id of issues.keys()) if (!activeIds.has(id)) pruned = issues.delete(id) || pruned
      if (pruned) {
        void cache?.save(readings)
        publish(true)
      }
      // Progressive results live in a staged copy; the live maps stay untouched so the final
      // pass keeps the original discovery-order insertion and delete-then-insert semantics.
      const staged: Snapshot = { readings: new Map(readings), issues: new Map(issues) }
      const touched = new Set<string>()
      overlay = () => {
        const merge = <T>(base: Map<string, T>, next: Map<string, T>): Map<string, T> => {
          const merged = new Map<string, T>()
          for (const [id, value] of base) {
            if (!touched.has(id)) merged.set(id, value)
            else {
              const stagedValue = next.get(id)
              if (stagedValue !== undefined) merged.set(id, stagedValue)
            }
          }
          for (const account of accounts) {
            if (!touched.has(account.id) || base.has(account.id)) continue
            const stagedValue = next.get(account.id)
            if (stagedValue !== undefined) merged.set(account.id, stagedValue)
          }
          return merged
        }
        return { readings: merge(readings, staged.readings), issues: merge(issues, staged.issues) }
      }
      const skipsInactiveAntigravity = (account: DiscoveredAccount): boolean =>
        account.provider === 'antigravity' && account.current !== true
        && account.currentCredential === undefined && !includeInactiveAntigravity
        && !includeAccountIds.has(account.id)
      const isInactiveAntigravity = (account: DiscoveredAccount): boolean =>
        account.provider === 'antigravity' && account.current !== true
        && account.currentCredential === undefined
      /** Counts every `agy` probe already started in this refresh (active or inactive). */
      let agyStarted = 0
      const results = await Promise.all(accounts.map(async (account): Promise<{ account: DiscoveredAccount; result: LimitsProbeResult | null }> => {
        // Background polls keep a managed Antigravity account's cache and only the accounts page,
        // tray button or a targeted automation recheck (`includeAccountIds`) asks for it.
        if (skipsInactiveAntigravity(account)) return { account, result: null }
        const inactiveAgy = isInactiveAntigravity(account)
        if (inactiveAgy) {
          // SPEC 023 §2.2.2: a recent attempt keeps the cached reading without launching `agy`.
          const lastAttempt = inactiveAntigravityLastAttempt.get(account.id)
          if (lastAttempt !== undefined && now() - lastAttempt < inactiveAntigravityCooldownMs) {
            return { account, result: null }
          }
        }
        let result: LimitsProbeResult
        let started = false
        try {
          if (account.provider === 'antigravity') {
            // Bounded `agy` concurrency; the live account goes first when slots are contended.
            // The slot outlives a failed result when the probe retains it for a sandbox scrub.
            result = await agyLimiter.run(async retain => {
              // SPEC 023 §2.2.3: the first AGY probe of a refresh starts immediately; every later
              // non-active probe waits a random 3–6 s. The wait honours the external abort and is
              // deliberately outside the per-probe `timeoutMs` budget below.
              if (inactiveAgy && agyStarted > 0) {
                await delay(Math.max(0, antigravityInactiveDelayMs()), signal)
              }
              signal.throwIfAborted()
              agyStarted += 1
              started = true
              const timeout = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
              const probe = runProbe(account, timeout, retain)
              try {
                return await deadline(timeout, () => probe)
              } catch (error) {
                // Never hand the single slot to the next `agy` until this process really settled.
                await probe.catch(() => undefined)
                throw error
              }
            }, {
              signal,
              priority: account.current === true || account.currentCredential !== undefined
            })
          } else {
            const timeout = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
            result = await deadline(timeout, () => runProbe(account, timeout))
          }
        } catch {
          result = { kind: 'failed' }
        } finally {
          // SPEC 023 §2.2.2: a completed attempt restarts the cooldown; an external cancel does not.
          if (inactiveAgy && started && !signal.aborted) {
            inactiveAntigravityLastAttempt.set(account.id, now())
          }
        }
        // Accounts with an already known identity can surface before slower probes finish;
        // accounts awaiting email reconciliation stay back so their identity remains final.
        if (result !== null && !signal.aborted && (account.email || account.provider === 'opencode')) {
          applyReading(staged, account, account, result, readings.get(account.id), new Date(now()).toISOString())
          touched.add(account.id)
          scheduleProgress()
        }
        return { account, result }
      }))
      signal.throwIfAborted()
      cancelProgress()
      let reconciled: Map<string, DiscoveredAccount> | undefined
      if (recordIdentity && accounts.some(account => !account.email && account.provider !== 'opencode'
        && !skipsInactiveAntigravity(account))) {
        await Promise.all(results.filter(({ account, result }) => result !== null && !account.email && result.kind !== 'ok')
          .map(({ account }) => recordIdentity(account)))
        reconciled = new Map((await discover(discovery)).filter(account => account.enabled).map(account => [account.id, account]))
        signal.throwIfAborted()
      }
      const checkedAt = new Date(now()).toISOString()
      const live: Snapshot = { readings, issues }
      for (const { account, result } of results) {
        const latest = reconciled ? reconciled.get(account.id) : account
        if (!latest) {
          readings.delete(account.id)
          issues.delete(account.id)
          continue
        }
        if (result === null) {
          // A cached read keeps its checkedAt/windows/stale/previous; only labels and flags move.
          const before = readings.get(account.id)
          if (!before) continue
          if (before.data.displayName !== latest.displayName || before.data.current !== latest.current
            || before.data.canSwitch !== latest.canSwitch) {
            readings.set(account.id, {
              ...before,
              data: {
                ...before.data, displayName: latest.displayName,
                current: latest.current, canSwitch: latest.canSwitch
              }
            })
          }
          continue
        }
        applyReading(live, account, latest, result, readings.get(account.id), checkedAt)
      }
      publish(false, checkedAt)
      await cache?.save(readings)
      return report
    } catch {
      cancelProgress()
      if (signal.aborted) return report
      for (const [id, prev] of readings) readings.set(id, { ...prev, data: { ...prev.data, stale: true } })
      return publish(false, new Date(now()).toISOString())
    }
  }

  function refresh(options: LimitsRefreshOptions & { forAutomation?: boolean } = {}): Promise<LimitsReport> {
    let includeInactiveAntigravity = options.includeInactiveAntigravity === true
    const includeAccountIds = new Set(options.includeAccountIds ?? [])
    const forAutomation = options.forAutomation === true
    if (switching || lifetime.signal.aborted) return Promise.resolve(report)
    if (automationActive && !forAutomation) {
      refreshDeferred = true
      deferredIncludeInactiveAntigravity ||= includeInactiveAntigravity
      for (const id of includeAccountIds) deferredIncludeAccountIds.add(id)
      return Promise.resolve(report)
    }
    if (inFlight) {
      // A request that needs nothing the running refresh already covers joins it; anything
      // broader (all inactive accounts or new targeted ids) supersedes and re-runs the union.
      const needsMore = (includeInactiveAntigravity && !inFlight.includeInactiveAntigravity)
        || [...includeAccountIds].some(id => !inFlight!.includeAccountIds.has(id))
      if (!needsMore) return inFlight.result
      const superseded = inFlight
      if (superseded.includeInactiveAntigravity) includeInactiveAntigravity = true
      for (const id of superseded.includeAccountIds) includeAccountIds.add(id)
      inFlight = undefined
      superseded.controller.abort()
    }
    const controller = new AbortController()
    const targetIds = new Set(includeAccountIds)
    const result = ready.then(() => controller.signal.aborted
      ? report
      : run(controller, includeInactiveAntigravity, targetIds)).finally(() => {
      if (inFlight?.controller === controller) inFlight = undefined
    })
    inFlight = { controller, result, includeInactiveAntigravity, includeAccountIds: targetIds }
    return result
  }

  async function redeem(accountId: string, expectedCreditId?: string): Promise<ConsumeResetCreditResult> {
    await ready
    if (!consumeCodexCredit || lifetime.signal.aborted || switching) throw new Error('无法使用重置券，请重试。')
    const account = (await discover())
      .find(item => item.id === accountId && item.enabled && item.provider === 'codex')
    const before = readings.get(accountId)
    if (!account || !before || switching || lifetime.signal.aborted) throw new Error('此 Codex 账号不可用。')
    if (account.current && (!account.email || before.data.displayName !== account.displayName)) {
      throw new Error('当前 Codex 账号已更改，刷新额度后请重试。')
    }
    const key = before.identity
    if (resetting.has(key)) throw new Error('该账号正在重置，请稍候。')
    if ((before.data.resetCredits ?? 0) <= 0) return { outcome: 'noCredit', report }
    if (expectedCreditId !== undefined) {
      if (before.data.displayName !== account.displayName || before.data.stale ||
          before.data.nextResetCreditId !== expectedCreditId ||
          !(Date.parse(before.data.resetCreditsExpiresAt ?? '') > now())) return { outcome: 'noCredit', report }
      if (!before.data.windows.some(window => window.usedPercent > 0)) return { outcome: 'nothingToReset', report }
    }
    resetting.add(key)
    try {
      const context = {
        signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(20_000)]), fetch, readCredential,
        ...(updateCredential ? { updateCredential } : {})
      }
      const source = account.credentialSource ?? account
      const outcome = expectedCreditId === undefined
        ? await consumeCodexCredit(source, context, before.data.nextResetCreditId)
        : await consumeCodexCredit(source, context, expectedCreditId, true)
      if (outcome !== 'reset') {
        // Reconcile stale ticket information before the next confirmation is offered.
        if (inFlight) await inFlight.result
        if (!lifetime.signal.aborted) await refresh()
        return { outcome, report }
      }

      // An interval refresh may have started before redemption. Do not use it as confirmation.
      if (inFlight) await inFlight.result
      for (const wait of resetRecheckDelaysMs) {
        if (lifetime.signal.aborted) break
        if (wait > 0) await sleep(wait, undefined, { signal: lifetime.signal }).catch(() => undefined)
        if (lifetime.signal.aborted) break
        await refresh()
        const after = readings.get(accountId)?.data
        if (!after || after.stale || after.checkedAt <= before.data.checkedAt) continue
        const oldCredits = before.data.resetCredits
        const countReduced = typeof oldCredits === 'number' && typeof after.resetCredits === 'number' && after.resetCredits < oldCredits
        const resetConfirmed = before.data.windows.some(window =>
          (window.kind === 'session' || window.kind === 'weekly') && window.usedPercent > 0 &&
          after.windows.some(next => next.id === window.id && next.usedPercent === 0))
        if (countReduced && resetConfirmed) return { outcome, report }
      }
      return { outcome, report, warning: '重置券已生效，但暂时无法确认最新额度，请稍后手动刷新。' }
    } finally {
      resetting.delete(key)
    }
  }

  function consumeResetCredit(accountId: string, expectedCreditId?: string): Promise<ConsumeResetCreditResult> {
    if (expectedCreditId !== undefined) {
      if (!automationActive) return Promise.reject(new Error('无法使用重置券，请重试。'))
      return redeem(accountId, expectedCreditId)
    }
    if (automationActive) return Promise.reject(new Error('额度操作正在进行，请稍后重试。'))
    const operation = redeem(accountId)
    manualRedemptions.add(operation)
    const forget = () => { manualRedemptions.delete(operation) }
    void operation.then(forget, forget)
    return operation
  }

  function exclusiveAutomation<T>(operation: () => Promise<T>): Promise<T> {
    const task = automationTail.catch(() => undefined).then(async () => {
      // Acquire only after in-flight work drains. Holding the gate still permits
      // the operation's own fresh probe, unlike the account-switch barrier.
      while (switchDone || manualRedemptions.size || inFlight) {
        await Promise.allSettled([switchDone, ...manualRedemptions, inFlight?.result])
      }
      lifetime.signal.throwIfAborted()
      automationActive = true
      try {
        await deadline(AbortSignal.timeout(5_000), async () => {
          await Promise.allSettled(runningProbes)
          await waitForAntigravityRenewals()
        })
        lifetime.signal.throwIfAborted()
        return await operation()
      } finally {
        automationActive = false
        if (refreshDeferred) {
          const includeInactiveAntigravity = deferredIncludeInactiveAntigravity
          const includeAccountIds = [...deferredIncludeAccountIds]
          refreshDeferred = false
          deferredIncludeInactiveAntigravity = false
          deferredIncludeAccountIds = new Set()
          void refresh({ includeInactiveAntigravity, includeAccountIds })
        }
      }
    })
    automationTail = task
    return task
  }

  async function refreshForAutomation(includeAccountIds?: string[]): Promise<LimitsReport> {
    while (switchDone || inFlight) await Promise.allSettled([switchDone, inFlight?.result])
    lifetime.signal.throwIfAborted()
    const result = await refresh({
      forAutomation: true,
      ...(includeAccountIds?.length ? { includeAccountIds } : {})
    })
    lifetime.signal.throwIfAborted()
    if (result.refreshing) throw new Error('额度复检被中断。')
    return result
  }

  /**
   * Light refresh for the Claude `statusLine` snapshot watcher: only local Claude snapshots are
   * re-read (no network), other providers and inactive Antigravity accounts are left alone.
   */
  async function runClaudeSnapshots(): Promise<LimitsReport> {
    const controller = new AbortController()
    const abort = (): void => controller.abort()
    lifetime.signal.addEventListener('abort', abort, { once: true })
    const signal = controller.signal
    try {
      const accounts = (await discover()).filter(account => account.enabled && account.provider === 'claude')
      if (!accounts.length) return report
      const results = await Promise.all(accounts.map(async (account): Promise<{
        account: DiscoveredAccount
        result: LimitsProbeResult
      }> => {
        const timeout = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        try {
          return { account, result: await deadline(timeout, () => runProbe(account, timeout)) }
        } catch {
          return { account, result: { kind: 'failed' } }
        }
      }))
      signal.throwIfAborted()
      const checkedAt = new Date(now()).toISOString()
      for (const { account, result } of results) {
        if (signal.aborted) break
        applyReading({ readings, issues }, account, account, result, readings.get(account.id), checkedAt)
      }
      if (signal.aborted) return report
      publish(false, checkedAt)
      await cache?.save(readings)
      return report
    } catch {
      return report
    } finally {
      lifetime.signal.removeEventListener('abort', abort)
    }
  }

  function refreshClaudeSnapshots(): Promise<LimitsReport> {
    if (switching || lifetime.signal.aborted) return Promise.resolve(report)
    if (automationActive) {
      refreshDeferred = true
      return Promise.resolve(report)
    }
    if (claudeSnapshots) return claudeSnapshots
    const task = (async () => {
      // Never abort a running full refresh: the local snapshot read waits for it instead.
      if (inFlight) await inFlight.result.catch(() => undefined)
      if (switching || lifetime.signal.aborted) return report
      return runClaudeSnapshots()
    })()
    claudeSnapshots = task
    const forget = (): void => { if (claudeSnapshots === task) claudeSnapshots = undefined }
    void task.then(forget, forget)
    return task
  }

  return {
    ready,
    get: () => report,
    refresh: (options?: LimitsRefreshOptions) => refresh(options),
    refreshForAutomation,
    refreshClaudeSnapshots,
    exclusiveAutomation,
    consumeResetCredit,
    async exclusiveSwitch<T>(operation: () => Promise<T>): Promise<T> {
      if (switching || resetting.size || manualRedemptions.size || automationActive || lifetime.signal.aborted) {
        throw new Error('额度操作正在进行，请稍后重试。')
      }
      switching = true
      let done!: () => void
      switchDone = new Promise<void>(resolve => { done = resolve })
      try {
        await inFlight?.result
        await deadline(AbortSignal.timeout(5_000), async () => {
          await Promise.allSettled(runningProbes)
          await waitForAntigravityRenewals()
        }).catch(() => { throw new Error('额度探测尚未停止，请稍后重试。') })
        lifetime.signal.throwIfAborted()
        return await operation()
      } finally {
        switching = false
        switchDone = undefined
        done()
        if (!lifetime.signal.aborted) void refresh()
      }
    },
    start(): void {
      if (timer) return
      void refresh()
      timer = setInterval(() => void refresh(), intervalMs)
      timer.unref()
    },
    accountsChanged(accounts: AccountView[]): void {
      const next = new Map(accounts.filter(account => account.enabled).map(account => [account.id, account]))
      accountViews = next
      for (const [id, entry] of readings) {
        const account = next.get(id)
        if (!account) readings.delete(id)
        else if (account.current && account.displayName !== entry.data.displayName) readings.delete(id)
        else if (account.displayName !== entry.data.displayName || account.current !== entry.data.current
          || account.canSwitch !== entry.data.canSwitch) {
          readings.set(id, { ...entry, data: { ...entry.data, displayName: account.displayName, current: account.current, canSwitch: account.canSwitch } })
        }
      }
      for (const [id, issue] of issues) {
        const account = next.get(id)
        if (!account) issues.delete(id)
        else if (account.displayName !== issue.displayName) issues.set(id, { ...issue, displayName: account.displayName })
      }
      inFlight?.controller.abort()
      if (!switching) inFlight = undefined
      publish(true)
      void ready.then(() => cache?.save(readings))
      void refresh()
    },
    stop(): void {
      lifetime.abort()
      clearInterval(timer)
      timer = undefined
      inFlight?.controller.abort()
      inFlight = undefined
    }
  }
}
