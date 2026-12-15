import { createHash } from 'node:crypto'
import { readdir, readFile, rm } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { installedChannelRecordSchema, registryStatusSchema } from '../../../shared/channelTypes'
import type {
  ChannelIconMime,
  ChannelRegistryIcon,
  ChannelRegistryIndex,
  InstalledChannelRecord,
  RegistryStatus
} from '../../../shared/channelTypes'
import { writeFileAtomic, writeJsonAtomic } from '../../jsonFile'
import { bundledRegistry } from '../builtinDefinitions'
import { iconExtensionForMime, verifyIcon, verifyIndex } from './verify'

/**
 * SPEC 026 §3.1.3 — the single atomic pointer and the immutable snapshots it references.
 *
 * Layout (physically isolated from `channels-cache.json`):
 *
 * ```text
 * userData/channels-registry/
 *   state.json                 # the only file ever swapped atomically
 *   indexes/<indexSha256>.json # immutable signed directory bytes
 *   indexes/<indexSha256>.sig  # detached Ed25519 signature
 *   objects/<sha256>.json      # immutable rule bodies (remote + local recovery copies)
 *   icons/<sha256>.<png|svg>   # SPEC 030 §2.2 verified plugin icons
 *   local/<id>.json            # local no-network rules
 * ```
 *
 * Hard rules enforced here, not by callers:
 *  1. `acceptedSequence` only ever grows and `revokedIds` is a union: a later write can neither
 *     lower the replay watermark nor drop a revocation (SPEC 026 §3.1.3.2). The only exceptions are
 *     the two documented resets — key removal (§3.1.4) and the packaged-baseline floor on first
 *     start (`load()`), which can only raise the watermark to the shipped sequence.
 *  2. The packaged snapshot is the trust baseline: a fresh profile already has its real index bytes
 *     + signature on disk, its `sequence` as watermark, and the shipped channels as installed
 *     defaults. Nothing is fetched to get there.
 *  3. Every immutable file is written through a temp file + rename, and `state.json` is written
 *     last. A half-finished check therefore leaves the previous pointer in effect.
 *  4. A missing `state.json` is a first start. An unreadable or structurally corrupt one is NOT: it
 *     fails closed (`registry_state_unreadable` / `registry_state_corrupt`) without rewriting the
 *     file, so a damaged profile can never silently lose its watermark or revocations. Only a single
 *     malformed installed record is isolated (kept verbatim, never run) while its neighbours load.
 *  5. `pointerSha256` is a checksum over the fixed serialization of the four safe-pointer fields
 *     (`acceptedSequence`, `acceptedIndexSha256`, `acceptedKeyId`, `revokedIds`), regenerated on
 *     every write. It is mandatory: an existing state whose checksum is missing or does not match
 *     was not written by this code path and is treated as corrupt, never repaired by guesswork. It
 *     deliberately excludes `installed` and `check`, so one damaged record cannot invalidate the
 *     watermark and the revocation list for everything else.
 *  6. The accepted directory is the pointer's evidence: when its signed bytes still verify, its
 *     sequence and key id must equal the persisted ones. A checksum-consistent state whose
 *     watermark no longer describes that evidence is still corruption (it would reopen replay).
 *  7. Pruning only removes files no installed record or accepted directory still references, so a
 *     crash between an object write and the pointer swap cannot delete evidence of the last commit.
 *
 * Verification is intentionally NOT here: `client.ts` re-verifies every byte it reads with
 * `verify.ts` and never trusts a persisted digest on its own.
 */

export const REGISTRY_STATE_VERSION = 1
/** SPEC 026 §3.1.2 — hard limits, enforced on the bytes actually read. */
export const MAX_REGISTRY_INDEX_BYTES = 1024 * 1024
export const MAX_REGISTRY_OBJECT_BYTES = 65_536
export const MAX_REGISTRY_ENTRIES = 500

export const SHA256_HEX = /^[a-f0-9]{64}$/
const CHANNEL_ID = /^(?!local-)[a-z0-9-]{1,64}$/
const ANY_CHANNEL_ID = /^[a-z0-9-]{1,64}$/
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

export type BundledRegistry = {
  index: ChannelRegistryIndex
  indexBytes: Buffer
  signature: string
  objects: Record<string, Buffer>
  /**
   * SPEC 030 §2.2 — the icons shipped with the build, keyed by icon `sha256` (never by channel
   * id: two plugins may share one artwork). They are already verified by `verifyIcon` at module
   * load of `builtinDefinitions.ts`, so the client can encode them without a disk round-trip.
   */
  icons: Record<string, { mime: ChannelIconMime; bytes: Buffer }>
}

