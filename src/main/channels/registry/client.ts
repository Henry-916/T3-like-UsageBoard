import type {
  AnyChannelDefinition,
  ChannelCatalogEntry,
  ChannelCatalogStatus,
  ChannelPermissionSummary,
  ChannelRegistryEntry,
  ChannelRegistryGrant,
  ChannelRegistryIcon,
  ChannelRegistryIndex,
  ChannelsReport,
  InstallChannelInput,
  InstalledChannelRecord,
  InstalledChannelStatus,
  LocalUsageLedgerDefinition
} from '../../../shared/channelTypes'
import { isLocalUsageLedgerDefinition, localUsageLedgerDefinitionSchema } from '../../../shared/channelTypes'
import { bundledRegistry } from '../builtinDefinitions'
import { hostPolicyPermissionSummary } from '../policy'
import { PUBLIC_KEYS } from './publicKeys'
import {
  compareVersions,
  grantFingerprint,
  iconExtensionForMime,
  iconToDataUrl,
  MAX_REGISTRY_ICON_BYTES,
  verifyDefinition,
  verifyIcon,
  verifyIndex
} from './verify'
import { RegistryVerifyError } from './verify'
import {
  ChannelRegistryError,
  createChannelRegistryStore,
  registryError,
  sha256Hex,
  type ChannelRegistryState,
  type ChannelRegistryStore,
  type RegistryInstalledRecord
} from './store'

/**
 * SPEC 026 §3.1–3.4 — the signed channel registry client.
 *
 * Responsibilities, in order of the guarantee they provide:
 *  1. **Start fast, never block on the network.** `start()` only reads verified local bytes, so the
 *     v0.8.0 channels are usable offline and before any GitHub round trip.
 *  2. **One atomic pointer.** A check writes the signed directory + rule bodies as immutable files,
 *     then swaps `state.json` once. Revocations and the replay watermark are committed *before* any
 *     rule download, so a failed download can never delay or roll back a revocation.
 *  3. **Never trust persisted digests.** Every rule the view exposes is re-verified against its
 *     signed directory entry (id, version, size, SHA-256, grant consistency), and installed
 *     registry records keep the index that signed them as evidence.
 *  4. **Consent is pinned.** Installing records the grant fingerprint the user confirmed. A hot
 *     update that changes the target is refused and the previous rule keeps running, so an old
 *     credential is never sent to a new endpoint.
 *  5. **Bundled channels are runnable by default but not "installed".** They ship with the app, so
 *     a first launch works offline; uninstalling one records an opt-out that survives restarts and
 *     is never resurrected by a registry check or the bundled snapshot.
 */

/** SPEC 026 §3.1.2 — timeouts and download caps. */
const REQUEST_TIMEOUT_MS = 10_000
const MAX_SIGNATURE_BYTES = 4_096
const MAX_CONCURRENT_DOWNLOADS = 3
const MAX_REGISTRY_INDEX_BYTES = 1024 * 1024
const MAX_REGISTRY_OBJECT_BYTES = 65_536

/** SPEC 026 §2.1 — the only shipping distribution source. */
const PRODUCTION_REGISTRY_BASE = 'https://henry-916.github.io/T3-like-UsageBoard-Channels/v1/'

const REGISTRY_CHANNEL_ID = /^(?!local-)[a-z0-9-]{1,64}$/
const ANY_CHANNEL_ID = /^[a-z0-9-]{1,64}$/

export interface ChannelRegistryDeps {
  userData: string
  fetch: typeof globalThis.fetch
  appVersion: string
  now: () => number
  /** Called after every state transition; the service uses it to invalidate in-flight work. */
  onChange: () => void
  /** Built-in trust table; defaults to the shipped `PUBLIC_KEYS`. */
  keys?: Readonly<Record<string, string>>
  /** Allows `USAGE_BOARD_CHANNELS_REGISTRY_URL` on a loopback origin (tests / unpackaged dev). */
  allowDevRegistry?: boolean
}

export type ChannelRegistrySnapshot = Pick<
  ChannelsReport,
  'definitions' | 'catalog' | 'installed' | 'registry'
> & {
  /** Installed registry grants, keyed by channel id, for the runtime request policy. */
  grants: Record<string, ChannelRegistryGrant>
  /**
   * The typed local branch, also present in `definitions` (now `AnyChannelDefinition[]`). Kept while
   * the channels service still merges both lists by id; drop it once the service reads `definitions`
   * alone.
   */
  localDefinitions: LocalUsageLedgerDefinition[]
  /**
   * SPEC 030 §2.3 — verified plugin icons, keyed by channel id and encoded as
   * `data:image/png;base64,…` / `data:image/svg+xml;base64,…` (renderer CSP allows `data:` images).
   * A channel with no usable icon simply has no key, so the renderer falls back to its placeholder.
   */
  channelIcons: Record<string, string>
}

export interface ChannelRegistryClient {
  start: () => Promise<void>
  snapshot: () => ChannelRegistrySnapshot
  check: () => Promise<void>
  install: (input: InstallChannelInput) => Promise<void>
  uninstall: (channelId: string) => Promise<void>
}

interface RemoteRule {
  kind: 'remote'
  definition: AnyChannelDefinition
  entry: ChannelRegistryEntry
  grant: ChannelRegistryGrant | null
  grantFingerprint: string | null
}

interface LocalRule {
  kind: 'local'
  definition: LocalUsageLedgerDefinition
}

type ResolvedRule = RemoteRule | LocalRule

interface UpdateTarget {
  id: string
  entry: ChannelRegistryEntry
  record: RegistryInstalledRecord
  fromSha256: string | null
  pinnedGrantFingerprint: string | null
}

