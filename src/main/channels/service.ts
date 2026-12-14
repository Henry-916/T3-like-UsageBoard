import { createHash, randomUUID } from 'node:crypto'
import type {
  ChannelDefinition,
  ChannelEnvOverride,
  ChannelErrorCode,
  ChannelInstanceConfig,
  ChannelInstanceSource,
  ChannelInstanceState,
  ChannelIssue,
  ChannelsReport,
  QuotaMetric,
  RefreshChannelsInput,
  SaveChannelInput,
  UpdateChannelInput
} from '../../shared/channelTypes'
import { builtinDefinitions } from './builtinDefinitions'
import { createChannelsCacheStore } from './cache'
import type { ChannelsCacheStore } from './cache'
import { createChannelsConfigStore } from './configStore'
import type { ChannelsConfigStore } from './configStore'
import { ChannelCredentialError, createChannelCredentialsStore } from './credentials'
import type { ChannelCredentialsStore } from './credentials'
import { runChannelRequest } from './engine'
import { readHostEnvVar } from './env'
import { envInstanceIdFor, getHostEnvCredentialPolicy, isEnvInstanceId } from './policy'

const GLOBAL_CONCURRENCY = 4
const CHANNEL_CONCURRENCY = 2
const MIN_INTERVAL_SEC = 60
/** SPEC 025 §2.3.3: 60s → 120s → 240s → 480s, capped at the channel's interval. */
const BACKOFF_STEPS_MS = [60_000, 120_000, 240_000, 480_000] as const
const VOUCHER_TIMER_CAP_MS = 24 * 60 * 60 * 1000
const PERMANENT_FAILURES = new Set<ChannelErrorCode>(['auth_failed', 'permission_denied', 'decrypt_failed'])

type ChannelOutcome = { ok: true; metric: QuotaMetric } | { ok: false; issue: ChannelIssue }

export type ChannelsServiceErrorCode =
  | ChannelErrorCode
  | 'invalid_input'
  | 'not_found'
  | 'channel_id_immutable'
  | 'config_write_failed'

/** Safe failure for callers/IPC: the message is the code and nothing else. */
export class ChannelsServiceError extends Error {
  readonly code: ChannelsServiceErrorCode
  readonly retryAfterSec?: number
  constructor(code: ChannelsServiceErrorCode, retryAfterSec?: number, cause?: unknown) {
    super(code, cause === undefined ? undefined : { cause })
    this.name = 'ChannelsServiceError'
    this.code = code
    if (retryAfterSec !== undefined) this.retryAfterSec = retryAfterSec
  }
}

export interface ChannelsServiceDeps {
  userData: string
  fetch: typeof globalThis.fetch
  encrypt: (plain: string) => Promise<Buffer>
  decrypt: (bytes: Buffer) => Promise<string>
  onUpdated: (report: ChannelsReport) => void
  /** Defaults to the bundled definitions; tests may inject narrative fixtures. */
  definitions?: readonly ChannelDefinition[]
  now?: () => number
  /** `Math.random` in production; 0.5 disables the ±15% jitter in tests. */
  random?: () => number
  /** Fault-injection seam for the atomic channels-config write. */
  writeConfig?: (file: string, value: unknown) => Promise<void>
  /** Fault-injection seam for the channels-config read (I/O failure tests). */
  readConfig?: (file: string) => Promise<string>
  /** Host-whitelisted environment variable reader; defaults to `readHostEnvVar`. */
  readEnv?: (name: string) => string | undefined | Promise<string | undefined>
}

export interface ChannelsService {
  start: () => Promise<void>
  stop: () => void
  getReport: () => ChannelsReport
  refresh: (input?: RefreshChannelsInput) => Promise<ChannelsReport>
  saveInstance: (input: SaveChannelInput) => Promise<ChannelsReport>
  updateInstance: (input: UpdateChannelInput) => Promise<ChannelsReport>
  removeInstance: (instanceId: string) => Promise<ChannelsReport>
  saveHidden: (ids: string[]) => Promise<ChannelsReport>
}

interface InstanceRuntime {
  config: ChannelInstanceConfig
  source: ChannelInstanceSource
  /** SHA-256 fingerprint of host env credentials; null for manual instances. */
  credentialFingerprint: string | null
  /** Monotonic per-instance fence: any bump makes older in-flight results stale. */
  revision: number
  metric: QuotaMetric | null
  lastSuccessAt: string | null
  lastAttemptAt: string | null
  issue: ChannelIssue | null
  refreshing: boolean
  paused: boolean
  failures: number
  timer: ReturnType<typeof setTimeout> | null
  abort: AbortController | null
  inflight: Promise<void> | null
  /** Revision the in-flight attempt was started with; merges only within it. */
  inflightRevision: number | null
}

interface SlotWaiter {
  channelId: string
  settled: boolean
  resolve: (release: () => void) => void
  reject: (error: Error) => void
  cleanup: () => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizedHiddenChannels(ids: readonly string[], installed: ReadonlySet<string>): string[] {
  const next: string[] = []
  for (const id of ids) {
    if (typeof id !== 'string') continue
    const value = id.trim()
    if (!value || !installed.has(value) || next.includes(value)) continue
    next.push(value)
  }
  return next
}

function readCredentialInput(value: unknown): Record<string, string> {
  if (!isRecord(value)) throw new ChannelsServiceError('invalid_input')
  const credentials: Record<string, string> = {}
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw !== 'string') throw new ChannelsServiceError('invalid_input')
    credentials[key] = raw
  }
  return credentials
}