/** Safe failure for the whole registry stack: `message` is the code and nothing else. */
export class ChannelRegistryError extends Error {
  readonly code: string

  constructor(code: string, cause?: unknown) {
    super(code, cause === undefined ? undefined : { cause })
    this.name = 'ChannelRegistryError'
    this.code = code
  }
}

export function registryError(code: string, cause?: unknown): ChannelRegistryError {
  return new ChannelRegistryError(code, cause)
}

export function sha256Hex(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Domain tag: a checksum from another schema can never be mistaken for this one. */
const SAFE_POINTER_TAG = 'usage-board/channel-registry/state-pointer/v1'

/**
 * SPEC 026 §3.1.3 — corruption checksum over the persisted safe pointer.
 *
 * Fixed field order, fixed shape and the exact `revokedIds` order make the digest reproducible from
 * the bytes on disk and nowhere else. It is regenerated by every write (`toFile`), so a hand-edited
 * watermark, directory digest, key id or revocation list — and a state file written without one —
 * can be told apart from the state this store last committed. It is a corruption gate, not a MAC:
 * authenticity still comes from the signed directory the pointer is bound to on load.
 */
export function channelRegistryPointerChecksum(pointer: ChannelRegistrySafePointer): string {
  return sha256Hex(JSON.stringify([
    SAFE_POINTER_TAG,
    pointer.acceptedSequence,
    pointer.acceptedIndexSha256,
    pointer.acceptedKeyId,
    [...pointer.revokedIds]
  ]))
}

export interface ChannelRegistryPaths {
  root: string
  state: string
  indexes: string
  objects: string
  local: string
  /** SPEC 030 §2.2 — verified plugin icons, one `<sha256>.<png|svg>` file per artwork. */
  iconsDir: string
}

export function channelRegistryPaths(userData: string): ChannelRegistryPaths {
  const root = join(userData, 'channels-registry')
  return {
    root,
    state: join(root, 'state.json'),
    indexes: join(root, 'indexes'),
    objects: join(root, 'objects'),
    local: join(root, 'local'),
    iconsDir: join(root, 'icons')
  }
}

/**
 * An installed record plus its signed provenance: the directory that listed the rule and the
 * sequence that signed it. `client.ts` re-verifies both on every load, so a tampered
 * `state.json` cannot make a rule run with a permission set nobody signed.
 */
export interface RegistryInstalledRecord extends InstalledChannelRecord {
  evidenceIndexSha256: string | null
  evidenceSequence: number | null
}

/**
 * The persisted safe pointer: exactly the fields whose silent corruption could lower the replay
 * watermark or lift a revocation. `pointerSha256` (see `channelRegistryPointerChecksum`) covers this
 * shape and nothing else.
 */
export interface ChannelRegistrySafePointer {
  /** Anti-replay watermark; never below the packaged snapshot's sequence. */
  acceptedSequence: number
  acceptedIndexSha256: string | null
  acceptedKeyId: string | null
  revokedIds: readonly string[]
}

/** Everything `state.json` owns: one pointer, one revocation list, one install list. */
export interface ChannelRegistryState extends ChannelRegistrySafePointer {
  revokedIds: string[]
  installed: RegistryInstalledRecord[]
  /** Bundled ids the user uninstalled: bundled rules never auto-reinstall after this. */
  uninstalledIds: string[]
  check: RegistryStatus
  /**
   * Installed entries that failed validation, kept verbatim and written back untouched. They are
   * never resolved, scheduled or trusted; a single bad record cannot hide its healthy neighbours.
   */
  isolated: unknown[]
}

export interface ChannelRegistryStoreDeps {
  userData: string
  /** Defaults to the shipped, release-locked snapshot. */
  bundled?: BundledRegistry
  /** Built-in trust table; a removed `acceptedKeyId` resets the pointer to the bundled baseline. */
  keys?: Readonly<Record<string, string>>
  /** Fault-injection seams (tests only). */
  writeState?: (file: string, value: unknown) => Promise<void>
  writeBytes?: (file: string, value: Buffer) => Promise<void>
}

export interface RegistryPruneKeep {
  /** Rule-body digests still referenced by an installed record or the effective bundled channel. */
  objectShas: Iterable<string>
  /** Accepted directory and per-install evidence directories. */
  indexShas: Iterable<string>
  /** Local rule ids still installed. */
  localIds: Iterable<string>
  /**
   * SPEC 030 §2.2 — icon files (`<sha256>.<ext>`) still referenced by any catalog or installed
   * channel; every other file in `iconsDir` is orphaned and removed.
   */
  iconFiles: Set<string>
}

export interface ChannelRegistryStore {
  readonly paths: ChannelRegistryPaths
  /** Reads `state.json` once, repairs it (baseline floor, key removal, revocation union) and returns the result. */
  load: () => Promise<ChannelRegistryState>
  /** The last loaded/committed state. Safe to read before `load()` (packaged baseline). */
  state: () => ChannelRegistryState
  /** Serialized read-modify-write; monotonic watermark and revocation union are enforced here. */
  update: (edit: (draft: ChannelRegistryState) => void | Promise<void>) => Promise<ChannelRegistryState>
  writeIndex: (bytes: Buffer, signature: string) => Promise<{ sha256: string }>
  readIndex: (sha256: string) => Promise<{ bytes: Buffer; signature: string } | null>
  writeObject: (sha256: string, bytes: Buffer) => Promise<void>
  readObject: (sha256: string) => Promise<Buffer | null>
  /**
   * SPEC 030 §2.2 — verifies the bytes against `meta` (`verifyIcon`) and atomically stores them as
   * `icons/<sha256>.<png|svg>`; a mismatching digest, size or format is rejected before any write.
   */
  writeIcon: (bytes: Buffer, meta: ChannelRegistryIcon) => Promise<void>
  /** Reads and re-verifies one stored icon; absent, truncated or tampered bytes yield `null`. */
  readIcon: (meta: ChannelRegistryIcon) => Promise<Buffer | null>
  writeLocal: (id: string, bytes: Buffer) => Promise<void>
  readLocal: (id: string) => Promise<Buffer | null>
  removeLocal: (id: string) => Promise<void>
  prune: (keep: RegistryPruneKeep) => Promise<void>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isIsoOrNull(value: unknown): string | null {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null
}

function uniqueIds(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value)
      result.push(value)
    }
  }
  return result
}