interface AppliedUpdate {
  target: UpdateTarget
  grantFingerprint: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/** SPEC 026 §2.1 — a dev override is honoured only for an exact loopback HTTP origin. */
function isLoopbackRegistryUrl(value: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (url.protocol !== 'http:') return false
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return false
  const host = url.hostname.toLowerCase()
  return host === '127.0.0.1' || host === '[::1]' || host === '::1'
}

function resolveRegistryBase(override: string | undefined, allowDevRegistry: boolean): string {
  const devEnabled = allowDevRegistry || process.env.NODE_ENV === 'test'
  const raw = devEnabled ? override?.trim() : undefined
  if (raw && isLoopbackRegistryUrl(raw)) return raw.endsWith('/') ? raw : `${raw}/`
  return PRODUCTION_REGISTRY_BASE
}

function permissionSummary(grant: ChannelRegistryGrant): ChannelPermissionSummary {
  return {
    url: new URL(grant.url).toString(),
    method: 'GET',
    authType: 'bearer',
    credentialKeys: [grant.credentialKey],
    mappingKind: 'wallet_balance'
  }
}

/**
 * SPEC 026 §4 — the confirm dialog's permission summary for a **packaged** channel, derived from the
 * rule body the snapshot already verified. No second, hand-written policy table: the address, the
 * method, the auth type, the mapping kind and the credential fields are exactly the signed ones, so
 * an uninstalled bundled row keeps showing them without any definition left to fall back on.
 *
 * The field set is copied from `ChannelPermissionSummary`'s own vocabulary, and the credential list
 * is the same "keys this auth references" rule the definition schema validates, so this function can
 * only ever restate what the body already declares. Returns undefined when the body uses a value the
 * summary contract does not carry, references a credential it does not declare, or is a local
 * network-free ledger (SPEC 029 §2.2 — such a channel asks for no permission at all).
 */
function definitionPermissionSummary(
  definition: AnyChannelDefinition
): ChannelPermissionSummary | undefined {
  if (isLocalUsageLedgerDefinition(definition)) return undefined
  const request = definition.requests.length === 1 ? definition.requests[0] : undefined
  if (request === undefined) return undefined
  const { auth } = definition
  const credentialKeys = auth.type === 'bearer'
    ? [auth.credentialKey]
    : [auth.accessKeyIdKey, auth.accessKeySecretKey]
  const declared = new Set(definition.credentials.map((field) => field.key))
  if (!credentialKeys.every((key) => declared.has(key))) return undefined
  return {
    url: request.url,
    method: request.method,
    authType: auth.type,
    credentialKeys,
    mappingKind: definition.mapping.kind
  }
}

function sameIdList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function unionIds(...lists: ReadonlyArray<readonly string[]>): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const list of lists) {
    for (const value of list) {
      if (seen.has(value)) continue
      seen.add(value)
      result.push(value)
    }
  }
  return result
}

function indexErrorCode(error: unknown): string {
  if (error instanceof RegistryVerifyError) {
    switch (error.code) {
      case 'signature_unknown_key': return 'registry_unknown_key_id'
      case 'signature_invalid': return 'registry_invalid_signature'
      case 'index_too_large': return 'registry_too_large'
      default: return 'registry_invalid_index'
    }
  }
  return 'registry_invalid_index'
}

function downloadErrorCode(error: unknown): string {
  if (error instanceof ChannelRegistryError) return error.code
  return 'registry_unavailable'
}

/** A grant that cannot be fingerprinted is treated as unusable rather than trusted. */
function safeGrantFingerprint(grant: ChannelRegistryGrant): string | null {
  try {
    return grantFingerprint(grant)
  } catch {
    return null
  }
}

/** SPEC 030 §2.2 — the exact file name the store uses for one icon: `<sha256>.<png|svg>`. */
function iconFileName(icon: ChannelRegistryIcon): string {
  return `${icon.sha256}.${iconExtensionForMime(icon.mime)}`
}

/** SPEC 026 §3.1.2 — bounded reads: the cap is checked on the bytes actually received. */
async function readBounded(response: Response, cap: number): Promise<Buffer> {
  const body = response.body
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        total += value.byteLength
        if (total > cap) {
          await reader.cancel().catch(() => undefined)
          throw registryError('registry_too_large')
        }
        chunks.push(value)
      }
    } finally {
      try {
        reader.releaseLock()
      } catch {
        // The reader is discarded either way.
      }
    }
    return Buffer.concat(chunks)
  }
  const array = await response.arrayBuffer()
  if (array.byteLength > cap) throw registryError('registry_too_large')
  return Buffer.from(array)
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next
      next += 1
      if (index >= items.length) return
      results[index] = await worker(items[index] as T)
    }
  })
  await Promise.all(runners)
  return results
}

class ChannelRegistryClientImpl implements ChannelRegistryClient {
  readonly #deps: ChannelRegistryDeps
  readonly #store: ChannelRegistryStore
  readonly #bundled: typeof bundledRegistry = bundledRegistry
  readonly #bundledById: Map<string, ChannelRegistryEntry>
  /** SPEC 026 §4 — permission summary of each packaged channel, derived from its verified body. */
  readonly #bundledPermissions: Map<string, ChannelPermissionSummary>
  readonly #bundledIndexSha256: string
  readonly #keys: Readonly<Record<string, string>>
  readonly #baseUrl: string
  readonly #indexCache = new Map<string, ChannelRegistryIndex | null>()

  #state: ChannelRegistryState
  #startPromise: Promise<void> | null = null
  #started = false
  #checkPromise: Promise<void> | null = null
  #commitQueue: Promise<unknown> = Promise.resolve()

  #definitions: AnyChannelDefinition[] = []
  #localDefinitions: LocalUsageLedgerDefinition[] = []
  #installed: InstalledChannelRecord[] = []
  #catalog: ChannelCatalogEntry[] = []
  #grants: Record<string, ChannelRegistryGrant> = {}
  #channelIcons: Record<string, string> = {}
  /** SPEC 030 §2.2 — `<sha256>.<ext>` names still referenced, handed to `store.prune()`. */
  #iconFiles = new Set<string>()
  /** Icons another sync is already fetching: a check and an install never download one twice. */
  #iconInflight = new Set<string>()
  #index: ChannelRegistryIndex = bundledRegistry.index
  #indexSha: string | null = null

  constructor(deps: ChannelRegistryDeps) {
    this.#deps = deps
    this.#keys = deps.keys ?? PUBLIC_KEYS
    this.#baseUrl = resolveRegistryBase(
      process.env.USAGE_BOARD_CHANNELS_REGISTRY_URL,
      deps.allowDevRegistry === true
    )
    this.#bundledById = new Map(this.#bundled.index.entries.map((entry) => [entry.id, entry]))
    this.#bundledPermissions = new Map()
    for (const entry of this.#bundled.index.entries) {
      const bytes = this.#bundled.objects[entry.sha256]
      if (bytes === undefined) continue
      let summary: ChannelPermissionSummary | undefined
      try {
        // Re-verified, not trusted from disk: the summary describes the body that will actually run.
        summary = definitionPermissionSummary(verifyDefinition(bytes, entry))
      } catch {
        summary = undefined
      }
      if (summary !== undefined) this.#bundledPermissions.set(entry.id, summary)
    }
    this.#bundledIndexSha256 = sha256Hex(this.#bundled.indexBytes)
    this.#store = createChannelRegistryStore({ userData: deps.userData, keys: this.#keys })
    this.#state = this.#store.state()
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Lifecycle                                                                                */
  /* ---------------------------------------------------------------------------------------- */