/**
 * Fills the definition's declared keys: a non-blank supplied value wins, a blank
 * one falls back to the stored secret (edit keeps the old ciphertext untouched).
 * Undeclared keys are dropped so nothing outside the definition is persisted.
 */
function mergeCredentials(
  definition: ChannelDefinition,
  provided: Record<string, string>,
  existing: Record<string, string> | null
): Record<string, string> {
  const merged: Record<string, string> = {}
  for (const field of definition.credentials) {
    const supplied = provided[field.key] ?? ''
    const value = supplied.trim().length > 0 ? supplied : existing?.[field.key]
    if (value === undefined || value.trim().length === 0) {
      if (field.required) throw new ChannelsServiceError('invalid_input')
      continue
    }
    merged[field.key] = value
  }
  return merged
}

function sameCredentials(
  definition: ChannelDefinition,
  left: Record<string, string>,
  right: Record<string, string>
): boolean {
  return definition.credentials.every((field) => (left[field.key] ?? '') === (right[field.key] ?? ''))
}

function fingerprintCredentials(channelId: string, credentials: Record<string, string>): string {
  const ordered = Object.keys(credentials)
    .sort()
    .map((key) => [key, credentials[key] ?? ''])
  return createHash('sha256').update(JSON.stringify([channelId, ordered])).digest('hex')
}

class ChannelsServiceImpl implements ChannelsService {
  readonly #definitions: ChannelDefinition[]
  readonly #installedChannelIds: string[]
  readonly #byChannelId: Map<string, ChannelDefinition>
  readonly #configStore: ChannelsConfigStore
  readonly #credentials: ChannelCredentialsStore
  readonly #cache: ChannelsCacheStore
  readonly #states = new Map<string, InstanceRuntime>()
  readonly #locks = new Map<string, Promise<unknown>>()
  readonly #activeByChannel = new Map<string, number>()
  readonly #deps: ChannelsServiceDeps
  readonly #now: () => number
  readonly #random: () => number
  readonly #readEnv: (name: string) => string | undefined | Promise<string | undefined>
  readonly #validationControllers = new Set<AbortController>()
  #hiddenChannels: string[] = []
  #envOverrides: Record<string, ChannelEnvOverride> = {}
  #checkedAt: string
  #started = false
  #stopped = false
  #startPromise: Promise<void> | null = null
  #activeRequests = 0
  #slotWaiters: SlotWaiter[] = []
  #voucherTimer: ReturnType<typeof setTimeout> | null = null
  #cachePersist: Promise<void> = Promise.resolve()