function unionIds(...lists: ReadonlyArray<readonly string[]>): string[] {
  return uniqueIds(lists.flat())
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function emptyStatus(): RegistryStatus {
  return {
    lastCheckedAt: null,
    lastSuccessAt: null,
    status: 'idle',
    updatedCount: 0,
    lastError: null,
    failureCount: 0
  }
}

function emptyState(bundled: BundledRegistry): ChannelRegistryState {
  return {
    acceptedSequence: 0,
    acceptedIndexSha256: null,
    acceptedKeyId: null,
    revokedIds: [...bundled.index.revokedIds],
    installed: [],
    uninstalledIds: [],
    check: emptyStatus(),
    isolated: []
  }
}

/**
 * Fresh-profile trust baseline: the packaged snapshot is already signed, already verified against
 * the shipped key table at module load, and already the version this build runs. Persisting its
 * pointer (and its bytes) means the very first `check()` can never accept an older directory.
 */
function baselineState(bundled: BundledRegistry): ChannelRegistryState {
  const state = emptyState(bundled)
  state.acceptedSequence = bundled.index.sequence
  state.acceptedIndexSha256 = sha256Hex(bundled.indexBytes)
  state.acceptedKeyId = bundled.index.keyId
  return state
}

function applyBaselinePointer(state: ChannelRegistryState, bundled: BundledRegistry): void {
  state.acceptedSequence = bundled.index.sequence
  state.acceptedIndexSha256 = sha256Hex(bundled.indexBytes)
  state.acceptedKeyId = bundled.index.keyId
}

function cloneInstalled(record: RegistryInstalledRecord): RegistryInstalledRecord {
  return { ...record }
}

function cloneState(state: ChannelRegistryState): ChannelRegistryState {
  return {
    acceptedSequence: state.acceptedSequence,
    acceptedIndexSha256: state.acceptedIndexSha256,
    acceptedKeyId: state.acceptedKeyId,
    revokedIds: [...state.revokedIds],
    installed: state.installed.map(cloneInstalled),
    uninstalledIds: [...state.uninstalledIds],
    check: { ...state.check },
    isolated: [...state.isolated]
  }
}

function parseStatus(raw: unknown): RegistryStatus {
  const parsed = registryStatusSchema.safeParse(raw)
  if (!parsed.success) return emptyStatus()
  const status = parsed.data
  return {
    lastCheckedAt: isIsoOrNull(status.lastCheckedAt),
    lastSuccessAt: isIsoOrNull(status.lastSuccessAt),
    // A crash while checking must not leave a permanent spinner on the next start.
    status: status.status === 'checking' ? 'idle' : status.status,
    updatedCount: status.updatedCount,
    lastError: typeof status.lastError === 'string' ? status.lastError : null,
    failureCount: status.failureCount
  }
}

function parseInstalledRecord(raw: unknown): RegistryInstalledRecord | null {
  if (!isRecord(raw)) return null
  // The persisted record carries two provenance fields the shared strict schema does not know.
  const { evidenceIndexSha256, evidenceSequence, ...base } = raw
  const parsed = installedChannelRecordSchema.safeParse(base)
  if (!parsed.success) return null
  const record = parsed.data
  if (record.source !== 'registry') {
    return { ...record, evidenceIndexSha256: null, evidenceSequence: null }
  }
  return {
    ...record,
    evidenceIndexSha256: typeof evidenceIndexSha256 === 'string' && SHA256_HEX.test(evidenceIndexSha256)
      ? evidenceIndexSha256
      : null,
    evidenceSequence: typeof evidenceSequence === 'number' &&
      Number.isInteger(evidenceSequence) && evidenceSequence >= 0
      ? evidenceSequence
      : null
  }
}

/**
 * Parses `state.json`. Returns `null` when the document is not one of ours at all (unparseable,
 * wrong version, wrong top-level field kinds): that is corruption, and the caller must fail closed.
 * A single malformed installed record is isolated instead, so it cannot hide healthy neighbours.
 *
 * The three pointer fields are mandatory, not defaulted: this function only ever sees a document
 * that already exists, and `toFile` always writes all three. A state missing its replay watermark,
 * accepted key id or directory digest is damaged evidence — silently substituting the packaged
 * baseline would roll back the anti-replay floor and the key the user's rules were signed with.
 * The same applies to `pointerSha256`: without a matching checksum the file was not written by this
 * store and none of its safe-pointer fields may be believed.
 */
function parseState(raw: unknown, bundled: BundledRegistry): { state: ChannelRegistryState; changed: boolean } | null {
  if (!isRecord(raw) || raw.version !== REGISTRY_STATE_VERSION) return null
  if (!(typeof raw.acceptedSequence === 'number' &&
        Number.isInteger(raw.acceptedSequence) && raw.acceptedSequence >= 0)) {
    return null
  }
  if (!(typeof raw.acceptedIndexSha256 === 'string' && SHA256_HEX.test(raw.acceptedIndexSha256))) {
    return null
  }
  if (!(typeof raw.acceptedKeyId === 'string' && KEY_ID.test(raw.acceptedKeyId))) {
    return null
  }
  if (raw.uninstalledIds !== undefined && !Array.isArray(raw.uninstalledIds)) return null
  if (raw.installed !== undefined && !Array.isArray(raw.installed)) return null
  if (raw.check !== undefined && !isRecord(raw.check)) return null

  const state = emptyState(bundled)
  let changed = false
  state.acceptedSequence = raw.acceptedSequence
  state.acceptedIndexSha256 = raw.acceptedIndexSha256
  state.acceptedKeyId = raw.acceptedKeyId

  // Trust-critical and therefore fail-closed: a missing list, or one carrying an element that is not
  // a channel id, may be hiding a revocation. Repairing it here would silently resurrect a revoked
  // channel, so the whole document is treated as corrupt instead (the caller writes nothing).
  if (!Array.isArray(raw.revokedIds)) return null
  const revoked: string[] = []
  for (const item of raw.revokedIds) {
    if (typeof item !== 'string' || !CHANNEL_ID.test(item)) return null
    revoked.push(item)
  }

  // The pointer checksum is validated on the raw values, before any normalization below: a state
  // written without it, or one whose four pointer fields were edited by hand while the digest stayed
  // behind, is damaged evidence and must fail closed. `installed`/`check` are outside the checksum,
  // so a single malformed record is still isolated instead of taking the whole state down with it.
  if (typeof raw.pointerSha256 !== 'string' || !SHA256_HEX.test(raw.pointerSha256)) return null
  if (raw.pointerSha256 !== channelRegistryPointerChecksum({
    acceptedSequence: raw.acceptedSequence,
    acceptedIndexSha256: raw.acceptedIndexSha256,
    acceptedKeyId: raw.acceptedKeyId,
    revokedIds: revoked
  })) {
    return null
  }
  state.revokedIds = unionIds([...bundled.index.revokedIds, ...revoked])
  if (state.revokedIds.length !== revoked.length) changed = true

  if (Array.isArray(raw.uninstalledIds)) {
    const ids = raw.uninstalledIds.filter(
      (item): item is string => typeof item === 'string' && ANY_CHANNEL_ID.test(item)
    )
    state.uninstalledIds = uniqueIds(ids)
    if (state.uninstalledIds.length !== raw.uninstalledIds.length) changed = true
  }

  const seen = new Set<string>()
  if (Array.isArray(raw.installed)) {
    for (const entry of raw.installed) {
      const record = parseInstalledRecord(entry)
      if (record === null) {
        // Isolation, not deletion: the raw entry is written back verbatim and never run.
        state.isolated.push(entry)
        continue
      }
      if (seen.has(record.id)) continue
      seen.add(record.id)
      state.installed.push(record)
    }
  }

  const status = parseStatus(raw.check)
  if (raw.check !== undefined && status.status === 'idle') {
    const reported = isRecord(raw.check) ? raw.check.status : undefined
    if (reported === 'checking') changed = true
  }
  state.check = status

  return { state, changed }
}

function toFile(state: ChannelRegistryState): Record<string, unknown> {
  return {
    version: REGISTRY_STATE_VERSION,
    acceptedSequence: state.acceptedSequence,
    acceptedIndexSha256: state.acceptedIndexSha256,
    acceptedKeyId: state.acceptedKeyId,
    revokedIds: [...state.revokedIds],
    // Regenerated for this exact write; never copied from the previous file.
    pointerSha256: channelRegistryPointerChecksum(state),
    installed: [...state.installed.map(cloneInstalled), ...state.isolated],
    uninstalledIds: [...state.uninstalledIds],
    check: { ...state.check }
  }
}

/**
 * Installed defaults (SPEC 026 §3.4.2): the packaged channels are installed records on a fresh
 * profile, are refreshed when an app release bumps the snapshot, and are never re-added after the
 * user uninstalled one (`uninstalledIds` is the durable opt-out).
 */
function seedBundledDefaults(
  state: ChannelRegistryState,
  bundled: BundledRegistry,
  bundledIndexSha256: string
): boolean {
  let changed = false

  // SPEC 032 §2.2 — a `bundled` record pinned to a body the snapshot no longer carries (the channel
  // left `PREINSTALLED_IDS`) can never resolve again, so it is dropped instead of lingering as an
  // unavailable install. Registry and local records, the opt-out list and every account stay as
  // they are: only the app's own packaged promise is withdrawn.
  const live = state.installed.filter((record) => {
    if (record.source !== 'bundled') return true
    if (record.sha256 !== null && bundled.objects[record.sha256] !== undefined) return true
    changed = true
    return false
  })
  if (changed) state.installed = live

  const installedIds = new Set(state.installed.map((record) => record.id))
  const optedOut = new Set(state.uninstalledIds)
  for (const entry of bundled.index.entries) {
    // SPEC 030 §2.2 — only a channel whose rule body is actually packaged may be installed by
    // default; a catalog-only row such as `opencsg` stays a remote offer the user installs himself.
    if (bundled.objects[entry.sha256] === undefined) continue
    const existing = state.installed.find((record) => record.id === entry.id)
    if (existing !== undefined) {
      // A hot-updated registry version (source 'registry') is left alone; only the shipped copy
      // follows the app release.
      if (existing.source === 'bundled' &&
          (existing.version !== entry.version || existing.sha256 !== entry.sha256)) {
        existing.name = entry.name
        existing.version = entry.version
        existing.sha256 = entry.sha256
        existing.evidenceIndexSha256 = bundledIndexSha256
        existing.evidenceSequence = bundled.index.sequence
        changed = true
      }
      continue
    }
    if (optedOut.has(entry.id)) continue
    state.installed.push({
      id: entry.id,
      name: entry.name,
      version: entry.version,
      source: 'bundled',
      sha256: entry.sha256,
      grantFingerprint: null,
      status: 'active',
      evidenceIndexSha256: bundledIndexSha256,
      evidenceSequence: bundled.index.sequence
    })
    installedIds.add(entry.id)
    changed = true
  }
  return changed
}

export function createChannelRegistryStore(deps: ChannelRegistryStoreDeps): ChannelRegistryStore {
  const bundled = deps.bundled ?? bundledRegistry
  const keys = deps.keys ?? {}
  const paths = channelRegistryPaths(deps.userData)
  const writeState = deps.writeState ?? writeJsonAtomic
  const writeBytes = deps.writeBytes ?? writeFileAtomic
  const bundledIndexSha256 = sha256Hex(bundled.indexBytes)

  let state: ChannelRegistryState = baselineState(bundled)
  seedBundledDefaults(state, bundled, bundledIndexSha256)
  let loaded: Promise<ChannelRegistryState> | null = null
  let queue: Promise<unknown> = Promise.resolve()

  function snapshot(): ChannelRegistryState {
    return cloneState(state)
  }

  async function persist(next: ChannelRegistryState): Promise<void> {
    await writeState(paths.state, toFile(next))
    // Only a completed swap may change what readers see.
    state = next
  }

  async function writeIndexSnapshot(bytes: Buffer, signature: string): Promise<{ sha256: string }> {
    if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > MAX_REGISTRY_INDEX_BYTES) {
      throw registryError('registry_index_too_large')
    }
    const digest = sha256Hex(bytes)
    // Signature first: a crash in between leaves an index without a signature, which `readIndex`
    // treats as absent, never as a valid accepted directory.
    await writeBytes(join(paths.indexes, `${digest}.sig`), Buffer.from(signature, 'utf8'))
    await writeBytes(join(paths.indexes, `${digest}.json`), bytes)
    return { sha256: digest }
  }

  async function readIndexSnapshot(digest: string): Promise<{ bytes: Buffer; signature: string } | null> {
    if (!SHA256_HEX.test(digest)) return null
    let bytes: Buffer
    let signature: string
    try {
      bytes = await readFile(join(paths.indexes, `${digest}.json`))
      signature = (await readFile(join(paths.indexes, `${digest}.sig`), 'utf8')).trim()
    } catch {
      return null
    }
    if (bytes.length === 0 || bytes.length > MAX_REGISTRY_INDEX_BYTES) return null
    return { bytes, signature }
  }

  /** The packaged snapshot must always be present as immutable evidence, even after a crash. */
  async function ensureBundledIndexSnapshot(): Promise<void> {
    const stored = await readIndexSnapshot(bundledIndexSha256)
    if (stored !== null &&
        stored.bytes.equals(bundled.indexBytes) &&
        stored.signature === bundled.signature.trim()) {
      return
    }
    await writeIndexSnapshot(bundled.indexBytes, bundled.signature)
  }

  /**
   * SPEC 026 §3.1.3.2 — the signed evidence the accepted pointer names.
   *
   * `state.json` is a cumulative copy of the directory's revocation list, never its owner: a state
   * file whose array was emptied (or replaced by a shorter one) must not lift a revocation the
   * signed evidence still carries. Only bytes that hash to the pointer *and* verify against the
   * shipped keys contribute, so a truncated snapshot or a foreign signature can neither add nor
   * remove a revocation. Because the evidence also carries its own `sequence` and `keyId`, the
   * caller must compare them with the pointer: parameters that do not describe these bytes are a
   * damaged pointer, not a replay window.
   *
   * Returns `null` when the referenced snapshot cannot be re-verified at all (absent, wrong digest,
   * unknown/invalid signature). That is handled by the checksum-protected revocation list alone.
   */
  async function readAcceptedEvidence(digest: string): Promise<{
    sequence: number
    keyId: string
    revokedIds: string[]
  } | null> {
    if (digest === bundledIndexSha256) {
      return {
        sequence: bundled.index.sequence,
        keyId: bundled.index.keyId,
        revokedIds: [...bundled.index.revokedIds]
      }
    }
    const stored = await readIndexSnapshot(digest)
    if (stored === null || sha256Hex(stored.bytes) !== digest) return null
    try {
      // The signature, the key id and the id shape of every element are re-checked here.
      const index = verifyIndex(stored.bytes, stored.signature, keys)
      return {
        sequence: index.sequence,
        keyId: index.keyId,
        revokedIds: index.revokedIds.filter((id) => CHANNEL_ID.test(id))
      }
    } catch {
      return null
    }
  }

  async function loadOnce(): Promise<ChannelRegistryState> {
    let text: string | null = null
    try {
      text = await readFile(paths.state, 'utf8')
    } catch (error) {
      // ENOENT is a genuine first start. Any other read failure (AV lock, permission, truncation
      // at the FS layer) is NOT: fail closed and leave the file alone.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw registryError('registry_state_unreadable', error)
      }
    }

    let next: ChannelRegistryState
    let changed = false
    if (text === null) {
      next = baselineState(bundled)
      changed = true
    } else {
      let raw: unknown
      try {
        raw = JSON.parse(text.replace(/^\uFEFF/, '')) as unknown
      } catch {
        throw registryError('registry_state_corrupt')
      }
      const parsed = parseState(raw, bundled)
      if (parsed === null) throw registryError('registry_state_corrupt')
      next = parsed.state
      changed = parsed.changed
    }

    // The packaged snapshot is the floor: a state that predates it (or a damaged pointer) may be
    // raised to the shipped baseline, never below it.
    if (next.acceptedSequence < bundled.index.sequence) {
      applyBaselinePointer(next, bundled)
      changed = true
    }
    // SPEC 026 §3.1.3.2 — the bundled snapshot's revocations are part of the effective list and
    // can never be dropped by a later write.
    const revoked = unionIds(next.revokedIds, bundled.index.revokedIds)
    if (!sameIds(revoked, next.revokedIds)) {
      next.revokedIds = revoked
      changed = true
    }

    // SPEC 026 §3.1.3.2 — and so are the revocations the accepted directory itself carried. A
    // `state.json` whose array was emptied by hand must not resurrect a channel the signed evidence
    // revoked; only a directory that still verifies against the shipped keys may contribute, so a
    // tampered or half-written snapshot cannot invent a revocation either.
    if (next.acceptedIndexSha256 !== null) {
      const evidence = await readAcceptedEvidence(next.acceptedIndexSha256)
      if (evidence !== null) {
        // The pointer must describe these exact signed bytes. A watermark or key id that does not
        // match the sequence/keyId the signature covers is corruption: accepting it would reopen
        // the replay window the watermark exists to close. Refuse before anyone can use it.
        if (evidence.sequence !== next.acceptedSequence || evidence.keyId !== next.acceptedKeyId) {
          throw registryError('registry_state_corrupt')
        }
        const cumulative = unionIds(next.revokedIds, evidence.revokedIds)
        if (!sameIds(cumulative, next.revokedIds)) {
          next.revokedIds = cumulative
          changed = true
        }
      }
    }

    // SPEC 026 §3.1.4 — a key removed by an emergency release resets the pointer and the replay
    // watermark to the packaged baseline, and every dynamic authorization must be re-confirmed by
    // the current trusted directory: clearing the evidence makes the client resolve such rules
    // against the accepted index only (listed there → resume, absent → paused). Installed records,
    // account material and the pinned grant fingerprints all stay.
    if (next.acceptedKeyId !== null &&
        !Object.prototype.hasOwnProperty.call(keys, next.acceptedKeyId) &&
        Object.prototype.hasOwnProperty.call(keys, bundled.index.keyId)) {
      applyBaselinePointer(next, bundled)
      for (const record of next.installed) {
        if (record.source !== 'registry') continue
        record.evidenceIndexSha256 = null
        record.evidenceSequence = null
      }
      changed = true
    }

    await ensureBundledIndexSnapshot()
    if (seedBundledDefaults(next, bundled, bundledIndexSha256)) changed = true

    if (changed) await persist(next)
    state = next
    return snapshot()
  }

  function load(): Promise<ChannelRegistryState> {
    loaded ??= loadOnce()
    return loaded
  }

  async function update(edit: (draft: ChannelRegistryState) => void | Promise<void>): Promise<ChannelRegistryState> {
    const task = queue.catch(() => undefined).then(async () => {
      const before = cloneState(state)
      const draft = cloneState(state)
      await edit(draft)

      // Hard red line: the replay watermark never goes down and no revocation may be lost here.
      draft.acceptedSequence = Math.max(before.acceptedSequence, draft.acceptedSequence)
      if (draft.acceptedSequence === before.acceptedSequence) {
        // A non-null accepted digest can never be swapped at the same sequence; a null one (damaged
        // state) may be re-established once, which is the only repair allowed here.
        if (before.acceptedIndexSha256 !== null) {
          draft.acceptedIndexSha256 = before.acceptedIndexSha256
          draft.acceptedKeyId = before.acceptedKeyId
        }
      } else if (draft.acceptedIndexSha256 === null) {
        // Advancing the sequence without the directory digest would break the replay check.
        draft.acceptedSequence = before.acceptedSequence
        draft.acceptedIndexSha256 = before.acceptedIndexSha256
        draft.acceptedKeyId = before.acceptedKeyId
      }
      draft.revokedIds = unionIds(before.revokedIds, bundled.index.revokedIds, draft.revokedIds)
      draft.installed = draft.installed.map(cloneInstalled)
      draft.uninstalledIds = uniqueIds(draft.uninstalledIds)
      draft.isolated = [...draft.isolated]

      await persist(cloneState(draft))
      return snapshot()
    })
    queue = task
    return await task
  }

  async function writeObject(digest: string, bytes: Buffer): Promise<void> {
    if (!SHA256_HEX.test(digest) || sha256Hex(bytes) !== digest) {
      throw registryError('registry_object_invalid')
    }
    if (bytes.length === 0 || bytes.length > MAX_REGISTRY_OBJECT_BYTES) {
      throw registryError('registry_object_invalid')
    }
    await writeBytes(join(paths.objects, `${digest}.json`), bytes)
  }

  async function readObject(digest: string): Promise<Buffer | null> {
    if (!SHA256_HEX.test(digest)) return null
    try {
      return await readFile(join(paths.objects, `${digest}.json`))
    } catch {
      return null
    }
  }

  /** SPEC 030 §2.2 — `icons/<sha256>.<png|svg>`; the digest and mime come from the signed index. */
  function iconPath(meta: ChannelRegistryIcon): string | null {
    if (!SHA256_HEX.test(meta.sha256)) return null
    return join(paths.iconsDir, `${meta.sha256}.${iconExtensionForMime(meta.mime)}`)
  }

  async function writeIcon(bytes: Buffer, meta: ChannelRegistryIcon): Promise<void> {
    // Verification happens before the write, so a bad download never lands on disk.
    const verified = verifyIcon(bytes, meta)
    const file = iconPath(meta)
    if (file === null) throw registryError('registry_object_invalid')
    await writeBytes(file, verified)
  }

  async function readIcon(meta: ChannelRegistryIcon): Promise<Buffer | null> {
    const file = iconPath(meta)
    if (file === null) return null
    let bytes: Buffer
    try {
      bytes = await readFile(file)
    } catch {
      return null
    }
    try {
      // A persisted file is never trusted on its own: a truncated or swapped icon is "missing".
      return verifyIcon(bytes, meta)
    } catch {
      return null
    }
  }

  async function writeLocal(id: string, bytes: Buffer): Promise<void> {
    if (!ANY_CHANNEL_ID.test(id) || !id.startsWith('local-')) throw registryError('registry_object_invalid')
    if (bytes.length === 0 || bytes.length > MAX_REGISTRY_OBJECT_BYTES) throw registryError('registry_object_invalid')
    await writeBytes(join(paths.local, `${id}.json`), bytes)
  }

  async function readLocal(id: string): Promise<Buffer | null> {
    if (!ANY_CHANNEL_ID.test(id) || !id.startsWith('local-')) return null
    try {
      return await readFile(join(paths.local, `${id}.json`))
    } catch {
      return null
    }
  }

  async function removeLocal(id: string): Promise<void> {
    if (!ANY_CHANNEL_ID.test(id) || !id.startsWith('local-')) return
    await rm(join(paths.local, `${id}.json`), { force: true })
  }

  async function prune(keep: RegistryPruneKeep): Promise<void> {
    const objectShas = new Set(keep.objectShas)
    const indexShas = new Set(keep.indexShas)
    const localIds = new Set(keep.localIds)
    const iconFiles = new Set(keep.iconFiles)
    // The packaged snapshot is always retained: it is both the floor and the fallback body source.
    indexShas.add(bundledIndexSha256)

    await pruneDirectory(paths.indexes, (name) => {
      const extension = extname(name)
      if (extension !== '.json' && extension !== '.sig') return false
      const digest = basename(name, extension)
      return SHA256_HEX.test(digest) && !indexShas.has(digest)
    })
    await pruneDirectory(paths.objects, (name) => {
      if (extname(name) !== '.json') return false
      const digest = basename(name, '.json')
      return SHA256_HEX.test(digest) && !objectShas.has(digest)
    })
    await pruneDirectory(paths.local, (name) => {
      if (extname(name) !== '.json') return false
      return !localIds.has(basename(name, '.json'))
    })
    // SPEC 030 §2.2 — keep an icon only while a catalog or installed channel still names its exact
    // `<sha256>.<ext>` file; every other managed icon file is orphaned cache and is removed.
    await pruneDirectory(paths.iconsDir, (name) => {
      const extension = extname(name)
      if (extension !== '.png' && extension !== '.svg') return false
      const digest = basename(name, extension)
      return SHA256_HEX.test(digest) && !iconFiles.has(`${digest}${extension}`)
    })
  }

  return {
    paths,
    load,
    state: snapshot,
    update,
    writeIndex: writeIndexSnapshot,
    readIndex: readIndexSnapshot,
    writeObject,
    readObject,
    writeIcon,
    readIcon,
    writeLocal,
    readLocal,
    removeLocal,
    prune
  }
}

async function pruneDirectory(directory: string, shouldRemove: (name: string) => boolean): Promise<void> {
  let names: string[]
  try {
    names = await readdir(directory)
  } catch {
    return
  }
  for (const name of names) {
    if (!shouldRemove(name)) continue
    await rm(join(directory, name), { force: true }).catch(() => undefined)
  }
}
