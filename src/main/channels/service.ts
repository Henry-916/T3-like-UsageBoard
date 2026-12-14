import { createHash, randomUUID } from 'node:crypto'
import type {
  AnyChannelDefinition,
  ChannelCatalogEntry,
  ChannelDefinition,
  ChannelEnvOverride,
  ChannelErrorCode,
  ChannelInstanceConfig,
  ChannelInstanceSource,
  ChannelInstanceState,
  ChannelIssue,
  ChannelRegistryGrant,
  ChannelsReport,
  ConfirmLocalChannelImportInput,
  InstallChannelInput,
  InstalledChannelRecord,
  LocalChannelImportPreview,
  LocalLedgerInstanceConfig,
  LocalUsageLedgerDefinition,
  QuotaMetric,
  RefreshChannelsInput,
  RegistryStatus,
  SaveChannelInput,
  UninstallChannelInput,
  UpdateChannelInput
} from '../../shared/channelTypes'
import {
  isLocalUsageLedgerDefinition,
  localLedgerInstanceConfigSchema
} from '../../shared/channelTypes'
import type { UsageSummary } from '../../shared/types'
import { calculateLocalLedger } from './localLedger'
import { createChannelsCacheStore } from './cache'
import type { CachedChannelReading, ChannelsCacheStore } from './cache'
import { createChannelsConfigStore } from './configStore'
import type { ChannelsConfigStore } from './configStore'
import { ChannelCredentialError, createChannelCredentialsStore } from './credentials'
import type { ChannelCredentialsStore } from './credentials'
import { runChannelRequest } from './engine'
import { readHostEnvVar } from './env'
import { envInstanceIdFor, getHostEnvCredentialPolicy, isEnvInstanceId } from './policy'
import { createChannelRegistry } from './registry/client'

const GLOBAL_CONCURRENCY = 4
const CHANNEL_CONCURRENCY = 2
const MIN_INTERVAL_SEC = 60
/** SPEC 025 §2.3.3: 60s → 120s → 240s → 480s, capped at the channel's interval. */
const BACKOFF_STEPS_MS = [60_000, 120_000, 240_000, 480_000] as const
const VOUCHER_TIMER_CAP_MS = 24 * 60 * 60 * 1000
const PERMANENT_FAILURES = new Set<ChannelErrorCode>(['auth_failed', 'permission_denied', 'decrypt_failed'])

/** SPEC 026 §3.4.4 — a successful check is good for a day; failures back off 15m / 1h / 6h. */
const REGISTRY_REFRESH_MS = 24 * 60 * 60 * 1000
const REGISTRY_START_DELAY_MS = 60_000
const REGISTRY_JITTER_MS = 30_000
const REGISTRY_BACKOFF_MS = [15 * 60_000, 60 * 60_000, 6 * 60 * 60_000] as const

/**
 * SPEC 026 §3.3.3 — the safe local-ledger "not enough data" issue. It is a member of the shared
 * error enum (`channelErrorCodeSchema`), so the report never carries a code the renderer cannot
 * narrow on.
 */
const INSUFFICIENT_USAGE: ChannelErrorCode = 'insufficient_usage'

const EMPTY_REGISTRY_STATUS: RegistryStatus = {
  lastCheckedAt: null,
  lastSuccessAt: null,
  status: 'idle',
  updatedCount: 0,
  lastError: null,
  failureCount: 0
}

type ChannelOutcome = { ok: true; metric: QuotaMetric } | { ok: false; issue: ChannelIssue }

type ChannelRegistry = ReturnType<typeof createChannelRegistry>
type ChannelRegistrySnapshot = ReturnType<ChannelRegistry['snapshot']>

