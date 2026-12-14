import { chmod, mkdir, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import { writeFileAtomic } from '../jsonFile'
import { CHANNEL_INSTANCE_ID_PATTERN } from './configStore'

export type ChannelCredentialErrorCode = 'invalid_input' | 'decrypt_failed' | 'policy_denied' | 'unknown'

/** Safe, loggable credential failure. The message is always just the code. */
export class ChannelCredentialError extends Error {
  readonly code: ChannelCredentialErrorCode
  constructor(code: ChannelCredentialErrorCode) {
    super(code)
    this.name = 'ChannelCredentialError'
    this.code = code
  }
}

export interface ChannelCredentialsStore {
  write: (instanceId: string, credentials: Record<string, string>) => Promise<void>
  read: (instanceId: string) => Promise<Record<string, string>>
  /** Raw ciphertext for rollback; `null` when the instance has no stored file. */
  readBytes: (instanceId: string) => Promise<Buffer | null>
  restore: (instanceId: string, bytes: Buffer | null) => Promise<void>
  remove: (instanceId: string) => Promise<void>
  /** Deletes per-instance directories the config no longer references. */
  cleanupOrphans: (keepInstanceIds: readonly string[]) => Promise<string[]>
}

export interface ChannelCredentialsStoreOptions {
  userData: string
  encrypt: (plain: string) => Promise<Buffer>
  decrypt: (bytes: Buffer) => Promise<string>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

export function createChannelCredentialsStore(options: ChannelCredentialsStoreOptions): ChannelCredentialsStore {
  const root = join(options.userData, 'channels')

  function assertInstanceId(instanceId: string): string {
    if (typeof instanceId !== 'string' || !CHANNEL_INSTANCE_ID_PATTERN.test(instanceId)) {
      throw new ChannelCredentialError('invalid_input')
    }
    return instanceId
  }

  async function rootRealPath(): Promise<string> {
    await mkdir(root, { recursive: true, mode: 0o700 })
    return realpath(root)
  }

  /**
   * Creates the instance directory and returns its real path after proving the
   * real path still sits under the credentials root (symlink escape guard).
   */
  async function instanceRealPath(instanceId: string): Promise<string> {
    const id = assertInstanceId(instanceId)
    const lexical = join(root, id)
    const lexicalRel = relative(root, lexical)
    if (lexicalRel !== id || lexicalRel.startsWith('..') || isAbsolute(lexicalRel)) {
      throw new ChannelCredentialError('policy_denied')
    }
    await mkdir(lexical, { recursive: true, mode: 0o700 })
    const rootReal = await rootRealPath()
    const dirReal = await realpath(lexical)
    if (!isInside(rootReal, dirReal)) throw new ChannelCredentialError('policy_denied')
    return dirReal
  }

  async function writeCiphertext(file: string, bytes: Buffer): Promise<void> {
    await writeFileAtomic(file, bytes)
    // `writeFileAtomic` already opens with 0o600; make it explicit for existing files.
    await chmod(file, 0o600).catch(() => undefined)
  }

  async function readBytes(instanceId: string): Promise<Buffer | null> {
    const id = assertInstanceId(instanceId)
    const rootReal = await rootRealPath()

    let dirReal: string
    try {
      dirReal = await realpath(join(rootReal, id))
    } catch (error) {
      // A genuinely absent directory means "no stored credential"; any other
      // read failure must surface instead of looking like a fresh instance.
      if (isMissing(error)) return null
      throw new ChannelCredentialError('unknown')
    }
    if (!isInside(rootReal, dirReal)) throw new ChannelCredentialError('policy_denied')

    // The file itself may be a symlink; resolve it and prove it stays inside
    // both the root and this instance's directory before reading any byte.
    const file = join(dirReal, 'credentials.enc')
    let fileReal: string
    try {
      fileReal = await realpath(file)
    } catch (error) {
      if (isMissing(error)) return null
      throw new ChannelCredentialError('unknown')
    }
    if (!isInside(rootReal, fileReal) || !isInside(dirReal, fileReal)) {
      throw new ChannelCredentialError('policy_denied')
    }

    try {
      return await readFile(fileReal)
    } catch (error) {
      if (isMissing(error)) return null
      throw new ChannelCredentialError('unknown')
    }
  }

  async function read(instanceId: string): Promise<Record<string, string>> {
    const bytes = await readBytes(instanceId)
    if (!bytes) throw new ChannelCredentialError('decrypt_failed')
    let plain: string
    try {
      plain = await options.decrypt(bytes)
    } catch {
      throw new ChannelCredentialError('decrypt_failed')
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(plain) as unknown
    } catch {
      throw new ChannelCredentialError('decrypt_failed')
    }
    if (!isRecord(parsed)) throw new ChannelCredentialError('decrypt_failed')
    const credentials: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') credentials[key] = value
    }
    return credentials
  }

  async function write(instanceId: string, credentials: Record<string, string>): Promise<void> {
    const dirReal = await instanceRealPath(instanceId)
    let bytes: Buffer
    try {
      bytes = await options.encrypt(JSON.stringify(credentials))
    } catch {
      throw new ChannelCredentialError('unknown')
    }
    try {
      await writeCiphertext(join(dirReal, 'credentials.enc'), bytes)
    } catch {
      throw new ChannelCredentialError('unknown')
    }
  }

  async function restore(instanceId: string, bytes: Buffer | null): Promise<void> {
    const dirReal = await instanceRealPath(instanceId)
    const file = join(dirReal, 'credentials.enc')
    if (bytes === null) {
      await rm(file, { force: true })
      return
    }
    await writeCiphertext(file, bytes)
  }

  async function remove(instanceId: string): Promise<void> {
    const id = assertInstanceId(instanceId)
    const rootReal = await rootRealPath()
    // Lexical target only: removing a stray symlink must never follow it.
    const target = join(rootReal, id)
    if (!isInside(rootReal, target)) throw new ChannelCredentialError('policy_denied')
    await rm(target, { recursive: true, force: true })
  }

  async function cleanupOrphans(keepInstanceIds: readonly string[]): Promise<string[]> {
    const keep = new Set(keepInstanceIds)
    let entries
    try {
      const rootReal = await rootRealPath()
      entries = await readdir(rootReal, { withFileTypes: true })
    } catch {
      return []
    }
    const removed: string[] = []
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      if (!CHANNEL_INSTANCE_ID_PATTERN.test(entry.name) || keep.has(entry.name)) continue
      await rm(join(root, entry.name), { recursive: true, force: true }).catch(() => undefined)
      removed.push(entry.name)
    }
    return removed
  }

  return { write, read, readBytes, restore, remove, cleanupOrphans }
}
