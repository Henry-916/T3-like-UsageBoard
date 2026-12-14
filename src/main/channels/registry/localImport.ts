import { randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { extname } from 'node:path'
import { localUsageLedgerDefinitionSchema } from '../../../shared/channelTypes'
import type {
  LocalChannelImportMode,
  LocalChannelImportPreview,
  LocalUsageLedgerDefinition
} from '../../../shared/channelTypes'
import { compareVersions } from './verify'
import { ChannelRegistryError, registryError, sha256Hex } from './store'

/**
 * SPEC 026 §3.3.4 — the local no-network rule import: two-step, digest-pinned and confined to
 * `local_usage_ledger` bodies.
 *
 * The renderer only ever receives a token. The bytes read during `preview()` are kept in memory
 * with their SHA-256, so replacing the file on disk between preview and confirm can never change
 * what gets installed. Everything is re-parsed from those bytes at confirm time; the stored
 * definition object is never trusted.
 */

/** SPEC 026 §3.3.4 — the picker filters `.json`; the main process enforces the size cap too. */
export const MAX_LOCAL_IMPORT_BYTES = 65_536

/** A stalled confirm dialog is abandoned rather than left usable forever. */
export const LOCAL_IMPORT_TOKEN_TTL_MS = 15 * 60_000

export interface LocalImportCandidate {
  /** The exact file bytes: hashed, stored and re-parsed verbatim. */
  bytes: Buffer
  sha256: string
  definition: LocalUsageLedgerDefinition
}

export interface LocalImportCurrent {
  version: string
  sha256: string
}

export interface LocalImportDecision {
  mode: LocalChannelImportMode
  previousVersion?: string
}

export interface LocalImporterDeps {
  now: () => number
  /** The installed record for one id, or null when the id is free. */
  installedRecord: (id: string) => LocalImportCurrent | null
  /** Bundled + registry ids: a local rule may never shadow an official channel. */
  officialIds: () => ReadonlySet<string>
  /** Runs the write under the client's commit lock and re-classifies against fresh state. */
  commit: (candidate: LocalImportCandidate) => Promise<'installed' | 'already_installed'>
}

export interface LocalImporter {
  preview: (filePath: string) => Promise<LocalChannelImportPreview>
  confirm: (token: string) => Promise<void>
}

interface TokenSnapshot {
  bytes: Buffer
  sha256: string
  expiresAt: number
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * Parses file bytes as a local ledger rule. The shared schema already enforces the `local-`
 * namespace, `kind: 'local_usage_ledger'` and the "no duplicate key after model normalization"
 * rule, so a bare network definition or an offline signed bundle never reaches the matrix.
 */
export function parseLocalChannelImport(bytes: Buffer): LocalImportCandidate {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > MAX_LOCAL_IMPORT_BYTES) {
    throw registryError('local_import_invalid')
  }
  let raw: unknown
  try {
    raw = JSON.parse(stripBom(bytes.toString('utf8'))) as unknown
  } catch {
    throw registryError('local_import_invalid')
  }
  const parsed = localUsageLedgerDefinitionSchema.safeParse(raw)
  if (!parsed.success) throw registryError('local_import_invalid')
  return { bytes, sha256: sha256Hex(bytes), definition: parsed.data }
}

/**
 * SPEC 026 §3.3.4 upgrade matrix. Only a first install, a strictly higher version or the exact
 * same bytes at the same version pass; everything else is a refused import.
 */
export function classifyLocalImport(
  candidate: LocalImportCandidate,
  current: LocalImportCurrent | null,
  officialIds: ReadonlySet<string>
): LocalImportDecision {
  const { definition } = candidate
  if (!definition.id.startsWith('local-')) throw registryError('local_import_invalid')
  if (officialIds.has(definition.id)) throw registryError('local_import_conflict')
  if (current === null) return { mode: 'install' }

  const ordering = compareVersions(definition.version, current.version)
  if (ordering > 0) return { mode: 'upgrade', previousVersion: current.version }
  if (ordering === 0) {
    if (current.sha256 === candidate.sha256) {
      return { mode: 'already_installed', previousVersion: current.version }
    }
    // Same version, different bytes: never silently replace a rule the user already trusted.
    throw registryError('local_import_version_conflict')
  }
  throw registryError('local_import_downgrade')
}

export async function readLocalImportFile(filePath: string): Promise<LocalImportCandidate> {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    throw registryError('local_import_invalid')
  }
  if (extname(filePath).toLowerCase() !== '.json') throw registryError('local_import_invalid')

  // One handle for both steps: the file the size check approved is the file that gets read, and the
  // cap is enforced on the bytes actually read instead of on a `stat` a replacing writer could
  // outrun. At most `MAX_LOCAL_IMPORT_BYTES + 1` bytes are ever allocated or consumed — one byte
  // past the cap is enough to prove the file is too large without buffering it (SPEC 026 §3.3.4).
  let handle: FileHandle
  try {
    handle = await open(filePath, 'r')
  } catch {
    throw registryError('local_import_unreadable')
  }
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw registryError('local_import_invalid')
    if (info.size > MAX_LOCAL_IMPORT_BYTES) throw registryError('local_import_too_large')

    const buffer = Buffer.alloc(MAX_LOCAL_IMPORT_BYTES + 1)
    let filled = 0
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled)
      if (bytesRead === 0) break
      filled += bytesRead
    }
    if (filled > MAX_LOCAL_IMPORT_BYTES) throw registryError('local_import_too_large')
    // Copy out of the oversized scratch buffer so the candidate owns exactly its own bytes.
    return parseLocalChannelImport(Buffer.from(buffer.subarray(0, filled)))
  } catch (error) {
    if (error instanceof ChannelRegistryError) throw error
    throw registryError('local_import_unreadable')
  } finally {
    await handle.close().catch(() => undefined)
  }
}