export type ChannelsServiceErrorCode =
  | ChannelErrorCode
  | 'invalid_input'
  | 'not_found'
  | 'channel_id_immutable'
  | 'config_write_failed'
  | 'has_manual_instances'
  | 'has_env_instance'
  /**
   * The registry stack's own safe codes pass through unchanged (`registry_entry_changed`,
   * `registry_entry_revoked`, `local_import_*`, …). They are documented in
   * `src/main/channels/registry/` and always travel as the bare code, never a message.
   */
  | (string & {})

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
  /** Host app version, used for the registry's `minAppVersion` compatibility check. */
  appVersion?: string
  /** Only an unpackaged dev/test build may accept a loopback registry URL. */
  allowDevRegistry?: boolean
  /**
   * SPEC 026 §3.3.3 — the host's own OpenCode reader. It must force a real refresh and share an
   * in-flight scan, and it must reject on a scan failure instead of reviving an old snapshot.
   */
  readLocalUsageSummary?: (startedAt: string, nowIso: string) => Promise<UsageSummary>
  /** SPEC 026 §3.3.4 — the main-process single-file picker; the renderer never sees a path. */
  selectLocalChannelFile?: () => Promise<string | null>
  now?: () => number
  /** `Math.random` in production; 0.5 disables the ±15% jitter in tests. */
  random?: () => number
  /** Fault-injection seam for the atomic channels-config write. */
  writeConfig?: (file: string, value: unknown) => Promise<void>
  /** Fault-injection seam for the channels-config read (I/O failure tests). */
  readConfig?: (file: string) => Promise<string>
  /** Host-whitelisted environment variable reader; defaults to `readHostEnvVar`. */
  readEnv?: (name: string) => string | undefined | Promise<string | undefined>
  /**
   * Test seam: build the registry client with the service's invalidation callback.
   * Production always builds the real signed-registry client.
   */
  registryFactory?: (onChange: () => void) => ChannelRegistry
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
  /** SPEC 026 §3.5 — manual registry check; shares the in-flight check with the auto timer. */
  checkChannelRegistryUpdates: () => Promise<ChannelsReport>
  installChannel: (input: InstallChannelInput) => Promise<ChannelsReport>
  uninstallChannel: (input: UninstallChannelInput) => Promise<ChannelsReport>
  previewLocalChannelImport: () => Promise<LocalChannelImportPreview | null>
  confirmLocalChannelImport: (input: ConfirmLocalChannelImportInput) => Promise<ChannelsReport>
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