  constructor(deps: ChannelsServiceDeps) {
    this.#deps = deps
    this.#definitions = [...(deps.definitions ?? builtinDefinitions)]
    this.#installedChannelIds = this.#definitions.map((definition) => definition.id)
    this.#byChannelId = new Map(this.#definitions.map((definition) => [definition.id, definition]))
    this.#now = deps.now ?? (() => Date.now())
    this.#random = deps.random ?? (() => Math.random())
    this.#readEnv = deps.readEnv ?? readHostEnvVar
    this.#checkedAt = this.#isoNow()
    this.#configStore = createChannelsConfigStore({
      userData: deps.userData,
      knownChannelIds: this.#installedChannelIds,
      writeConfig: deps.writeConfig,
      readConfig: deps.readConfig
    })
    this.#credentials = createChannelCredentialsStore({
      userData: deps.userData,
      encrypt: deps.encrypt,
      decrypt: deps.decrypt
    })
    this.#cache = createChannelsCacheStore({
      userData: deps.userData,
      knownChannelIds: this.#installedChannelIds,
      now: this.#now
    })
  }

  async start(): Promise<void> {
    if (this.#stopped) return
    // Every caller shares one load; writes wait on this promise so a concurrent
    // IPC call can never run against the pre-load (empty) state.
    this.#startPromise ??= this.#startInternal()
    await this.#startPromise
  }

  async #startInternal(): Promise<void> {
    const snapshot = await this.#configStore.load()
    if (this.#stopped) return
    this.#hiddenChannels = [...snapshot.hiddenChannels]
    this.#envOverrides = { ...snapshot.envOverrides }
    await this.#cache.load()
    if (this.#stopped) return
    const cached = new Map(this.#cache.readings().map((reading) => [reading.instanceId, reading]))
    // An unreadable config proves nothing about which credential directories are
    // orphans; sweeping them would destroy the only copy of every secret.
    if (snapshot.healthy) {
      await this.#credentials
        .cleanupOrphans([...snapshot.instances.map((item) => item.id), ...snapshot.preservedInstanceIds])
        .catch(() => [])
    }
    await this.#syncEnvInstances(false)
    if (this.#stopped) return
    for (const config of snapshot.instances) {
      const reading = cached.get(config.id)
      this.#states.set(config.id, {
        config,
        source: 'manual',
        credentialFingerprint: null,
        revision: 1,
        metric: reading?.metric ?? null,
        lastSuccessAt: reading?.lastSuccessAt ?? null,
        lastAttemptAt: null,
        issue: null,
        refreshing: false,
        paused: false,
        failures: 0,
        timer: null,
        abort: null,
        inflight: null,
        inflightRevision: null
      })
    }
    this.#started = true
    for (const state of this.#states.values()) {
      if (state.config.enabled) this.#schedule(state, 0)
    }
    this.#publish()
  }

  stop(): void {
    if (this.#stopped) return
    this.#stopped = true
    for (const state of this.#states.values()) {
      this.#clearTimer(state)
      this.#abort(state)
    }
    for (const controller of this.#validationControllers) controller.abort()
    this.#validationControllers.clear()
    this.#failSlotWaiters()
    if (this.#voucherTimer !== null) {
      clearTimeout(this.#voucherTimer)
      this.#voucherTimer = null
    }
  }

  getReport(): ChannelsReport {
    // Reports are read outside the publish path too (IPC, tests): prune here so
    // a coupon that expired since the last broadcast can never be shown as balance.
    this.#pruneVoucherMetrics()
    const ordered = [...this.#states.values()].sort((left, right) =>
      left.source === right.source ? 0 : left.source === 'env' ? -1 : 1
    )
    const states: ChannelInstanceState[] = ordered.map((state) => ({
      instanceId: state.config.id,
      channelId: state.config.channelId,
      displayName: state.config.displayName,
      source: state.source,
      enabled: state.config.enabled,
      pinToTray: state.config.pinToTray,
      metric: state.metric,
      lastSuccessAt: state.lastSuccessAt,
      lastAttemptAt: state.lastAttemptAt,
      // The reading on screen no longer matches the latest attempt.
      stale: state.metric !== null && state.issue !== null,
      refreshing: state.refreshing,
      issue: state.issue
    }))
    return {
      definitions: [...this.#definitions],
      installedChannelIds: [...this.#installedChannelIds],
      states,
      hiddenChannels: [...this.#hiddenChannels],
      checkedAt: this.#checkedAt,
      refreshing: states.some((state) => state.refreshing)
    }
  }

  async refresh(input?: RefreshChannelsInput): Promise<ChannelsReport> {
    await this.#ensureStarted()
    if (!input?.instanceId) {
      await this.#syncEnvInstances(true)
    } else if (isEnvInstanceId(input.instanceId)) {
      const removed = await this.#syncSingleEnvInstance(input.instanceId)
      if (removed) {
        await this.#flushCache()
        this.#publish()
        return this.getReport()
      }
    }
    const targets = this.#resolveTargets(input)
    for (const state of targets) {
      state.paused = false
      state.failures = 0
      this.#clearTimer(state)
    }
    await Promise.all(targets.map((state) => this.#attempt(state, 'manual')))
    await this.#flushCache()
    this.#publish()
    return this.getReport()
  }

  async saveInstance(input: SaveChannelInput): Promise<ChannelsReport> {
    await this.#ensureStarted()
    if (!isRecord(input)) throw new ChannelsServiceError('invalid_input')
    const channelId = typeof input.channelId === 'string' ? input.channelId : ''
    const definition = this.#byChannelId.get(channelId)
    if (!definition) throw new ChannelsServiceError('invalid_input')
    const displayName = typeof input.displayName === 'string' ? input.displayName.trim() : ''
    if (!displayName) throw new ChannelsServiceError('invalid_input')
    const provided = readCredentialInput(input.credentials)
    const instanceId = typeof input.instanceId === 'string' && input.instanceId.length > 0
      ? input.instanceId
      : null
    if (instanceId !== null && isEnvInstanceId(instanceId)) throw new ChannelsServiceError('invalid_input')
    if (instanceId !== null) return await this.#editInstance(instanceId, definition, displayName, provided)
    return await this.#addInstance(definition, displayName, provided)
  }

  async updateInstance(input: UpdateChannelInput): Promise<ChannelsReport> {
    await this.#ensureStarted()
    if (!isRecord(input)) throw new ChannelsServiceError('invalid_input')
    const instanceId = typeof input.instanceId === 'string' ? input.instanceId : ''
    if (!instanceId) throw new ChannelsServiceError('invalid_input')
    return await this.#withLock(instanceId, async () => {
      const state = this.#states.get(instanceId)
      if (!state) throw new ChannelsServiceError('not_found')
      const next: ChannelInstanceConfig = { ...state.config }
      if (input.displayName !== undefined) {
        if (state.source === 'env') throw new ChannelsServiceError('invalid_input')
        const displayName = typeof input.displayName === 'string' ? input.displayName.trim() : ''
        if (!displayName) throw new ChannelsServiceError('invalid_input')
        next.displayName = displayName
      }
      if (input.enabled !== undefined) {
        if (typeof input.enabled !== 'boolean') throw new ChannelsServiceError('invalid_input')
        next.enabled = input.enabled
      }
      if (input.pinToTray !== undefined) {
        if (typeof input.pinToTray !== 'boolean') throw new ChannelsServiceError('invalid_input')
        next.pinToTray = input.pinToTray
      }
      const changed = next.displayName !== state.config.displayName ||
        next.enabled !== state.config.enabled ||
        next.pinToTray !== state.config.pinToTray
      if (changed) {
        const wasEnabled = state.config.enabled
        const disabling = wasEnabled && !next.enabled
        // Fence BEFORE the write: no response that started under the old
        // enabled/revision may land after the user asked for the change.
        if (disabling) {
          state.revision += 1
          this.#abort(state)
          this.#clearTimer(state)
        }
        try {
          if (state.source === 'env') {
            await this.#writeEnvOverride(state.config.channelId, {
              enabled: next.enabled,
              pinToTray: next.pinToTray
            })
          } else {
            await this.#writeInstanceConfig(instanceId, next)
          }
        } catch (error) {
          // The config on disk still describes the previous state: keep polling.
          if (state.config.enabled) {
            state.paused = false
            this.#schedule(state, this.#intervalDelay(state))
          }
          throw error
        }
        state.config = next
        if (!wasEnabled && next.enabled) {
          state.paused = false
          state.failures = 0
          this.#schedule(state, 0)
        }
        this.#publish()
      }
      return this.getReport()
    })
  }

  async removeInstance(instanceId: string): Promise<ChannelsReport> {
    await this.#ensureStarted()
    if (typeof instanceId !== 'string' || !instanceId || isEnvInstanceId(instanceId)) {
      throw new ChannelsServiceError('invalid_input')
    }
    return await this.#withLock(instanceId, async () => {
      const state = this.#states.get(instanceId)
      if (!state) throw new ChannelsServiceError('not_found')
      state.revision += 1
      this.#abort(state)
      this.#clearTimer(state)
      try {
        await this.#configStore.mutate((draft) => {
          const index = draft.instances.findIndex((item) => item.id === instanceId)
          if (index >= 0) draft.instances.splice(index, 1)
        })
      } catch {
        // Config still owns the instance: keep polling it rather than orphaning it.
        state.paused = false
        this.#schedule(state, this.#intervalDelay(state))
        throw new ChannelsServiceError('config_write_failed')
      }
      this.#states.delete(instanceId)
      await this.#credentials.remove(instanceId).catch(() => undefined)
      this.#cache.delete(instanceId)
      this.#scheduleVoucherTimer()
      await this.#flushCache()
      this.#publish()
      return this.getReport()
    })
  }

  async saveHidden(ids: string[]): Promise<ChannelsReport> {
    await this.#ensureStarted()
    if (!Array.isArray(ids)) throw new ChannelsServiceError('invalid_input')
    const next = normalizedHiddenChannels(ids, new Set(this.#installedChannelIds))
    try {
      await this.#configStore.mutate((draft) => { draft.hiddenChannels = next })
    } catch {
      throw new ChannelsServiceError('config_write_failed')
    }
    this.#hiddenChannels = next
    this.#publish()
    return this.getReport()
  }

  /* --------------------------------------------------------------------------------------- */

  async #addInstance(
    definition: ChannelDefinition,
    displayName: string,
    provided: Record<string, string>
  ): Promise<ChannelsReport> {
    const credentials = mergeCredentials(definition, provided, null)
    const outcome = await this.#validate(definition, credentials)
    if (this.#stopped) throw new ChannelsServiceError('unknown')
    if (!outcome.ok) throw new ChannelsServiceError(outcome.issue.code, outcome.issue.retryAfterSec)
    const instanceId = `ch-${randomUUID()}`
    try {
      await this.#credentials.write(instanceId, credentials)
    } catch {
      throw new ChannelsServiceError('unknown')
    }
    const config: ChannelInstanceConfig = {
      id: instanceId,
      channelId: definition.id,
      displayName,
      enabled: true,
      pinToTray: false
    }
    try {
      await this.#configStore.mutate((draft) => { draft.instances.push(config) })
    } catch {
      // New credential directory without a config row is an orphan: remove it now.
      await this.#credentials.remove(instanceId).catch(() => undefined)
      throw new ChannelsServiceError('config_write_failed')
    }
    const state: InstanceRuntime = {
      config,
      source: 'manual',
      credentialFingerprint: null,
      revision: 1,
      metric: null,
      lastSuccessAt: null,
      lastAttemptAt: null,
      issue: null,
      refreshing: false,
      paused: false,
      failures: 0,
      timer: null,
      abort: null,
      inflight: null,
      inflightRevision: null
    }
    this.#states.set(instanceId, state)
    this.#applyOutcome(state, state.revision, outcome)
    await this.#flushCache()
    this.#publish()
    return this.getReport()
  }

  async #editInstance(
    instanceId: string,
    definition: ChannelDefinition,
    displayName: string,
    provided: Record<string, string>
  ): Promise<ChannelsReport> {
    return await this.#withLock(instanceId, async () => {
      const state = this.#states.get(instanceId)
      if (!state) throw new ChannelsServiceError('not_found')
      // Editing must never inherit the previous channel's credentials.
      if (state.config.channelId !== definition.id) throw new ChannelsServiceError('channel_id_immutable')
      let existing: Record<string, string> | null = null
      try {
        existing = await this.#credentials.read(instanceId)
      } catch {
        existing = null
      }
      const merged = mergeCredentials(definition, provided, existing)
      const credentialChanged = existing === null || !sameCredentials(definition, merged, existing)
      if (credentialChanged) {
        // Fence before any write or validation: an old in-flight response can
        // never write a reading derived from the previous secret.
        state.revision += 1
        this.#abort(state)
      }
      const outcome = await this.#validate(definition, merged)
      if (!outcome.ok) {
        // The save failed, but the instance still exists: resume polling rather
        // than leaving it fenced with no timer.
        this.#resumeScheduling(state)
        throw new ChannelsServiceError(outcome.issue.code, outcome.issue.retryAfterSec)
      }
      if (this.#stopped) throw new ChannelsServiceError('unknown')

      let previousBytes: Buffer | null = null
      if (credentialChanged) {
        try {
          // Read the backup before touching the file: a failed backup must leave
          // the old ciphertext exactly where it is.
          previousBytes = await this.#credentials.readBytes(instanceId)
        } catch {
          this.#resumeScheduling(state)
          throw new ChannelsServiceError('unknown')
        }
        try {
          await this.#credentials.write(instanceId, merged)
        } catch {
          this.#resumeScheduling(state)
          throw new ChannelsServiceError('unknown')
        }
      }
      try {
        await this.#writeInstanceConfig(instanceId, { ...state.config, displayName })
      } catch (configError) {
        // Roll the ciphertext back so the stored secret still matches the report.
        if (credentialChanged) {
          try {
            await this.#credentials.restore(instanceId, previousBytes)
          } catch (rollbackError) {
            // Never hide an inconsistent ciphertext behind the config failure.
            this.#resumeScheduling(state)
            throw new ChannelsServiceError('config_write_failed', undefined, rollbackError)
          }
        }
        this.#resumeScheduling(state)
        throw configError instanceof ChannelsServiceError
          ? configError
          : new ChannelsServiceError('config_write_failed')
      }
      state.config = { ...state.config, displayName }
      if (credentialChanged) {
        // Fence attempts that started while this save held the instance lock,
        // so none of them can land with a reading from the old secret.
        state.revision += 1
      }
      this.#applyOutcome(state, state.revision, outcome)
      await this.#flushCache()
      this.#publish()
      return this.getReport()
    })
  }

  async #writeInstanceConfig(instanceId: string, next: ChannelInstanceConfig): Promise<void> {
    try {
      await this.#configStore.mutate((draft) => {
        const index = draft.instances.findIndex((item) => item.id === instanceId)
        if (index < 0) throw new Error('missing instance')
        draft.instances[index] = next
      })
    } catch {
      throw new ChannelsServiceError('config_write_failed')
    }
  }

  async #writeEnvOverride(channelId: string, next: ChannelEnvOverride): Promise<void> {
    try {
      await this.#configStore.mutate((draft) => {
        draft.envOverrides[channelId] = next
      })
      this.#envOverrides[channelId] = next
    } catch {
      throw new ChannelsServiceError('config_write_failed')
    }
  }

  async #resolveEnvCredentials(channelId: string): Promise<Record<string, string> | null> {
    const policy = getHostEnvCredentialPolicy(channelId)
    if (!policy) return null
    const credentials: Record<string, string> = {}
    for (const [fieldKey, envName] of Object.entries(policy.fields)) {
      let raw: string | undefined
      try {
        raw = await this.#readEnv(envName)
      } catch {
        raw = undefined
      }
      const value = typeof raw === 'string' ? raw.trim() : ''
      if (!value) return null
      credentials[fieldKey] = value
    }
    return credentials
  }

  async #syncEnvInstances(scheduleNew: boolean): Promise<void> {
    for (const definition of this.#definitions) {
      const envPolicy = getHostEnvCredentialPolicy(definition.id)
      if (!envPolicy) continue
      const instanceId = envInstanceIdFor(definition.id)
      await this.#withLock(instanceId, async () => {
        const credentials = await this.#resolveEnvCredentials(definition.id)
        if (this.#stopped) return
        const existing = this.#states.get(instanceId)
        if (credentials !== null) {
          const fingerprint = fingerprintCredentials(definition.id, credentials)
          if (existing) {
            if (existing.source !== 'env' || existing.credentialFingerprint === fingerprint) return
            this.#resetEnvCredentials(existing, fingerprint)
            if (scheduleNew && existing.config.enabled) this.#schedule(existing, 0)
            return
          }
          const override = this.#envOverrides[definition.id]
          const cachedReading = this.#cache.get(instanceId)
          const reading = cachedReading?.credentialFingerprint === fingerprint ? cachedReading : undefined
          if (cachedReading && !reading) {
            this.#cache.delete(instanceId)
            this.#queueCachePersist()
          }
          const state: InstanceRuntime = {
            config: {
              id: instanceId,
              channelId: definition.id,
              displayName: envPolicy.displayName,
              enabled: override?.enabled ?? true,
              pinToTray: override?.pinToTray ?? false
            },
            source: 'env',
            credentialFingerprint: fingerprint,
            revision: 1,
            metric: reading?.metric ?? null,
            lastSuccessAt: reading?.lastSuccessAt ?? null,
            lastAttemptAt: null,
            issue: null,
            refreshing: false,
            paused: false,
            failures: 0,
            timer: null,
            abort: null,
            inflight: null,
            inflightRevision: null
          }
          this.#states.set(instanceId, state)
          if (scheduleNew && state.config.enabled) this.#schedule(state, 0)
        } else if (existing && existing.source === 'env') {
          this.#removeEnvRuntime(instanceId)
        } else if (this.#cache.get(instanceId)) {
          this.#cache.delete(instanceId)
          this.#queueCachePersist()
        }
      })
    }
  }

  async #syncSingleEnvInstance(instanceId: string): Promise<boolean> {
    if (!this.#states.has(instanceId)) return false
    return await this.#withLock(instanceId, async () => {
      const state = this.#states.get(instanceId)
      if (!state || state.source !== 'env') return false
      const credentials = await this.#resolveEnvCredentials(state.config.channelId)
      if (this.#stopped || this.#states.get(instanceId) !== state) return false
      if (credentials === null) {
        this.#removeEnvRuntime(instanceId)
        return true
      }
      const fingerprint = fingerprintCredentials(state.config.channelId, credentials)
      if (state.credentialFingerprint !== fingerprint) {
        this.#resetEnvCredentials(state, fingerprint)
      }
      return false
    })
  }

  #clearEnvReading(state: InstanceRuntime, fingerprint: string): void {
    state.credentialFingerprint = fingerprint
    state.metric = null
    state.lastSuccessAt = null
    state.issue = null
    state.paused = false
    state.failures = 0
    this.#cache.delete(state.config.id)
    this.#scheduleVoucherTimer()
    this.#queueCachePersist()
  }

  #resetEnvCredentials(state: InstanceRuntime, fingerprint: string): void {
    state.revision += 1
    this.#abort(state)
    this.#clearTimer(state)
    state.lastAttemptAt = null
    this.#clearEnvReading(state, fingerprint)
  }

  #removeEnvRuntime(instanceId: string): void {
    const state = this.#states.get(instanceId)
    if (!state || state.source !== 'env') return
    state.revision += 1
    this.#abort(state)
    this.#clearTimer(state)
    this.#states.delete(instanceId)
    this.#cache.delete(instanceId)
    this.#scheduleVoucherTimer()
    this.#queueCachePersist()
  }

  async #validate(
    definition: ChannelDefinition,
    credentials: Record<string, string>
  ): Promise<ChannelOutcome> {
    if (this.#stopped) return { ok: false, issue: { code: 'unknown' } }
    const controller = new AbortController()
    this.#validationControllers.add(controller)
    let release: (() => void) | null = null
    try {
      // Validation is a real upstream request: it must wait for the same global
      // and per-channel slots as scheduled refreshes, and stop() must abort it.
      release = await this.#acquireSlot(definition.id, controller.signal)
      if (this.#stopped || controller.signal.aborted) {
        return { ok: false, issue: { code: 'unknown' } }
      }
      return await runChannelRequest({
        definition,
        credentials,
        fetch: this.#deps.fetch,
        signal: controller.signal,
        now: this.#now
      })
    } catch (error) {
      return { ok: false, issue: { code: this.#throwCode(error) } }
    } finally {
      release?.()
      this.#validationControllers.delete(controller)
    }
  }

  /* ---------------------------------- scheduling / attempts -------------------------------- */

  #resolveTargets(input?: RefreshChannelsInput): InstanceRuntime[] {
    const explicit = input?.instanceId
    if (typeof explicit === 'string' && explicit.length > 0) {
      const state = this.#states.get(explicit)
      if (!state) throw new ChannelsServiceError('not_found')
      return [state]
    }
    const pinnedOnly = input?.pinnedOnly === true
    return [...this.#states.values()].filter((state) =>
      state.config.enabled && (!pinnedOnly || state.config.pinToTray))
  }

  async #attempt(state: InstanceRuntime, reason: 'auto' | 'manual'): Promise<void> {
    if (this.#stopped) return
    if (!state.config.enabled && reason === 'auto') return
    const existing = state.inflight
    if (existing) {
      // Merging is valid only inside one revision. A late attempt that belongs
      // to an older revision must never swallow a fresh manual refresh.
      if (state.inflightRevision === state.revision) {
        if (reason === 'manual') await existing.catch(() => undefined)
        return
      }
    }
    const definition = this.#byChannelId.get(state.config.channelId)
    if (!definition) {
      this.#applyOutcome(state, state.revision, { ok: false, issue: { code: 'policy_denied' } })
      return
    }
    const revision = state.revision
    const controller = new AbortController()
    const previous = state.abort
    if (previous && !previous.signal.aborted) previous.abort()
    state.abort = controller
    state.refreshing = true
    state.lastAttemptAt = this.#isoNow()
    state.inflightRevision = revision
    // Broadcast the beginning too: the renderer must see the spinner even when
    // the slot queue makes the actual request start a moment later.
    this.#publish()
    const inflight = this.#run(state, revision, definition, controller).finally(() => {
      // An older attempt's finally must never erase a newer attempt's state.
      if (state.inflight === inflight) {
        state.inflight = null
        state.inflightRevision = null
        state.refreshing = false
      }
      if (state.abort === controller) state.abort = null
      this.#publish()
    })
    state.inflight = inflight
    await inflight
  }

  async #run(
    state: InstanceRuntime,
    revision: number,
    definition: ChannelDefinition,
    controller: AbortController
  ): Promise<void> {
    let outcome: ChannelOutcome | null = null
    let release: (() => void) | null = null
    let envFingerprint: string | undefined
    try {
      // Read under the same per-instance lock that guards ciphertext writes, so
      // a refresh can never decrypt a half-written credential file.
      let credentials: Record<string, string> | null
      if (state.source === 'env') {
        credentials = await this.#resolveEnvCredentials(state.config.channelId)
        if (this.#isStale(state, revision) || controller.signal.aborted) return
        if (credentials === null) {
          this.#removeEnvRuntime(state.config.id)
          return
        }
        envFingerprint = fingerprintCredentials(state.config.channelId, credentials)
        if (state.credentialFingerprint !== envFingerprint) {
          this.#clearEnvReading(state, envFingerprint)
          this.#publish()
        }
      } else {
        credentials = await this.#withLock(state.config.id, async () => {
          if (this.#isStale(state, revision) || controller.signal.aborted) return null
          return await this.#credentials.read(state.config.id)
        })
        if (credentials === null) return
      }
      release = await this.#acquireSlot(state.config.channelId, controller.signal)
      if (this.#isStale(state, revision) || controller.signal.aborted) return
      outcome = await runChannelRequest({
        definition,
        credentials,
        fetch: this.#deps.fetch,
        signal: controller.signal,
        now: this.#now
      })
    } catch (error) {
      if (this.#isStale(state, revision) || controller.signal.aborted) return
      outcome = { ok: false, issue: { code: this.#throwCode(error) } }
    } finally {
      release?.()
    }
    if (outcome) this.#applyOutcome(state, revision, outcome, envFingerprint)
  }

  /* -------------------------------------- rate limiting ------------------------------------ */

  #acquireSlot(channelId: string, signal: AbortSignal): Promise<() => void> {
    if (this.#stopped || signal.aborted) return Promise.reject(this.#abortError())
    if (this.#slotAvailable(channelId)) return Promise.resolve(this.#grantSlot(channelId))
    return new Promise<() => void>((resolve, reject) => {
      const waiter: SlotWaiter = {
        channelId,
        settled: false,
        resolve,
        reject,
        cleanup: () => undefined
      }
      const onAbort = (): void => {
        if (waiter.settled) return
        waiter.settled = true
        waiter.cleanup()
        const index = this.#slotWaiters.indexOf(waiter)
        if (index >= 0) this.#slotWaiters.splice(index, 1)
        reject(this.#abortError())
      }
      waiter.cleanup = () => signal.removeEventListener('abort', onAbort)
      signal.addEventListener('abort', onAbort, { once: true })
      this.#slotWaiters.push(waiter)
    })
  }

  #slotAvailable(channelId: string): boolean {
    return this.#activeRequests < GLOBAL_CONCURRENCY &&
      (this.#activeByChannel.get(channelId) ?? 0) < CHANNEL_CONCURRENCY
  }

  #grantSlot(channelId: string): () => void {
    this.#activeRequests += 1
    this.#activeByChannel.set(channelId, (this.#activeByChannel.get(channelId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      this.#activeRequests = Math.max(0, this.#activeRequests - 1)
      const remaining = (this.#activeByChannel.get(channelId) ?? 1) - 1
      if (remaining > 0) this.#activeByChannel.set(channelId, remaining)
      else this.#activeByChannel.delete(channelId)
      this.#pumpSlots()
    }
  }

  #pumpSlots(): void {
    if (this.#slotWaiters.length === 0) return
    const pending: SlotWaiter[] = []
    for (const waiter of this.#slotWaiters) {
      if (waiter.settled) continue
      if (!this.#slotAvailable(waiter.channelId)) {
        pending.push(waiter)
        continue
      }
      waiter.settled = true
      waiter.cleanup()
      waiter.resolve(this.#grantSlot(waiter.channelId))
    }
    this.#slotWaiters = pending
  }

  #failSlotWaiters(): void {
    const waiters = this.#slotWaiters
    this.#slotWaiters = []
    for (const waiter of waiters) {
      if (waiter.settled) continue
      waiter.settled = true
      waiter.cleanup()
      waiter.reject(this.#abortError())
    }
  }

  #abortError(): Error {
    return new Error('aborted')
  }

  #applyOutcome(
    state: InstanceRuntime,
    revision: number,
    outcome: ChannelOutcome,
    envFingerprint?: string
  ): void {
    if (this.#isStale(state, revision)) return
    if (state.source === 'env' && envFingerprint !== undefined && state.credentialFingerprint !== envFingerprint) {
      return
    }
    if (outcome.ok) {
      state.metric = outcome.metric
      state.lastSuccessAt = this.#isoNow()
      state.issue = null
      state.failures = 0
      state.paused = false
      this.#cache.set({
        instanceId: state.config.id,
        channelId: state.config.channelId,
        metric: outcome.metric,
        lastSuccessAt: state.lastSuccessAt,
        ...(state.source === 'env' && state.credentialFingerprint
          ? { credentialFingerprint: state.credentialFingerprint }
          : {})
      })
      this.#queueCachePersist()
      this.#schedule(state, this.#intervalDelay(state))
      this.#scheduleVoucherTimer()
    } else {
      state.issue = outcome.issue
      state.failures += 1
      if (PERMANENT_FAILURES.has(outcome.issue.code)) {
        // Manual refresh or a credential change is the only way back.
        state.paused = true
        this.#clearTimer(state)
      } else {
        this.#schedule(state, this.#failureDelay(state))
      }
    }
    this.#publish()
  }

  #failureDelay(state: InstanceRuntime): number {
    const issue = state.issue
    if (issue?.code === 'rate_limited' && typeof issue.retryAfterSec === 'number' && issue.retryAfterSec > 0) {
      return issue.retryAfterSec * 1_000
    }
    const index = Math.min(Math.max(state.failures, 1), BACKOFF_STEPS_MS.length) - 1
    const base = BACKOFF_STEPS_MS[index] ?? BACKOFF_STEPS_MS[BACKOFF_STEPS_MS.length - 1]!
    const capped = Math.min(base, this.#intervalDelay(state))
    // ±15% stagger keeps instances from hammering an endpoint in lockstep.
    return Math.round(capped * (0.85 + this.#random() * 0.3))
  }

  #intervalDelay(state: InstanceRuntime): number {
    const definition = this.#byChannelId.get(state.config.channelId)
    const seconds = Math.max(MIN_INTERVAL_SEC, definition?.refreshIntervalSec ?? 900)
    return seconds * 1_000
  }

  /** Re-arms polling after a failed write/validation that had fenced the instance. */
  #resumeScheduling(state: InstanceRuntime): void {
    if (this.#stopped || !state.config.enabled) return
    state.paused = false
    this.#schedule(state, this.#intervalDelay(state))
  }

  #schedule(state: InstanceRuntime, delay: number): void {
    if (this.#stopped || !this.#started) return
    this.#clearTimer(state)
    if (!state.config.enabled) return
    const wait = Math.max(0, delay)
    state.timer = setTimeout(() => {
      state.timer = null
      if (this.#stopped || !state.config.enabled || state.paused) return
      void this.#attempt(state, 'auto').catch(() => undefined)
    }, wait)
  }

  #clearTimer(state: InstanceRuntime): void {
    if (state.timer !== null) {
      clearTimeout(state.timer)
      state.timer = null
    }
  }

  #abort(state: InstanceRuntime): void {
    const controller = state.abort
    state.abort = null
    if (controller && !controller.signal.aborted) controller.abort()
  }

  #isStale(state: InstanceRuntime, revision: number): boolean {
    return this.#stopped || state.revision !== revision || this.#states.get(state.config.id) !== state
  }

  /* --------------------------------------- vouchers ---------------------------------------- */

  #scheduleVoucherTimer(): void {
    if (this.#voucherTimer !== null) {
      clearTimeout(this.#voucherTimer)
      this.#voucherTimer = null
    }
    if (this.#stopped) return
    const nowMs = this.#now()
    let next: number | null = null
    for (const state of this.#states.values()) {
      const metric = state.metric
      if (!metric || metric.kind !== 'expiring_vouchers') continue
      for (const item of metric.items) {
        const expiresAt = Date.parse(item.expiresAt)
        if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) continue
        if (next === null || expiresAt < next) next = expiresAt
      }
    }
    if (next === null) return
    // A voucher expiring in a month still needs a capped, re-armed timer.
    const delay = Math.min(next - nowMs, VOUCHER_TIMER_CAP_MS)
    this.#voucherTimer = setTimeout(() => {
      this.#voucherTimer = null
      this.#publish()
    }, Math.max(0, delay))
  }

  /** Every publish re-derives the totals, so an expired coupon never shows as balance. */
  #pruneVoucherMetrics(): void {
    const nowMs = this.#now()
    let changed = false
    for (const state of this.#states.values()) {
      const metric = state.metric
      if (!metric || metric.kind !== 'expiring_vouchers') continue
      const kept = metric.items.filter((item) => {
        const expiresAt = Date.parse(item.expiresAt)
        return Number.isFinite(expiresAt) && expiresAt > nowMs
      })
      if (kept.length === metric.items.length) continue
      const sum = (values: readonly string[]): string =>
        values.reduce((total, value) => total + BigInt(value), 0n).toString()
      state.metric = {
        ...metric,
        totalBalanceCents: sum(kept.map((item) => item.balanceCents)),
        totalNominalCents: sum(kept.map((item) => item.nominalCents)),
        items: kept
      }
      changed = true
      if (state.lastSuccessAt !== null) {
        this.#cache.set({
          instanceId: state.config.id,
          channelId: state.config.channelId,
          metric: state.metric,
          lastSuccessAt: state.lastSuccessAt,
          ...(state.source === 'env' && state.credentialFingerprint
            ? { credentialFingerprint: state.credentialFingerprint }
            : {})
        })
      }
    }
    if (changed) this.#queueCachePersist()
  }

  /* ---------------------------------------- plumbing --------------------------------------- */

  #publish(): void {
    if (!this.#started || this.#stopped) return
    this.#checkedAt = this.#isoNow()
    this.#pruneVoucherMetrics()
    this.#scheduleVoucherTimer()
    const report = this.getReport()
    try {
      this.#deps.onUpdated(report)
    } catch {
      // A renderer listener must never break scheduling.
    }
  }

  #queueCachePersist(): void {
    this.#cachePersist = this.#cachePersist
      .catch(() => undefined)
      .then(() => this.#cache.persist())
      .catch(() => undefined)
  }

  async #flushCache(): Promise<void> {
    this.#queueCachePersist()
    await this.#cachePersist
  }

  async #withLock<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(key) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(task)
    this.#locks.set(key, next)
    try {
      return await next
    } finally {
      if (this.#locks.get(key) === next) this.#locks.delete(key)
    }
  }

  async #ensureStarted(): Promise<void> {
    // A write that arrives while start() is still reading the disk waits for it
    // instead of running against empty state and racing the loader.
    if (this.#startPromise) await this.#startPromise
    if (!this.#started || this.#stopped) throw new ChannelsServiceError('invalid_input')
  }

  #throwCode(error: unknown): ChannelErrorCode {
    if (error instanceof ChannelCredentialError) {
      if (error.code === 'decrypt_failed') return 'decrypt_failed'
      if (error.code === 'policy_denied') return 'policy_denied'
      return 'unknown'
    }
    return 'unknown'
  }

  #isoNow(): string {
    return new Date(this.#now()).toISOString()
  }
}

export function createChannelsService(deps: ChannelsServiceDeps): ChannelsService {
  return new ChannelsServiceImpl(deps)
}