export function createLocalImporter(deps: LocalImporterDeps): LocalImporter {
  const tokens = new Map<string, TokenSnapshot>()

  function dropExpired(now: number): void {
    for (const [token, snapshot] of tokens) {
      if (now > snapshot.expiresAt) tokens.delete(token)
    }
  }

  async function preview(filePath: string): Promise<LocalChannelImportPreview> {
    const candidate = await readLocalImportFile(filePath)
    const decision = classifyLocalImport(
      candidate,
      deps.installedRecord(candidate.definition.id),
      deps.officialIds()
    )
    const now = deps.now()
    dropExpired(now)
    const token = randomUUID()
    tokens.set(token, {
      bytes: candidate.bytes,
      sha256: candidate.sha256,
      expiresAt: now + LOCAL_IMPORT_TOKEN_TTL_MS
    })
    return {
      token,
      sha256: candidate.sha256,
      definition: candidate.definition,
      mode: decision.mode,
      ...(decision.previousVersion === undefined ? {} : { previousVersion: decision.previousVersion })
    }
  }

  async function confirm(token: string): Promise<void> {
    if (typeof token !== 'string' || token.trim().length === 0) {
      throw registryError('local_import_token_invalid')
    }
    const snapshot = tokens.get(token)
    if (!snapshot) throw registryError('local_import_token_invalid')
    const now = deps.now()
    if (now > snapshot.expiresAt) {
      tokens.delete(token)
      throw registryError('local_import_token_expired')
    }

    // Re-derive everything from the remembered bytes: a swapped file path or a mutated preview
    // object cannot change the rule that is about to be written.
    const candidate = parseLocalChannelImport(snapshot.bytes)
    if (candidate.sha256 !== snapshot.sha256) throw registryError('local_import_tampered')

    await deps.commit(candidate)
    // Single use on success; a failed write leaves the token usable for one retry.
    tokens.delete(token)
  }

  return { preview, confirm }
}