function normalizedHiddenChannels(ids: readonly string[], known: ReadonlySet<string>): string[] {
  const next: string[] = []
  for (const id of ids) {
    if (typeof id !== 'string') continue
    const value = id.trim()
    if (!value || !known.has(value) || next.includes(value)) continue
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

function readLedgerConfigInput(value: Record<string, unknown>): LocalLedgerInstanceConfig | undefined {
  const raw = value.ledgerConfig
  if (raw === undefined) return undefined
  const parsed = localLedgerInstanceConfigSchema.safeParse(raw)
  if (!parsed.success) throw new ChannelsServiceError('invalid_input')
  return parsed.data
}

function sameLedgerConfig(
  left: LocalLedgerInstanceConfig | undefined,
  right: LocalLedgerInstanceConfig | undefined
): boolean {
  if (left === undefined || right === undefined) return left === right
  return left.startedAt === right.startedAt && left.initialBalanceCents === right.initialBalanceCents
}

/**
 * Definition identity for hot swap detection: the whole rule body, so a version bump, an interval
 * change or a new price table all count as a new revision.
 */
function definitionSignature(definition: AnyChannelDefinition): string {
  return JSON.stringify(definition)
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
  readonly #registry: ChannelRegistry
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
  readonly #validationControllers = new Set<{ channelId: string; controller: AbortController }>()
  /**
   * SPEC 026 §3.4.4 — monotonic per-channel rule generation. Every save-in-progress
   * captures it and refuses to write once it moved, so a late connectivity-check
   * answer can never create an account against a rule that was swapped or revoked.
   */
  readonly #definitionGenerations = new Map<string, number>()
  /** SPEC 026 §3.5 — channels mid-uninstall: a racing save must not attach to a gone rule. */
  readonly #pendingUninstall = new Set<string>()
  /** One in-flight uninstall per channel, so a double click is not two removals. */
  readonly #uninstallPromises = new Map<string, Promise<ChannelsReport>>()

  #definitions: AnyChannelDefinition[] = []
  #byChannelId = new Map<string, AnyChannelDefinition>()
  #signatures = new Map<string, string>()
  #catalog: ChannelCatalogEntry[] = []
  #installedRecords: InstalledChannelRecord[] = []
  #registryStatus: RegistryStatus = { ...EMPTY_REGISTRY_STATUS }
  #grants: Record<string, ChannelRegistryGrant> = {}
  #installedChannelIds: string[] = []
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
  #registryCheckTimer: ReturnType<typeof setTimeout> | null = null
  #registryCheckPromise: Promise<void> | null = null
  #registryLock: Promise<unknown> = Promise.resolve()
  #applyPromise: Promise<void> | null = null
  #applyRequested = false

  constructor(deps: ChannelsServiceDeps) {
    this.#deps = deps
    this.#now = deps.now ?? (() => Date.now())
    this.#random = deps.random ?? (() => Math.random())
    this.#readEnv = deps.readEnv ?? readHostEnvVar
    this.#checkedAt = this.#isoNow()
    this.#registry = deps.registryFactory?.(() => this.#scheduleRegistryApply()) ?? createChannelRegistry({
      userData: deps.userData,
      fetch: deps.fetch,
      appVersion: deps.appVersion ?? '0.8.1',
      now: this.#now,
      allowDevRegistry: deps.allowDevRegistry,
      onChange: () => this.#scheduleRegistryApply()
    })
    this.#configStore = createChannelsConfigStore({
      userData: deps.userData,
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
    try {
      // SPEC 026 §3.4.4 — the local snapshot opens instantly; the client owns the
      // "don't touch the network yet" decision and reports a broken store itself.
      await this.#registry.start()
    } catch {
      // A damaged registry store must never keep the app from starting.
    }
    if (this.#stopped) return
    this.#adoptRegistrySnapshot(this.#registry.snapshot())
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
      const issue = this.#byChannelId.has(config.channelId)
        ? null
        : this.#unavailableIssue(config.channelId)
      // SPEC 026 §3.4.4 — a revoked reading is never shown again, not even from disk. The
      // cache row itself is left untouched, so the account's record survives a re-trust.
      const reading = issue?.code === 'channel_revoked' ? undefined : cached.get(config.id)
      const state = this.#createRuntime(config, 'manual', null, reading)
      if (issue) {
        // SPEC 026 §3.4.3 — a revoked/missing rule keeps its account, ciphertext and (for a
        // merely missing rule) its reading; it is only paused and labelled until trusted again.
        state.issue = issue
        state.paused = true
      }
      this.#states.set(config.id, state)
    }
    this.#started = true
    for (const state of this.#states.values()) {
      if (state.config.enabled && !state.paused) this.#schedule(state, 0)
    }
    this.#scheduleRegistryCheck()
    this.#publish()
  }

  stop(): void {
    if (this.#stopped) return
    this.#stopped = true
    this.#applyRequested = false
    for (const state of this.#states.values()) {
      this.#clearTimer(state)
      this.#abort(state)
    }
    for (const controller of this.#validationControllers) controller.controller.abort()
    this.#validationControllers.clear()
    this.#failSlotWaiters()
    if (this.#voucherTimer !== null) {
      clearTimeout(this.#voucherTimer)
      this.#voucherTimer = null
    }
    if (this.#registryCheckTimer !== null) {
      clearTimeout(this.#registryCheckTimer)
      this.#registryCheckTimer = null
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
      ...(state.config.ledgerConfig === undefined
        ? {}
        : { ledgerConfig: { ...state.config.ledgerConfig } }),
      metric: state.metric,
      lastSuccessAt: state.lastSuccessAt,
      lastAttemptAt: state.lastAttemptAt,
      // The reading on screen no longer matches the latest attempt.
      stale: state.metric !== null && state.issue !== null,
      refreshing: state.refreshing,
      issue: state.issue
    }))
    return {
      // Both definition branches travel here: consumers narrow with `isLocalUsageLedgerDefinition`.
      definitions: [...this.#definitions],
      installedChannelIds: [...this.#installedChannelIds],
      states,
      hiddenChannels: [...this.#hiddenChannels],
      checkedAt: this.#checkedAt,
      refreshing: states.some((state) => state.refreshing),
      catalog: this.#catalog.map((entry) => ({ ...entry })),
      installed: this.#installedRecords.map((record) => ({ ...record })),
      registry: { ...this.#registryStatus }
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
    const ledgerConfig = readLedgerConfigInput(input)
    const instanceId = typeof input.instanceId === 'string' && input.instanceId.length > 0
      ? input.instanceId
      : null
    if (instanceId !== null && isEnvInstanceId(instanceId)) throw new ChannelsServiceError('invalid_input')
    if (isLocalUsageLedgerDefinition(definition)) {
      // A local ledger has no credential and no network validation (SPEC 026 §3.5).
      if (input.credentials !== undefined && Object.keys(readCredentialInput(input.credentials)).length > 0) {
        throw new ChannelsServiceError('invalid_input')
      }
      if (ledgerConfig === undefined) throw new ChannelsServiceError('invalid_input')
      if (instanceId !== null) return await this.#editLocalInstance(instanceId, definition, displayName, ledgerConfig)
      return await this.#addLocalInstance(definition, displayName, ledgerConfig)
    }
    if (ledgerConfig !== undefined) throw new ChannelsServiceError('invalid_input')
    const provided = readCredentialInput(input.credentials)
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
    const next = normalizedHiddenChannels(ids, this.#knownChannelIds())
    try {
      await this.#configStore.mutate((draft) => { draft.hiddenChannels = next })
    } catch {
      throw new ChannelsServiceError('config_write_failed')
    }
    this.#hiddenChannels = next
    this.#publish()
    return this.getReport()
  }

  /* ------------------------------- registry / local import -------------------------------- */

  async checkChannelRegistryUpdates(): Promise<ChannelsReport> {
    await this.#ensureStarted()
    await this.#runRegistryCheck()
    return this.getReport()
  }

  async installChannel(input: InstallChannelInput): Promise<ChannelsReport> {
    await this.#ensureStarted()
    if (!isRecord(input)) throw new ChannelsServiceError('invalid_input')
    const channelId = typeof input.channelId === 'string' ? input.channelId : ''
    const expectedSha256 = typeof input.expectedSha256 === 'string' ? input.expectedSha256 : ''
    const expectedGrantFingerprint = input.expectedGrantFingerprint
    if (!channelId || !expectedSha256 ||
        (expectedGrantFingerprint !== null && typeof expectedGrantFingerprint !== 'string')) {
      throw new ChannelsServiceError('invalid_input')
    }
    await this.#withRegistryLock(async () => {
      try {
        await this.#registry.install({ channelId, expectedSha256, expectedGrantFingerprint })
      } catch (error) {
        throw this.#registryError(error)
      }
      await this.#applyRegistrySnapshot().catch(() => undefined)
    })
    this.#publish()
    return this.getReport()
  }

  async uninstallChannel(input: UninstallChannelInput): Promise<ChannelsReport> {
    await this.#ensureStarted()
    if (!isRecord(input)) throw new ChannelsServiceError('invalid_input')
    const channelId = typeof input.channelId === 'string' ? input.channelId.trim() : ''
    if (!channelId || isEnvInstanceId(channelId)) throw new ChannelsServiceError('invalid_input')
    // A double click must uninstall once: the second caller joins the first attempt.
    const inflight = this.#uninstallPromises.get(channelId)
    if (inflight) return await inflight
    const run = this.#uninstallChannelOnce(channelId)
    this.#uninstallPromises.set(channelId, run)
    try {
      return await run
    } finally {
      if (this.#uninstallPromises.get(channelId) === run) this.#uninstallPromises.delete(channelId)
    }
  }

  async #uninstallChannelOnce(channelId: string): Promise<ChannelsReport> {
    await this.#withRegistryLock(async () => {
      // SPEC 026 §3.4.5 — an account (manual or env) would be orphaned by removing the rule.
      const instances = [...this.#states.values()].filter((state) => state.config.channelId === channelId)
      if (instances.some((state) => state.source === 'env')) {
        throw new ChannelsServiceError('has_env_instance')
      }
      if (instances.length > 0) throw new ChannelsServiceError('has_manual_instances')
      if (this.#pendingUninstall.has(channelId)) throw new ChannelsServiceError('invalid_input')
      this.#pendingUninstall.add(channelId)
      try {
        await this.#registry.uninstall(channelId)
      } catch (error) {
        throw this.#registryError(error)
      } finally {
        this.#pendingUninstall.delete(channelId)
      }
      await this.#applyRegistrySnapshot().catch(() => undefined)
    })
    this.#publish()
    return this.getReport()
  }

  async previewLocalChannelImport(): Promise<LocalChannelImportPreview | null> {
    await this.#ensureStarted()
    const select = this.#deps.selectLocalChannelFile
    if (!select) return null
    const filePath = await select()
    if (typeof filePath !== 'string' || filePath.length === 0) return null
    return await this.#withRegistryLock(async () => {
      try {
        return await this.#registry.preview(filePath)
      } catch (error) {
        throw this.#registryError(error)
      }
    })
  }

  async confirmLocalChannelImport(input: ConfirmLocalChannelImportInput): Promise<ChannelsReport> {
    await this.#ensureStarted()
    if (!isRecord(input)) throw new ChannelsServiceError('invalid_input')
    const token = typeof input.token === 'string' ? input.token.trim() : ''
    if (!token) throw new ChannelsServiceError('invalid_input')
    await this.#withRegistryLock(async () => {
      try {
        await this.#registry.confirm(token)
      } catch (error) {
        throw this.#registryError(error)
      }
      await this.#applyRegistrySnapshot().catch(() => undefined)
    })
    this.#publish()
    return this.getReport()
  }

  /* -------------------------------------- registry state ---------------------------------- */

  /**
   * SPEC 026 §3.4.4 — a registry change is applied through a coalescing queue: the client may
   * fire several times per check, and a slow instance must never delay the revoke/fence step.
   */
  #scheduleRegistryApply(): void {
    if (this.#stopped) return
    this.#applyRequested = true
    if (this.#applyPromise) return
    this.#applyPromise = (async () => {
      try {
        while (this.#applyRequested && !this.#stopped) {
          this.#applyRequested = false
          try {
            await this.#applyRegistrySnapshotOnce()
          } catch {
            // A broken snapshot apply keeps the last good report alive.
          }
        }
      } finally {
        this.#applyPromise = null
        if (this.#applyRequested && !this.#stopped) this.#scheduleRegistryApply()
      }
    })()
  }

  async #applyRegistrySnapshot(): Promise<void> {
    this.#scheduleRegistryApply()
    await this.#applyPromise
  }

  #definitionsFromSnapshot(snapshot: ChannelRegistrySnapshot): Map<string, AnyChannelDefinition> {
    // `definitions` is `AnyChannelDefinition[]` and already carries both branches (SPEC 026
    // §3.3), so keying it by id is the whole merge; `localDefinitions` is redundant here.
    return new Map(snapshot.definitions.map((definition) => [definition.id, definition]))
  }

  #adoptRegistrySnapshot(snapshot: ChannelRegistrySnapshot, byId?: Map<string, AnyChannelDefinition>): void {
    this.#definitions = [...(byId ?? this.#definitionsFromSnapshot(snapshot)).values()]
    this.#byChannelId = new Map(this.#definitions.map((definition) => [definition.id, definition]))
    this.#signatures = new Map(
      this.#definitions.map((definition) => [definition.id, definitionSignature(definition)])
    )
    this.#installedChannelIds = this.#definitions.map((definition) => definition.id)
    this.#catalog = [...snapshot.catalog]
    this.#installedRecords = [...snapshot.installed]
    this.#registryStatus = { ...snapshot.registry }
    this.#grants = { ...snapshot.grants }
  }

  async #applyRegistrySnapshotOnce(): Promise<void> {
    const snapshot = this.#registry.snapshot()
    const nextById = this.#definitionsFromSnapshot(snapshot)
    const changed = new Set<string>()
    for (const [channelId, definition] of nextById) {
      if (this.#signatures.get(channelId) !== definitionSignature(definition)) {
        changed.add(channelId)
      }
    }
    const removed = new Set<string>()
    for (const channelId of this.#signatures.keys()) {
      if (!nextById.has(channelId)) removed.add(channelId)
    }
    // Fence before anything else: a rule that moved is no longer the one any
    // in-progress save validated its credentials against (SPEC 026 §3.4.4).
    for (const channelId of changed) this.#advanceDefinition(channelId)
    for (const channelId of removed) this.#advanceDefinition(channelId)
    const previousById = this.#byChannelId
    this.#adoptRegistrySnapshot(snapshot, nextById)
    if (!this.#started || this.#stopped) return

    const recompute: InstanceRuntime[] = []
    for (const state of [...this.#states.values()]) {
      const channelId = state.config.channelId
      if (!nextById.has(channelId)) {
        // An env account holds no ciphertext, so a revoked rule simply drops it.
        if (state.source === 'env') {
          this.#removeEnvRuntime(state.config.id)
          continue
        }
        // SPEC 026 §3.4.3/§3.4.4 — a rule can leave the runnable set one snapshot before the
        // index records its revocation, and the two safe codes differ. Re-derive the reason on
        // every snapshot, but only re-mark when it actually moved (no idle revision bumps).
        if (state.issue?.code !== this.#unavailableIssue(channelId).code) {
          this.#markChannelUnavailable(state)
        }
        continue
      }
      if (!changed.has(channelId)) continue
      const previous = previousById.get(channelId)
      const next = nextById.get(channelId)
      // SPEC 026 §3.4.4 — replace the rule serially: every in-flight response was
      // produced under the old revision and must never land on the new one.
      state.revision += 1
      this.#abort(state)
      if (state.issue?.code === 'channel_unavailable' || state.issue?.code === 'channel_revoked') {
        state.issue = null
      }
      state.paused = false
      state.failures = 0
      const wasLocal = previous !== undefined && isLocalUsageLedgerDefinition(previous)
      const isLocal = next !== undefined && isLocalUsageLedgerDefinition(next)
      if (wasLocal && isLocal) {
        // SPEC 026 §3.3.3 — a new price table invalidates the reading for the whole
        // window; keep the account and recompute it under the new rates.
        this.#clearTimer(state)
        this.#invalidateLocalReading(state)
        recompute.push(state)
        continue
      }
      const intervalChanged = previous === undefined ||
        previous.refreshIntervalSec !== next?.refreshIntervalSec
      if (intervalChanged && state.config.enabled) this.#schedule(state, this.#intervalDelay(state))
    }
    this.#publish()
    for (const state of recompute) {
      if (this.#stopped || !state.config.enabled) continue
      if (this.#states.get(state.config.id) !== state) continue
      await this.#attempt(state, 'auto').catch(() => undefined)
    }
    if (recompute.length > 0) {
      await this.#flushCache()
      this.#publish()
    }
  }

  #markChannelUnavailable(state: InstanceRuntime): void {
    state.revision += 1
    this.#abort(state)
    this.#clearTimer(state)
    state.paused = true
    state.failures = 0
    const issue = this.#unavailableIssue(state.config.channelId)
    state.issue = issue
    if (issue.code === 'channel_revoked') {
      // SPEC 026 §3.4.4 — never show a revoked reading, and never revive one from cache. The
      // persisted row is kept as it is: only the presentation of it is withdrawn.
      state.metric = null
      state.lastSuccessAt = null
    }
    // Config, ciphertext and the persisted cache row stay exactly as they are.
    this.#publish()
  }

  /**
   * SPEC 026 §3.4.3/§3.4.4 — the safe reason an instance lost its rule. A revocation recorded by
   * the signed index is `channel_revoked`; a rule that is merely missing, damaged or no longer
   * installed is `channel_unavailable`.
   */
  #unavailableIssue(channelId: string): ChannelIssue {
    const revoked = this.#installedRecords.some(
      (record) => record.id === channelId && record.status === 'revoked'
    )
    return { code: revoked ? 'channel_revoked' : 'channel_unavailable' }
  }

  #registryError(error: unknown): ChannelsServiceError {
    if (error instanceof ChannelsServiceError) return error
    // `ChannelRegistryError` carries a bare safe code as its message; anything else
    // (a raw fs error, a verify failure with Chinese prose) is never forwarded.
    if (error instanceof Error && error.name === 'ChannelRegistryError' &&
        /^[a-z][a-z0-9_]{0,63}$/.test(error.message)) {
      return new ChannelsServiceError(error.message, undefined, error)
    }
    return new ChannelsServiceError('registry_rejected', undefined, error)
  }

  #withRegistryLock<T>(task: () => Promise<T>): Promise<T> {
    const next = this.#registryLock.catch(() => undefined).then(task)
    this.#registryLock = next.catch(() => undefined)
    return next
  }

  #runRegistryCheck(): Promise<void> {
    this.#registryCheckPromise ??= this.#runRegistryCheckOnce()
      .finally(() => { this.#registryCheckPromise = null })
    return this.#registryCheckPromise
  }

  async #runRegistryCheckOnce(): Promise<void> {
    if (this.#registryCheckTimer !== null) {
      clearTimeout(this.#registryCheckTimer)
      this.#registryCheckTimer = null
    }
    try {
      // Manual and scheduled checks share one call; the client dedupes the rest.
      await this.#withRegistryLock(async () => { await this.#registry.check() })
    } catch {
      // The client records the safe diagnostic code in its own state.
    }
    await this.#applyRegistrySnapshot().catch(() => undefined)
    this.#scheduleRegistryCheck()
  }

  #scheduleRegistryCheck(delay?: number): void {
    if (this.#stopped) return
    if (this.#registryCheckTimer !== null) {
      clearTimeout(this.#registryCheckTimer)
      this.#registryCheckTimer = null
    }
    if (!this.#started) return
    const wait = Math.max(0, delay ?? this.#nextRegistryCheckDelay())
    this.#registryCheckTimer = setTimeout(() => {
      this.#registryCheckTimer = null
      void this.#runRegistryCheck().catch(() => undefined)
    }, wait)
  }

  #nextRegistryCheckDelay(): number {
    const status = this.#registryStatus
    if (status.status === 'error' || status.status === 'partial') {
      const index = Math.min(Math.max(status.failureCount, 1), REGISTRY_BACKOFF_MS.length) - 1
      return REGISTRY_BACKOFF_MS[index] ?? REGISTRY_BACKOFF_MS[REGISTRY_BACKOFF_MS.length - 1]!
    }
    const lastSuccess = status.lastSuccessAt === null ? Number.NaN : Date.parse(status.lastSuccessAt)
    const due = Number.isFinite(lastSuccess)
      ? lastSuccess + REGISTRY_REFRESH_MS - this.#now()
      : REGISTRY_START_DELAY_MS
    // Start-up checks are staggered so every install does not hit the CDN at once.
    return Math.max(REGISTRY_START_DELAY_MS, due) + Math.round(this.#random() * REGISTRY_JITTER_MS)
  }

  #knownChannelIds(): Set<string> {
    const ids = new Set<string>(this.#installedChannelIds)
    for (const record of this.#installedRecords) ids.add(record.id)
    for (const state of this.#states.values()) ids.add(state.config.channelId)
    return ids
  }

  /* ---------------------------------------- instances ------------------------------------- */

  #createRuntime(
    config: ChannelInstanceConfig,
    source: ChannelInstanceSource,
    credentialFingerprint: string | null,
    reading?: CachedChannelReading
  ): InstanceRuntime {
    return {
      config,
      source,
      credentialFingerprint,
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
  }

  async #addInstance(
    definition: ChannelDefinition,
    displayName: string,
    provided: Record<string, string>
  ): Promise<ChannelsReport> {
    this.#assertNotUninstalling(definition.id)
    const credentials = mergeCredentials(definition, provided, null)
    // SPEC 026 §3.4.4 — the connectivity check is a real request; a rule swap or a
    // revocation while it runs must cancel it and reject the write it was validating.
    const generation = this.#definitionGeneration(definition.id)
    const outcome = await this.#validate(definition, credentials)
    this.#assertDefinitionCurrent(definition.id, generation)
    if (this.#stopped) throw new ChannelsServiceError('unknown')
    if (!outcome.ok) throw new ChannelsServiceError(outcome.issue.code, outcome.issue.retryAfterSec)
    const instanceId = `ch-${randomUUID()}`
    try {
      await this.#credentials.write(instanceId, credentials)
    } catch {
      throw new ChannelsServiceError('unknown')
    }
    // Re-check right before the durable account row: a rule swap during the
    // ciphertext write must not leave an account created under the old rule.
    if (this.#definitionGeneration(definition.id) !== generation) {
      await this.#credentials.remove(instanceId).catch(() => undefined)
      throw new ChannelsServiceError('registry_entry_changed')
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
    const state = this.#createRuntime(config, 'manual', null)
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
      // SPEC 026 §3.4.4 — capture the rule generation before the connectivity check
      // and refuse the write if the rule was swapped or revoked while it ran.
      const generation = this.#definitionGeneration(definition.id)
      const outcome = await this.#validate(definition, merged)
      if (this.#definitionGeneration(definition.id) !== generation) {
        if (this.#byChannelId.has(definition.id)) this.#resumeScheduling(state)
        throw new ChannelsServiceError('registry_entry_changed')
      }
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
        // Re-check after the backup read: the rule must still be the one this
        // save validated against when the ciphertext is replaced.
        if (this.#definitionGeneration(definition.id) !== generation) {
          if (this.#byChannelId.has(definition.id)) this.#resumeScheduling(state)
          throw new ChannelsServiceError('registry_entry_changed')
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

  async #addLocalInstance(
    definition: LocalUsageLedgerDefinition,
    displayName: string,
    ledgerConfig: LocalLedgerInstanceConfig
  ): Promise<ChannelsReport> {
    return await this.#withLock(`local:${definition.id}`, async () => {
      this.#assertNotUninstalling(definition.id)
      // SPEC 026 §3.3.2 — one estimate per local channel: the aggregate has no
      // account dimension, so a second instance would double-count the same usage.
      if (this.#hasAnyInstance(definition.id)) throw new ChannelsServiceError('invalid_input')
      const generation = this.#definitionGeneration(definition.id)
      const config: ChannelInstanceConfig = {
        id: `ch-${randomUUID()}`,
        channelId: definition.id,
        displayName,
        enabled: true,
        pinToTray: false,
        ledgerConfig: { ...ledgerConfig }
      }
      // The rule must still be the one this save was requested against.
      this.#assertDefinitionCurrent(definition.id, generation)
      try {
        await this.#configStore.mutate((draft) => { draft.instances.push(config) })
      } catch {
        throw new ChannelsServiceError('config_write_failed')
      }
      const state = this.#createRuntime(config, 'manual', null)
      this.#states.set(config.id, state)
      // There is no upstream check: compute the first estimate right away so the
      // report the renderer receives already carries (or explicitly lacks) a reading.
      await this.#attempt(state, 'manual')
      await this.#flushCache()
      this.#publish()
      return this.getReport()
    })
  }

  async #editLocalInstance(
    instanceId: string,
    definition: LocalUsageLedgerDefinition,
    displayName: string,
    ledgerConfig: LocalLedgerInstanceConfig
  ): Promise<ChannelsReport> {
    return await this.#withLock(instanceId, async () => {
      const state = this.#states.get(instanceId)
      if (!state) throw new ChannelsServiceError('not_found')
      if (state.config.channelId !== definition.id) throw new ChannelsServiceError('channel_id_immutable')
      if (state.source === 'env') throw new ChannelsServiceError('invalid_input')
      const next: ChannelInstanceConfig = { ...state.config, displayName, ledgerConfig: { ...ledgerConfig } }
      const recalibrated = !sameLedgerConfig(state.config.ledgerConfig, ledgerConfig)
      const generation = this.#definitionGeneration(definition.id)
      if (recalibrated) {
        // Fence BEFORE the write: an estimate from the previous baseline must not
        // land after the user recalibrated it.
        state.revision += 1
        this.#abort(state)
        this.#clearTimer(state)
      }
      // A rule swap while this save was waiting on the instance lock must not be
      // written under the old price table.
      this.#assertDefinitionCurrent(definition.id, generation)
      try {
        await this.#writeInstanceConfig(instanceId, next)
      } catch (error) {
        if (recalibrated) this.#resumeScheduling(state)
        throw error
      }
      state.config = next
      if (recalibrated) {
        // SPEC 026 §3.3.3 — invalidate the old reading and recompute the window now.
        this.#invalidateLocalReading(state)
        state.paused = false
        state.failures = 0
        if (state.config.enabled) await this.#attempt(state, 'manual')
      }
      await this.#flushCache()
      this.#publish()
      return this.getReport()
    })
  }

  #hasAnyInstance(channelId: string): boolean {
    for (const state of this.#states.values()) {
      if (state.config.channelId === channelId) return true
    }
    return false
  }

  #assertNotUninstalling(channelId: string): void {
    if (this.#pendingUninstall.has(channelId)) throw new ChannelsServiceError('invalid_input')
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
          const state = this.#createRuntime(
            {
              id: instanceId,
              channelId: definition.id,
              displayName: envPolicy.displayName,
              enabled: override?.enabled ?? true,
              pinToTray: override?.pinToTray ?? false
            },
            'env',
            fingerprint,
            reading
          )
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
    // Registered by channel so a rule swap or revocation can cancel a save's own
    // connectivity check, exactly like a scheduled attempt (SPEC 026 §3.4.4).
    const registration = { channelId: definition.id, controller }
    this.#validationControllers.add(registration)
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
        now: this.#now,
        grant: this.#grants[definition.id]
      })
    } catch (error) {
      return { ok: false, issue: { code: this.#throwCode(error) } }
    } finally {
      release?.()
      this.#validationControllers.delete(registration)
    }
  }

  #definitionGeneration(channelId: string): number {
    return this.#definitionGenerations.get(channelId) ?? 0
  }

  #assertDefinitionCurrent(channelId: string, generation: number): void {
    if (this.#definitionGeneration(channelId) !== generation) {
      throw new ChannelsServiceError('registry_entry_changed')
    }
  }

  /** Bumps the channel's rule generation and cancels every save check running for it. */
  #advanceDefinition(channelId: string): void {
    this.#definitionGenerations.set(channelId, this.#definitionGeneration(channelId) + 1)
    for (const registration of [...this.#validationControllers]) {
      if (registration.channelId !== channelId) continue
      this.#validationControllers.delete(registration)
      if (!registration.controller.signal.aborted) registration.controller.abort()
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
      // SPEC 026 §3.4.3 — a revoked or missing rule stops scheduling but keeps
      // the account, its ciphertext and its last reading.
      this.#markChannelUnavailable(state)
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
    definition: AnyChannelDefinition,
    controller: AbortController
  ): Promise<void> {
    let outcome: ChannelOutcome | null = null
    let release: (() => void) | null = null
    let envFingerprint: string | undefined
    try {
      if (isLocalUsageLedgerDefinition(definition)) {
        // No network, no credential and no slot: the host's own scan is the source.
        outcome = await this.#readLedgerOutcome(definition, state)
        if (this.#isStale(state, revision) || controller.signal.aborted) return
      } else {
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
          now: this.#now,
          // SPEC 026 §3.2 — only the fingerprint pinned at install time may reach
          // the network; the registry never hands us a grant for another target.
          grant: this.#grants[definition.id]
        })
      }
    } catch (error) {
      if (this.#isStale(state, revision) || controller.signal.aborted) return
      outcome = { ok: false, issue: { code: this.#throwCode(error) } }
    } finally {
      release?.()
    }
    if (outcome) this.#applyOutcome(state, revision, outcome, envFingerprint)
  }

  /**
   * SPEC 026 §3.3.3 — a local reading is either a fresh, fully priced estimate or
   * `insufficient_usage`; a failed scan is reported as a failure (never masked by
   * re-reading an old snapshot).
   */
  async #readLedgerOutcome(
    definition: LocalUsageLedgerDefinition,
    state: InstanceRuntime
  ): Promise<ChannelOutcome> {
    const config = state.config.ledgerConfig
    if (!config) return { ok: false, issue: { code: 'invalid_data' } }
    const read = this.#deps.readLocalUsageSummary
    if (!read) return { ok: false, issue: { code: 'channel_unavailable' } }
    const nowIso = this.#isoNow()
    let summary: UsageSummary
    try {
      summary = await read(config.startedAt, nowIso)
    } catch {
      return { ok: false, issue: { code: 'service_unavailable' } }
    }
    if (this.#stopped) return { ok: false, issue: { code: 'unknown' } }
    let metric: QuotaMetric | null
    try {
      metric = calculateLocalLedger(definition, config, summary, nowIso)
    } catch {
      return { ok: false, issue: { code: 'invalid_data' } }
    }
    if (metric === null) return { ok: false, issue: { code: INSUFFICIENT_USAGE } }
    return { ok: true, metric }
  }

  #invalidateLocalReading(state: InstanceRuntime): void {
    // Memory and disk are invalidated together: an estimate that cannot be proven
    // any more must never be revived by a restart (SPEC 026 §3.3.3).
    state.metric = null
    state.lastSuccessAt = null
    state.issue = null
    this.#cache.delete(state.config.id)
    this.#scheduleVoucherTimer()
    this.#queueCachePersist()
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
      if (outcome.issue.code === INSUFFICIENT_USAGE) {
        // Never keep an estimate the host cannot prove: drop the in-memory value
        // and the persisted reading in the same step (SPEC 026 §3.3.3).
        state.metric = null
        state.lastSuccessAt = null
        this.#cache.delete(state.config.id)
        this.#queueCachePersist()
        this.#scheduleVoucherTimer()
      }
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