  start(): Promise<void> {
    if (this.#startPromise === null) {
      const promise = this.#startInternal()
      this.#startPromise = promise
      // A transient read failure (AV lock, permission) may recover: let the next caller retry.
      promise.catch(() => {
        if (this.#startPromise === promise) this.#startPromise = null
      })
    }
    return this.#startPromise
  }

  async #startInternal(): Promise<void> {
    this.#state = await this.#store.load()
    await this.#refresh()
    this.#started = true
    this.#notify()
    // SPEC 030 §2.3 — no icon is fetched here: the packaged snapshot already serves the shipped
    // channels offline, and anything missing is topped up by the first scheduled `check()` (and by
    // `install()` for the row the user just confirmed), so startup never waits on the CDN.
  }

  snapshot(): ChannelRegistrySnapshot {
    return {
      // SPEC 026 §3.4.1 — both branches, narrowed by `kind` where it matters.
      definitions: this.#definitions,
      catalog: this.#catalog.map((entry) => ({ ...entry })),
      installed: this.#installed.map((record) => ({ ...record })),
      registry: { ...this.#state.check },
      grants: { ...this.#grants },
      localDefinitions: [...this.#localDefinitions],
      channelIcons: { ...this.#channelIcons }
    }
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Update check                                                                             */
  /* ---------------------------------------------------------------------------------------- */

  async check(): Promise<void> {
    await this.start()
    const task = this.#checkPromise ?? (this.#checkPromise = this.#runCheck().finally(() => {
      this.#checkPromise = null
    }))
    await task
  }

  async #runCheck(): Promise<void> {
    const startedAt = this.#isoNow()
    // The spinner (and the "上次检查" timestamp) must be visible before the network round trip.
    await this.#withCommit(() => this.#commitState((draft) => {
      draft.check = { ...draft.check, status: 'checking', lastCheckedAt: startedAt }
    }))

    let indexBytes: Buffer
    let signature: string
    try {
      indexBytes = await this.#download('index.json', MAX_REGISTRY_INDEX_BYTES)
      signature = (await this.#download('index.sig', MAX_SIGNATURE_BYTES)).toString('utf8').trim()
    } catch (error) {
      await this.#failCheck(startedAt, downloadErrorCode(error))
      return
    }

    let index: ChannelRegistryIndex
    try {
      index = verifyIndex(indexBytes, signature, this.#keys)
    } catch (error) {
      await this.#failCheck(startedAt, indexErrorCode(error))
      return
    }
    const indexSha = sha256Hex(indexBytes)

    // SPEC 026 §3.1.2 — never accept a lower sequence, nor different bytes at the same sequence.
    const current = this.#state
    if (index.sequence < current.acceptedSequence) {
      await this.#failCheck(startedAt, 'registry_replay')
      return
    }
    if (index.sequence === current.acceptedSequence &&
        current.acceptedIndexSha256 !== null &&
        current.acceptedIndexSha256 !== indexSha) {
      await this.#failCheck(startedAt, 'registry_replay')
      return
    }

    const samePointer = current.acceptedSequence === index.sequence &&
      current.acceptedIndexSha256 === indexSha
    const stored = await this.#resolveIndex(indexSha)

    if (!samePointer || stored === null) {
      // The immutable snapshot must be complete and re-verifiable on disk before the pointer moves.
      try {
        await this.#store.writeIndex(indexBytes, signature)
        const reread = await this.#store.readIndex(indexSha)
        if (reread === null || sha256Hex(reread.bytes) !== indexSha) {
          throw registryError('registry_write_failed')
        }
        verifyIndex(reread.bytes, reread.signature, this.#keys)
        this.#indexCache.delete(indexSha)
      } catch {
        await this.#failCheck(startedAt, 'registry_write_failed')
        return
      }
    }

    if (!samePointer) {
      // SPEC 026 §3.1.3.3 — revocations and the watermark are committed on their own, before any
      // rule download, so a slow or failing rule can never keep a revoked channel alive.
      const revoked = unionIds(
        current.revokedIds,
        this.#bundled.index.revokedIds,
        index.revokedIds
      )
      try {
        await this.#withCommit(() => this.#commitState((draft) => {
          if (!sameIdList(revoked, draft.revokedIds)) draft.revokedIds = revoked
          draft.acceptedSequence = index.sequence
          draft.acceptedIndexSha256 = indexSha
          draft.acceptedKeyId = index.keyId
        }))
      } catch {
        await this.#failCheck(startedAt, 'registry_write_failed')
        return
      }
    }

    const { targets, rejected } = await this.#collectTargets(index)
    const failures: string[] = [...rejected]
    const results = await mapWithConcurrency(targets, MAX_CONCURRENT_DOWNLOADS, async (target) => {
      try {
        const bytes = await this.#downloadObject(target.entry)
        const fingerprint = target.entry.grant === undefined ? null : grantFingerprint(target.entry.grant)
        // SPEC 026 §3.2 — the pin is the user's consent for one exact target, never a wildcard.
        if (fingerprint !== target.pinnedGrantFingerprint) {
          throw registryError('registry_entry_changed')
        }
        await this.#store.writeObject(target.entry.sha256, bytes)
        return { ok: true as const, target, fingerprint }
      } catch (error) {
        return { ok: false as const, code: downloadErrorCode(error) }
      }
    })

    const applied: AppliedUpdate[] = []
    for (const result of results) {
      if (!result.ok) {
        failures.push(result.code)
        continue
      }
      applied.push({ target: result.target, grantFingerprint: result.fingerprint })
    }

    try {
      await this.#withCommit(() => this.#commitState((draft) => {
        let updatedCount = 0
        for (const item of applied) {
          if (draft.revokedIds.includes(item.target.id)) continue
          const record = item.target.record
          const currentRecord = draft.installed.find((entry) => entry.id === record.id)
          if (!currentRecord || currentRecord.sha256 !== record.sha256) continue
          currentRecord.name = item.target.entry.name
          currentRecord.version = item.target.entry.version
          currentRecord.sha256 = item.target.entry.sha256
          currentRecord.source = 'registry'
          currentRecord.grantFingerprint = item.grantFingerprint
          currentRecord.status = 'active'
          currentRecord.evidenceIndexSha256 = indexSha
          currentRecord.evidenceSequence = index.sequence
          updatedCount += 1
        }
        draft.check = {
          lastCheckedAt: startedAt,
          lastSuccessAt: this.#isoNow(),
          status: failures.length > 0 ? 'partial' : 'ok',
          updatedCount,
          lastError: failures[0] ?? null,
          failureCount: failures.length > 0 ? draft.check.failureCount + 1 : 0
        }
      }))
    } catch {
      // The pointer and revocations are already committed; only the rule swap failed.
      await this.#failCheck(startedAt, 'registry_write_failed')
    }

    // SPEC 030 §2.3 — icons are pulled only after the state swap, so a slow CDN or one rejected
    // image can neither delay nor fail a check, and never touches `lastError`. A newly written icon
    // is published with one extra derived-view refresh instead of a second state write.
    if (await this.#syncIcons(index.entries)) {
      await this.#withCommit(async () => {
        await this.#refresh()
        this.#notify()
      }).catch(() => undefined)
    }
  }

  async #failCheck(startedAt: string, code: string): Promise<void> {
    await this.#withCommit(() => this.#commitState((draft) => {
      draft.check = {
        lastCheckedAt: startedAt,
        lastSuccessAt: draft.check.lastSuccessAt,
        status: 'error',
        updatedCount: 0,
        lastError: code,
        failureCount: draft.check.failureCount + 1
      }
    }))
  }

  /**
   * Rules this directory can replace: installed records with a strictly newer signed version, a
   * same-version repair when the installed body is missing/corrupt, plus bundled channels whose
   * rule the registry now ships a newer version of. A grant fingerprint that moved is reported as a
   * rejected update instead of being downloaded and then discarded.
   */
  async #collectTargets(index: ChannelRegistryIndex): Promise<{ targets: UpdateTarget[]; rejected: string[] }> {
    const revoked = new Set(this.#state.revokedIds)
    const targets: UpdateTarget[] = []
    const rejected: string[] = []

    for (const record of this.#state.installed) {
      if (record.source === 'local' || revoked.has(record.id)) continue
      const entry = index.entries.find((item) => item.id === record.id)
      if (!entry) continue
      if (compareVersions(entry.minAppVersion, this.#deps.appVersion) > 0) continue
      const ordering = compareVersions(entry.version, record.version)
      const fingerprint = entry.grant === undefined ? null : safeGrantFingerprint(entry.grant)
      if (fingerprint !== record.grantFingerprint) {
        // SPEC 026 §3.2 — a changed permission needs a fresh confirmation, never a hot swap.
        if (ordering >= 0) rejected.push('registry_entry_changed')
        continue
      }
      if (ordering < 0) continue
      if (ordering === 0) {
        // Same version: only the identical signed body may be repaired (missing/corrupt object).
        // Same version with a different digest disagrees with what the user installed and needs a
        // fresh confirmation instead of a silent replacement.
        if (record.sha256 === null || entry.sha256 !== record.sha256) {
          rejected.push('registry_entry_changed')
          continue
        }
        if (record.source === 'bundled' && this.#bundledById.get(record.id)?.sha256 === entry.sha256) continue
        if (await this.#ruleFromIndex(entry) !== null) continue
      }
      targets.push({
        id: record.id,
        entry,
        record,
        fromSha256: record.sha256,
        pinnedGrantFingerprint: record.grantFingerprint
      })
    }

    return { targets, rejected }
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Install / uninstall                                                                      */
  /* ---------------------------------------------------------------------------------------- */

  async install(input: InstallChannelInput): Promise<void> {
    await this.start()
    const channelId = isRecord(input) && typeof input.channelId === 'string' ? input.channelId : ''
    if (!REGISTRY_CHANNEL_ID.test(channelId)) throw registryError('invalid_input')
    const expectedSha256 = typeof input.expectedSha256 === 'string' ? input.expectedSha256 : ''
    const expectedGrantFingerprint = input.expectedGrantFingerprint ?? null

    const catalogEntry = this.#catalog.find((entry) => entry.id === channelId)
    if (!catalogEntry) throw registryError('registry_entry_changed')
    if (catalogEntry.status === 'revoked') throw registryError('registry_entry_revoked')
    if (catalogEntry.status === 'incompatible') throw registryError('registry_entry_incompatible')
    if (catalogEntry.sha256 !== expectedSha256 || catalogEntry.grantFingerprint !== expectedGrantFingerprint) {
      throw registryError('registry_entry_changed')
    }

    if (catalogEntry.source === 'bundled') {
      // SPEC 026 §3.4.2 — bundled rules ship with the app, so "installing" one only undoes the
      // opt-out and restores the packaged record. Nothing is downloaded: this works offline.
      await this.#withCommit(async () => {
        // Re-read the catalog inside the lock: a check may have moved the row while the dialog was
        // open, and one confirmation never covers a different entry than the one it showed.
        const latest = this.#catalog.find((item) => item.id === channelId)
        if (!latest || latest.source !== 'bundled' ||
            latest.sha256 !== expectedSha256 ||
            latest.grantFingerprint !== expectedGrantFingerprint) {
          throw registryError('registry_entry_changed')
        }
        if (latest.status === 'revoked' || this.#state.revokedIds.includes(channelId)) {
          throw registryError('registry_entry_revoked')
        }
        if (latest.status === 'incompatible') throw registryError('registry_entry_incompatible')

        // Only an idempotent re-confirmation of the rule the user already has may touch a record;
        // an upgrade is the check's decision, never the dialog's (SPEC 026 §3.2).
        const current = this.#state.installed.find((item) => item.id === channelId) ?? null
        if (this.#installConflicts(current, latest, latest.grantFingerprint)) {
          throw registryError('registry_entry_changed')
        }

        // The record promises a rule that runs offline, so the shipped body must still be present
        // and verify against the packaged directory before anything points at it.
        const entry = this.#bundledById.get(channelId)
        const rule = entry === undefined ? null : await this.#bundledRule(entry)
        if (entry === undefined || rule === null ||
            entry.sha256 !== latest.sha256 ||
            rule.grantFingerprint !== latest.grantFingerprint) {
          throw registryError('registry_entry_unavailable')
        }

        await this.#commitState((draft) => {
          const record: RegistryInstalledRecord = {
            id: channelId,
            name: entry.name,
            version: entry.version,
            source: 'bundled',
            sha256: entry.sha256,
            grantFingerprint: rule.grantFingerprint,
            status: 'active',
            evidenceIndexSha256: this.#bundledIndexSha256,
            evidenceSequence: this.#bundled.index.sequence
          }
          const position = draft.installed.findIndex((item) => item.id === channelId)
          if (position >= 0) draft.installed[position] = record
          else draft.installed.push(record)
          draft.uninstalledIds = draft.uninstalledIds.filter((id) => id !== channelId)
        })
      })
      // SPEC 030 §2.3 — the packaged icon is already verified in memory, so this is a no-op unless
      // the snapshot is missing it; it runs in the background and never delays or fails the install.
      const bundledEntry = this.#bundledById.get(channelId)
      if (bundledEntry !== undefined) void this.#syncIcons([bundledEntry]).catch(() => undefined)
      return
    }

    const entry = catalogEntry as ChannelRegistryEntry
    // Download outside the commit lock: a slow GitHub must not block uninstall/recheck.
    const bytes = await this.#downloadObject(entry)
    const fingerprint = entry.grant === undefined ? null : grantFingerprint(entry.grant)
    if (fingerprint !== expectedGrantFingerprint) throw registryError('registry_entry_changed')

    await this.#withCommit(async () => {
      // Re-read the current directory inside the lock: the dialog may have gone stale while the
      // body was downloading (SPEC 026 §3.2).
      const latest = this.#catalog.find((item) => item.id === channelId)
      if (!latest) {
        // The row the dialog showed is gone: the confirmation is stale, so reload before installing.
        throw registryError('registry_entry_changed')
      }
      if (latest.status === 'revoked' || this.#state.revokedIds.includes(channelId)) {
        throw registryError('registry_entry_revoked')
      }
      if (latest.sha256 !== expectedSha256 || latest.grantFingerprint !== expectedGrantFingerprint) {
        throw registryError('registry_entry_changed')
      }
      if (latest.source !== 'registry' || latest.sha256 !== entry.sha256) {
        throw registryError('registry_entry_changed')
      }

      // SPEC 026 §3.2 — install only ever re-confirms one exact rule. A directory that lists another
      // version, a different body at the same version, or a moved pin is not consent to replace the
      // rule the user already confirmed: upgrades, downgrades and repins all belong to `check()`,
      // which records the new directory as the evidence and reports what happened.
      const current = this.#state.installed.find((item) => item.id === channelId) ?? null
      if (this.#installConflicts(current, latest, fingerprint)) {
        throw registryError('registry_entry_changed')
      }

      await this.#store.writeObject(entry.sha256, bytes)
      const evidenceIndexSha256 = this.#indexSha
      const evidenceSequence = evidenceIndexSha256 === null ? null : this.#state.acceptedSequence
      await this.#commitState((draft) => {
        const record: RegistryInstalledRecord = {
          id: channelId,
          name: latest.name,
          version: latest.version,
          source: 'registry',
          sha256: entry.sha256,
          grantFingerprint: fingerprint,
          status: 'active',
          evidenceIndexSha256,
          evidenceSequence
        }
        const position = draft.installed.findIndex((item) => item.id === channelId)
        if (position >= 0) draft.installed[position] = record
        else draft.installed.push(record)
        draft.uninstalledIds = draft.uninstalledIds.filter((id) => id !== channelId)
      })
    })

    // SPEC 030 §2.3 — the row the user just confirmed now runs; fetch its icon once (best effort:
    // the install itself already succeeded, so a failed icon is silently retried by the next check).
    if (await this.#syncIcons([entry])) {
      await this.#withCommit(async () => {
        await this.#refresh()
        this.#notify()
      }).catch(() => undefined)
    }
  }

  /**
   * SPEC 026 §3.2 — a confirmation is consent for exactly one rule: same version, same signed body
   * and same pinned permissions. That is the only record shape `install()` may repair (a repeat
   * click, or a reinstall of the packaged copy). Anything else — including a newer version that
   * also moves the pin — is `check()`'s decision; the dialog must be refreshed and confirmed again.
   */
  #installConflicts(
    record: RegistryInstalledRecord | null,
    entry: Pick<ChannelRegistryEntry, 'version' | 'sha256'>,
    fingerprint: string | null
  ): boolean {
    // A local rule owns its own namespace (`local-`), which official ids can never use.
    if (record === null || record.source === 'local') return false
    if (compareVersions(entry.version, record.version) !== 0) return true
    return entry.sha256 !== record.sha256 || fingerprint !== record.grantFingerprint
  }

  async uninstall(channelId: string): Promise<void> {
    await this.start()
    if (typeof channelId !== 'string' || !ANY_CHANNEL_ID.test(channelId)) {
      throw registryError('invalid_input')
    }
    await this.#withCommit(async () => {
      const record = this.#state.installed.find((item) => item.id === channelId) ?? null
      const isBundled = this.#bundledById.has(channelId)
      const optedOut = this.#state.uninstalledIds.includes(channelId)
      if (record === null && (!isBundled || optedOut)) throw registryError('channel_not_installed')

      // Account-material guards live in the service (`has_manual_instances` / `has_env_instance`);
      // this layer only owns rule records.
      await this.#commitState((draft) => {
        draft.installed = draft.installed.filter((item) => item.id !== channelId)
        if (isBundled && !draft.uninstalledIds.includes(channelId)) {
          draft.uninstalledIds.push(channelId)
        }
      })
      if (record?.source === 'local') await this.#store.removeLocal(channelId).catch(() => undefined)
    })
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Derived view                                                                             */
  /* ---------------------------------------------------------------------------------------- */

  async #refresh(): Promise<void> {
    const state = this.#state
    const revoked = new Set(state.revokedIds)
    const authoritative = await this.#authoritativeIndex()
    this.#index = authoritative.index
    this.#indexSha = authoritative.sha

    const definitions: AnyChannelDefinition[] = []
    const localDefinitions: LocalUsageLedgerDefinition[] = []
    const installed: InstalledChannelRecord[] = []
    const grants: Record<string, ChannelRegistryGrant> = {}

    for (const record of state.installed) {
      const isRevoked = revoked.has(record.id)
      const resolved = isRevoked ? null : await this.#resolveInstalled(record)
      let fallback: RemoteRule | null = null
      if (!isRevoked && resolved === null && record.source === 'registry' && record.grantFingerprint === null) {
        // SPEC 026 §3.1.3.4 — a damaged rule falls back to the packaged snapshot, but never to a
        // different permission set (a pinned grant keeps the channel paused instead).
        const bundledEntry = this.#bundledById.get(record.id)
        if (bundledEntry) fallback = await this.#bundledRule(bundledEntry)
      }
      const effective: ResolvedRule | null = resolved ?? fallback
      const status: InstalledChannelStatus = isRevoked
        ? 'revoked'
        : effective === null ? 'unavailable' : 'active'
      const usingFallback = fallback !== null

      installed.push({
        id: record.id,
        name: effective === null ? record.name : effective.definition.name,
        version: effective === null ? record.version : effective.definition.version,
        source: usingFallback ? 'bundled' : record.source,
        sha256: usingFallback && effective !== null && effective.kind === 'remote'
          ? effective.entry.sha256
          : record.sha256,
        grantFingerprint: usingFallback ? null : record.grantFingerprint,
        status
      })
      if (status !== 'active' || effective === null) continue

      if (effective.kind === 'local') {
        definitions.push(effective.definition)
        localDefinitions.push(effective.definition)
        continue
      }
      definitions.push(effective.definition)
      // SPEC 029 §2.2 — a registry-distributed ledger (`opencsg`) joins the same typed list as a
      // legacy on-disk `local-opencsg` record, and neither one ever carries a grant.
      if (isLocalUsageLedgerDefinition(effective.definition)) {
        localDefinitions.push(effective.definition)
        continue
      }
      if (record.source === 'registry' && effective.grant !== null && effective.grantFingerprint !== null &&
          effective.grantFingerprint === record.grantFingerprint) {
        grants[record.id] = effective.grant
      }
    }

    this.#definitions = definitions
    this.#localDefinitions = localDefinitions
    this.#installed = installed
    this.#grants = grants
    this.#catalog = this.#buildCatalog(this.#index, revoked)
    // SPEC 030 §2.3 — every catalog row and every installed record resolves its icon here, and the
    // file names this view still needs are the prune keep-set.
    await this.#resolveIcons(state.installed)
  }

  /**
   * SPEC 030 §2.3 — the renderer's `channelIcons` map plus the icon files this view still needs.
   *
   * A catalog row is the icon this machine should show, so it wins; an installed record the catalog
   * can no longer describe (delisted row, or a record whose signed directory moved on) keeps the
   * icon of the entry its own evidence index lists. The name of every referenced icon — resolved or
   * merely declared — is what `prune()` is allowed to leave on disk, and nothing else.
   *
   * The bytes themselves come from the on-disk copy first (`store.readIcon` re-verifies the digest
   * and the image on every read, so a tampered `icons/` entry is simply absent) and then from the
   * packaged snapshot, which is what keeps the shipped channels correct offline. Both paths end in
   * `iconToDataUrl`, the only shape the renderer accepts.
   */
  async #resolveIcons(installed: readonly RegistryInstalledRecord[]): Promise<void> {
    const channelIcons: Record<string, string> = {}
    const iconFiles = new Set<string>()
    const unresolved = new Map<string, ChannelRegistryIcon>()

    // 1. The catalog: the directory's own artwork for this channel id.
    for (const row of this.#catalog) {
      const icon = row.icon
      if (icon === undefined) continue
      // A declared icon is referenced even while its file is still absent (a pending download is
      // not an orphan), so its name is kept either way.
      iconFiles.add(iconFileName(icon))
      const url = await this.#iconDataUrl(icon)
      if (url !== null) channelIcons[row.id] = url
      else unresolved.set(row.id, icon)
    }

    // 2. Every installed record the catalog cannot serve: a delisted row, a row the directory
    //    re-versioned, or a catalog icon this machine cannot read right now. Its own signed entry
    //    still names artwork that is already on disk.
    for (const record of installed) {
      const installedIcon = await this.#installedIcon(record)
      if (installedIcon === undefined) continue
      iconFiles.add(iconFileName(installedIcon))
      if (channelIcons[record.id] !== undefined) continue
      if (unresolved.get(record.id)?.sha256 === installedIcon.sha256) continue
      const url = await this.#iconDataUrl(installedIcon)
      if (url === null) continue
      channelIcons[record.id] = url
    }

    this.#channelIcons = channelIcons
    this.#iconFiles = iconFiles
  }

  /**
   * SPEC 030 §2.3 — the icon an installed record itself points at, for a channel no catalog row
   * describes any more (or one whose directory moved on).
   *
   * The evidence index is the signed directory that authorized the installed body, so a delisted
   * row keeps exactly the artwork the user installed; the current trusted directory is the fallback
   * when that evidence is gone (the SPEC 026 §3.1.4 key-removal reset clears it), and a bundled
   * record reads its packaged entry. A local rule carries no signed icon metadata at all.
   */
  async #installedIcon(record: RegistryInstalledRecord): Promise<ChannelRegistryIcon | undefined> {
    if (record.source === 'local') return undefined
    try {
      if (record.source === 'registry' && record.evidenceIndexSha256 !== null) {
        const evidence = await this.#resolveIndex(record.evidenceIndexSha256)
        const entry = evidence?.entries.find((item) => item.id === record.id)
        // A directory that lists another body at this id does not describe this record.
        if (entry !== undefined && (record.sha256 === null || entry.sha256 === record.sha256) &&
            entry.icon !== undefined) {
          return entry.icon
        }
      }
      const current = this.#index.entries.find((item) => item.id === record.id)
      if (current?.icon !== undefined) return current.icon
      return this.#bundledById.get(record.id)?.icon
    } catch {
      // An unreadable evidence directory is not an icon failure worth surfacing.
      return undefined
    }
  }

  async #iconDataUrl(icon: ChannelRegistryIcon): Promise<string | null> {
    let stored: Buffer | null = null
    try {
      stored = await this.#store.readIcon(icon)
    } catch {
      stored = null
    }
    if (stored !== null) return iconToDataUrl(stored, icon.mime)
    const bundled = this.#bundled.icons[icon.sha256]
    // A MIME disagreement means the snapshot and the signed entry describe different bytes.
    if (bundled === undefined || bundled.mime !== icon.mime) return null
    try {
      // SPEC 030 §2.2 — re-verified against the signed `sha256`/`size`, never trusted as shipped.
      return iconToDataUrl(verifyIcon(bundled.bytes, icon), icon.mime)
    } catch {
      return null
    }
  }

  #buildCatalog(index: ChannelRegistryIndex, revoked: ReadonlySet<string>): ChannelCatalogEntry[] {
    const chosen = new Map<string, { entry: ChannelRegistryEntry; source: 'bundled' | 'registry' }>()
    for (const entry of this.#bundled.index.entries) {
      // SPEC 030 §2.3 — only a channel whose rule body actually ships with the app is `bundled`:
      // a packaged directory entry without a body (`opencsg`) still has to be downloaded, so its
      // row is a registry row and can never be "installed offline".
      const source = this.#bundled.objects[entry.sha256] === undefined ? 'registry' : 'bundled'
      chosen.set(entry.id, { entry, source })
    }
    for (const entry of index.entries) {
      const existing = chosen.get(entry.id)
      if (existing === undefined) {
        chosen.set(entry.id, { entry, source: 'registry' })
        continue
      }
      const ordering = compareVersions(entry.version, existing.entry.version)
      // SPEC 030 §2.3 — the directory's own copy at the same version replaces a row that is only a
      // catalog stub (a packaged entry without its body, i.e. source `registry`): those bytes are
      // the only ones this machine can actually download and run. A packaged rule wins the tie, so
      // a different body at the same version still needs a fresh confirmation (SPEC 026 §3.2).
      if (ordering > 0 || (ordering === 0 && existing.source === 'registry')) {
        chosen.set(entry.id, { entry, source: 'registry' })
      }
    }

    const installedOrder = new Map(this.#state.installed.map((record, position) => [record.id, position]))
    const bundledOrder = new Map(this.#bundled.index.entries.map((entry, position) => [entry.id, position]))
    const indexOrder = new Map(index.entries.map((entry, position) => [entry.id, position]))

    const rows = [...chosen.entries()].map(([id, selection]) => {
      const entry = selection.entry
      const status: ChannelCatalogStatus = revoked.has(id)
        ? 'revoked'
        : compareVersions(entry.minAppVersion, this.#deps.appVersion) > 0
          ? 'incompatible'
          : 'available'
      const fingerprint = entry.grant === undefined ? null : safeGrantFingerprint(entry.grant)
      // SPEC 026 §4 — a packaged row has no signed grant, so its permission summary comes from the
      // shipped (already verified) body; that keeps §4 complete after the channel is uninstalled,
      // when no definition remains to fall back on. A registry row only ever describes its grant.
      // SPEC 032 §2.2 — with nothing packaged any more, a host-policy channel (`deepseek`,
      // `aliyun-coupons`) falls back to its built-in policy summary, so the confirm dialog still
      // shows the exact address and credential fields the user is about to trust.
      const packagedPermissions = selection.source === 'bundled'
        ? this.#bundledPermissions.get(id)
        : undefined
      const permissions = entry.grant !== undefined
        ? permissionSummary(entry.grant)
        : entry.kind === 'local_usage_ledger'
          ? undefined
          : packagedPermissions ?? hostPolicyPermissionSummary(id)
      const row: ChannelCatalogEntry = {
        ...entry,
        source: selection.source,
        status,
        grantFingerprint: fingerprint,
        ...(permissions === undefined ? {} : { permissions: { ...permissions } })
      }
      const rank = installedOrder.get(id)
      return {
        row,
        installed: rank !== undefined,
        rank: rank ?? bundledOrder.get(id) ?? 1000 + (indexOrder.get(id) ?? 0)
      }
    })

    // Installed rows first (SPEC 026 §4), then the shipped order, then registry-only additions.
    rows.sort((left, right) => {
      if (left.installed !== right.installed) return left.installed ? -1 : 1
      return left.rank - right.rank
    })
    return rows.map((item) => item.row)
  }

  async #authoritativeIndex(): Promise<{ index: ChannelRegistryIndex; sha: string | null }> {
    const sha = this.#state.acceptedIndexSha256
    if (sha === null) {
      // A damaged pointer: serve the packaged snapshot without claiming its digest as accepted.
      return { index: this.#bundled.index, sha: null }
    }
    if (sha === this.#bundledIndexSha256) return { index: this.#bundled.index, sha }
    const index = await this.#resolveIndex(sha)
    if (index !== null) return { index, sha }
    // A missing/corrupt accepted directory degrades to the packaged snapshot: definitions still
    // load, while the watermark and revocations in `state.json` stay exactly where they were.
    return { index: this.#bundled.index, sha }
  }

  async #resolveIndex(sha: string): Promise<ChannelRegistryIndex | null> {
    if (sha === this.#bundledIndexSha256) return this.#bundled.index
    if (this.#indexCache.has(sha)) return this.#indexCache.get(sha) ?? null
    const stored = await this.#store.readIndex(sha)
    if (stored === null || sha256Hex(stored.bytes) !== sha) {
      this.#indexCache.set(sha, null)
      return null
    }
    try {
      const index = verifyIndex(stored.bytes, stored.signature, this.#keys)
      this.#indexCache.set(sha, index)
      return index
    } catch {
      this.#indexCache.set(sha, null)
      return null
    }
  }

  async #resolveInstalled(record: RegistryInstalledRecord): Promise<ResolvedRule | null> {
    try {
      if (record.source === 'local') {
        // The canonical file wins; after an interrupted upgrade the committed record still points
        // at the previous body, which lives on as a content-addressed copy (SPEC 026 §3.3.4).
        let bytes = await this.#store.readLocal(record.id)
        if (record.sha256 !== null && (bytes === null || sha256Hex(bytes) !== record.sha256)) {
          bytes = await this.#store.readObject(record.sha256)
        }
        if (bytes === null || bytes.length > MAX_REGISTRY_OBJECT_BYTES) return null
        if (record.sha256 !== null && sha256Hex(bytes) !== record.sha256) return null
        let payload: unknown
        try {
          payload = JSON.parse(stripBom(bytes.toString('utf8'))) as unknown
        } catch {
          return null
        }
        const parsed = localUsageLedgerDefinitionSchema.safeParse(payload)
        if (!parsed.success) return null
        if (parsed.data.id !== record.id) return null
        if (compareVersions(parsed.data.version, record.version) !== 0) return null
        return { kind: 'local', definition: parsed.data }
      }

      if (record.source === 'registry') {
        if (record.sha256 === null) return null
        // 1. The directory that originally authorized this exact rule, while it still verifies:
        //    this is what keeps a pinned older version running after a refused hot update.
        if (record.evidenceIndexSha256 !== null) {
          const evidenceIndex = await this.#resolveIndex(record.evidenceIndexSha256)
          if (evidenceIndex !== null) {
            const entry = evidenceIndex.entries.find((item) => item.id === record.id)
            if (entry !== undefined && entry.sha256 === record.sha256 &&
                compareVersions(entry.version, record.version) === 0) {
              const rule = await this.#ruleFromIndex(entry)
              if (rule !== null && rule.grantFingerprint === record.grantFingerprint) return rule
            }
          }
        }
        // 2. Otherwise the current trusted directory must re-confirm the rule (SPEC 026 §3.1.4):
        //    a key-removal reset clears the evidence, a new trusted directory that lists the same
        //    version, digest and pinned fingerprint restores it, and anything else stays paused.
        const authoritative = await this.#authoritativeIndex()
        return await this.#rulePinnedByIndex(record, authoritative.index)
      }

      const bundledEntry = this.#bundledById.get(record.id)
      if (bundledEntry === undefined) return null
      return await this.#bundledRule(bundledEntry)
    } catch {
      // Any I/O or parse failure makes the rule unavailable; it never throws into the report.
      return null
    }
  }

  /** Same id, version, digest and pinned permission as the installed record: no upgrade. */
  async #rulePinnedByIndex(
    record: RegistryInstalledRecord,
    index: ChannelRegistryIndex
  ): Promise<RemoteRule | null> {
    if (record.sha256 === null) return null
    const entry = index.entries.find((item) => item.id === record.id)
    if (entry === undefined || entry.sha256 !== record.sha256) return null
    if (compareVersions(entry.version, record.version) !== 0) return null
    const rule = await this.#ruleFromIndex(entry)
    if (rule === null || rule.grantFingerprint !== record.grantFingerprint) return null
    return rule
  }

  async #ruleFromIndex(entry: ChannelRegistryEntry): Promise<RemoteRule | null> {
    const bytes = await this.#store.readObject(entry.sha256)
    if (bytes === null) return null
    let definition: AnyChannelDefinition
    try {
      // Size, SHA-256, schema, id/version and grant consistency are all re-checked on the bytes.
      definition = verifyDefinition(bytes, entry)
    } catch {
      return null
    }
    return this.#remoteRule(definition, entry)
  }

  async #bundledRule(entry: ChannelRegistryEntry): Promise<RemoteRule | null> {
    const bytes = this.#bundled.objects[entry.sha256]
    if (!bytes) return null
    let definition: AnyChannelDefinition
    try {
      definition = verifyDefinition(bytes, entry)
    } catch {
      return null
    }
    return this.#remoteRule(definition, entry)
  }

  #remoteRule(definition: AnyChannelDefinition, entry: ChannelRegistryEntry): RemoteRule | null {
    const grant = entry.grant ?? null
    if (grant === null) {
      return { kind: 'remote', definition, entry, grant: null, grantFingerprint: null }
    }
    return { kind: 'remote', definition, entry, grant, grantFingerprint: safeGrantFingerprint(grant) }
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Network                                                                                  */
  /* ---------------------------------------------------------------------------------------- */

  async #download(relativePath: string, cap: number, accept = 'application/json'): Promise<Buffer> {
    const url = new URL(relativePath, this.#baseUrl).toString()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const response = await this.#deps.fetch(url, {
        method: 'GET',
        // SPEC 026 §3.1.2 — no credentials, no cookies, no redirects, no instance data.
        // Bypass Chromium's HTTP disk cache so GitHub Pages `max-age=600` never hides a newer
        // sequence or tears `index.json` against `index.sig`.
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        signal: controller.signal,
        headers: { accept, 'cache-control': 'no-cache' }
      })
      if (!response.ok) throw registryError('registry_unavailable')
      return await readBounded(response, cap)
    } catch (error) {
      if (error instanceof Error && error.name === 'ChannelRegistryError') throw error
      throw registryError('registry_unavailable', error)
    } finally {
      clearTimeout(timer)
    }
  }

  async #downloadObject(entry: ChannelRegistryEntry): Promise<Buffer> {
    if (entry.size > MAX_REGISTRY_OBJECT_BYTES) throw registryError('registry_too_large')
    const bytes = await this.#download(`sha256/${entry.sha256}.json`, MAX_REGISTRY_OBJECT_BYTES)
    try {
      verifyDefinition(bytes, entry)
    } catch {
      throw registryError('registry_invalid_definition')
    }
    return bytes
  }

  /**
   * SPEC 030 §2.3 — pulls the icons the given entries declare and this machine cannot already serve.
   *
   * Happens strictly after the signed state is committed, and nothing here may fail the caller: an
   * icon is decoration, so a download, digest or image-format failure is swallowed per icon (the
   * next `check()` retries it), never recorded as `lastError` and never counted in `failureCount`.
   * The packaged snapshot wins over the network, so the shipped channels stay correct offline.
   *
   * Returns true when at least one icon was written, so the caller can publish the new data URL.
   */
  async #syncIcons(entries: Iterable<ChannelRegistryEntry>): Promise<boolean> {
    const candidates = new Map<string, ChannelRegistryIcon>()
    for (const entry of entries) {
      const icon = entry.icon
      if (icon === undefined) continue
      // Defence in depth: an oversized claim is refused before any byte is requested.
      if (icon.size > MAX_REGISTRY_ICON_BYTES) continue
      if (this.#iconInflight.has(icon.sha256)) continue
      if (this.#bundled.icons[icon.sha256]?.mime === icon.mime) continue
      candidates.set(icon.sha256, icon)
    }

    const missing: ChannelRegistryIcon[] = []
    for (const icon of candidates.values()) {
      let stored: Buffer | null = null
      try {
        stored = await this.#store.readIcon(icon)
      } catch {
        stored = null
      }
      if (stored === null) missing.push(icon)
    }
    if (missing.length === 0) return false

    for (const icon of missing) this.#iconInflight.add(icon.sha256)
    try {
      const results = await mapWithConcurrency(missing, MAX_CONCURRENT_DOWNLOADS, async (icon) => {
        try {
          const name = iconFileName(icon)
          // An image, not JSON: `*/*` keeps the CDN from answering with an unexpected body.
          const bytes = await this.#download(`icons/${name}`, MAX_REGISTRY_ICON_BYTES, '*/*')
          // Size, digest and the image format itself are all re-checked before it is persisted.
          await this.#store.writeIcon(verifyIcon(bytes, icon), icon)
          return true
        } catch {
          // Isolated per icon: one dead PNG never blocks the sibling icons or the check.
          return false
        }
      })
      return results.some((written) => written)
    } finally {
      for (const icon of missing) this.#iconInflight.delete(icon.sha256)
    }
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Persistence plumbing                                                                     */
  /* ---------------------------------------------------------------------------------------- */

  #withCommit<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#commitQueue.then(() => task(), () => task())
    this.#commitQueue = run.then(() => undefined, () => undefined)
    return run
  }

  /** Single atomic pointer swap + derived view + listener notification. */
  async #commitState(edit: (draft: ChannelRegistryState) => void): Promise<void> {
    this.#state = await this.#store.update(edit)
    await this.#refresh()
    this.#notify()
    await this.#prune()
  }

  async #prune(): Promise<void> {
    const state = this.#state
    const objectShas = new Set<string>()
    const indexShas = new Set<string>()
    const localIds = new Set<string>()
    if (this.#indexSha !== null) indexShas.add(this.#indexSha)

    for (const record of state.installed) {
      // Local rules keep both the canonical file and a content-addressed recovery copy.
      if (record.sha256 !== null &&
          (record.source === 'local' || record.source === 'registry')) {
        objectShas.add(record.sha256)
      }
      if (record.source === 'local') {
        localIds.add(record.id)
        continue
      }
      if (record.evidenceIndexSha256 !== null) indexShas.add(record.evidenceIndexSha256)
    }
    await this.#store.prune({ objectShas, indexShas, localIds, iconFiles: this.#iconFiles })
  }

  #notify(): void {
    try {
      this.#deps.onChange()
    } catch {
      // A listener (service/renderer bridge) must never break the registry state machine.
    }
  }

  #isoNow(): string {
    return new Date(this.#deps.now()).toISOString()
  }
}

export function createChannelRegistry(deps: ChannelRegistryDeps): ChannelRegistryClient {
  return new ChannelRegistryClientImpl(deps)
}
