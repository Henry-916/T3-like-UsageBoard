import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { z } from 'zod'
import { cliToken } from './antigravityToken'

/**
 * Shared launcher for the official Antigravity CLI (SPEC 019 §2.1).
 *
 * Two explicit modes keep the child from inheriting the host profile:
 * - `native-auth` uses the Windows session credential (`CredReadW`) for the active account.
 * - `file-auth` seeds a credential into the standard CLI path for an inactive account.
 *
 * The login flow (`agy acp --login`) keeps its own `antigravity-acp` directory and only reuses
 * the primitives below.
 */

export type AgyCredential = z.infer<typeof cliToken>
export type AgyAuthMode = 'native' | 'file'
export type AgyAuthMethod = 'consumer' | 'gcp'

/** The standard CLI (usage/models/-p) has no `--app-data-dir`; it always reads this path. */
export const AGY_TOKEN_RELATIVE_PATH = join('.gemini', 'antigravity-cli', 'antigravity-oauth-token')

/** The binary only accepts the exact lowercase string, unlike the old `1`. */
export const AGY_CLI_DISABLE_AUTO_UPDATE = 'true'
/** Real name of the forced file-token switch; `AGY_ACP_FORCE_FILE_STORAGE` does not exist. */
export const AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1'

/** Explicit, non-guessed refusal for an auth method the CLI does not understand. */
export class UnsupportedAgyAuthMethodError extends Error {
  readonly code = 'unsupported_auth_method'

  constructor() {
    super('unsupported_auth_method')
    this.name = 'UnsupportedAgyAuthMethodError'
  }
}

/**
 * Maps a stored credential's `auth_method` for the standard CLI.
 *
 * Only the unambiguous legacy alias `oauth-personal` is converted. Unknown values (including
 * `oauth-business`) and a missing method are refused instead of guessed, so an enterprise
 * account is never silently run as a consumer one.
 */
export function agyAuthMethod(value: unknown): AgyAuthMethod {
  if (value === 'consumer' || value === 'gcp') return value
  if (value === 'oauth-personal') return 'consumer'
  throw new UnsupportedAgyAuthMethodError()
}

/**
 * Whitelisted system variables. Provider API keys, OAuth overrides, `SSH_*`, and every
 * `AGY_*`/`GEMINI_*` variable are deliberately absent, so the child cannot inherit the host
 * profile or a forced storage mode.
 */
const AGY_ENV_ALLOW = [
  'PATH', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATHEXT',
  'LANG', 'LC_ALL', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'SSL_CERT_FILE', 'SSL_CERT_DIR'
] as const

function hostValue(key: string): string | undefined {
  const direct = process.env[key]
  if (direct !== undefined) return direct
  if (process.platform !== 'win32') return undefined
  return Object.entries(process.env).find(([name]) => name.toUpperCase() === key)?.[1]
}

/** A scratch root whose drive letter is mirrored into `HOMEDRIVE`/`HOMEPATH` on Windows. */
function homeDrive(root: string): { HOMEDRIVE?: string; HOMEPATH?: string } {
  if (process.platform !== 'win32' || !/^[a-z]:[\\/]/i.test(root)) return {}
  return { HOMEDRIVE: root.slice(0, 2), HOMEPATH: root.slice(2) }
}

/**
 * Credential-free environment for one CLI run. `USERPROFILE` decides where the Windows binary
 * looks for its MCP configuration, so pointing it at the scratch root skips the user's
 * `~/.gemini/config/mcp_config.json` (and its MCP/tool grandchildren) entirely.
 */
export function agyEnvironment(root: string, mode: AgyAuthMode): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of AGY_ENV_ALLOW) {
    const value = hostValue(key)
    if (value !== undefined) env[key] = value
  }
  Object.assign(env, {
    USERPROFILE: root,
    HOME: root,
    APPDATA: root,
    LOCALAPPDATA: root,
    GEMINI_HOME: root,
    XDG_CONFIG_HOME: root,
    XDG_DATA_HOME: root,
    XDG_CACHE_HOME: root,
    XDG_STATE_HOME: root,
    // TEMP/TMP are allowlisted system variables: keep the host value when present and only
    // fall back to the scratch root.
    TEMP: hostValue('TEMP') ?? root,
    TMP: hostValue('TMP') ?? root,
    TMPDIR: hostValue('TMPDIR') ?? root,
    AGY_CLI_DISABLE_AUTO_UPDATE,
    ...homeDrive(root)
  })
  if (mode === 'file') env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = AGY_CLI_FORCE_FILE_TOKEN_STORAGE
  return env
}

export interface AgyScratch {
  mode: AgyAuthMode
  root: string
  cwd: string
  env: NodeJS.ProcessEnv
  /** Present only in `file` mode. */
  tokenPath?: string
}

export interface AgyScratchOptions {
  mode: AgyAuthMode
  /** Full credential document (auth method plus `token`) for `file` mode. */
  credential?: Record<string, unknown>
  tempRoot?: string
  signal?: AbortSignal
}

/**
 * Creates a private scratch root with an empty working directory. `file` mode seeds the
 * standard CLI token path, converting only the legacy `oauth-personal` alias.
 */
export async function createAgyScratch(options: AgyScratchOptions): Promise<AgyScratch> {
  let root: string | undefined
  let tokenPath: string | undefined
  try {
    root = await mkdtemp(join(options.tempRoot ?? tmpdir(), 'usage-agy-cli-'))
    const cwd = join(root, 'cwd')
    await mkdir(cwd, { recursive: true, mode: 0o700 })
    const env = agyEnvironment(root, options.mode)
    if (options.mode === 'native') return { mode: 'native', root, cwd, env }
    const credential = options.credential
    if (!credential) throw new Error('missing antigravity credential')
    tokenPath = join(root, AGY_TOKEN_RELATIVE_PATH)
    await mkdir(dirname(tokenPath), { recursive: true, mode: 0o700 })
    const document = { ...credential, auth_method: agyAuthMethod(credential.auth_method) }
    await writeFile(tokenPath, `${JSON.stringify(document)}\n`, {
      mode: 0o600, ...(options.signal ? { signal: options.signal } : {})
    })
    return { mode: 'file', root, cwd, env, tokenPath }
  } catch (error) {
    // A partially seeded token (for example an abort mid-write) is scrubbed before the root,
    // so a failed seed never leaves credential bytes behind.
    if (tokenPath) await unlink(tokenPath).catch(() => undefined)
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined)
    throw error
  }
}

/**
 * Unlinks the seeded plaintext token. True means no token file is left behind (already absent
 * counts), so a caller may treat the sandbox as secret-free.
 */
export async function unlinkAgyScratchToken(
  scratch: AgyScratch, unlinkToken: (path: string) => Promise<void> = path => unlink(path)
): Promise<boolean> {
  if (!scratch.tokenPath) return true
  try {
    await unlinkToken(scratch.tokenPath)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
  }
}

/**
 * Deletes the sandbox tree with retries. Only call this once the plaintext token is gone
 * (SPEC 020 §2.4); it may still hold a locked empty directory after the CLI exited.
 */
export async function removeAgyScratchRoot(
  scratch: AgyScratch, remove: (root: string) => Promise<void> = root => rm(root, {
    recursive: true, force: true, maxRetries: 10, retryDelay: 200
  })
): Promise<boolean> {
  try {
    await remove(scratch.root)
    return true
  } catch {
    return false
  }
}

/**
 * Scrub the secret first, then the whole root, retrying if the CLI still holds the token open.
 * Returns false when the directory could not be deleted, so a caller never reports success
 * over leftover credential material. `remove` is an injection seam for the failure path.
 */
export async function removeAgyScratch(
  scratch: AgyScratch, remove?: (root: string) => Promise<void>
): Promise<boolean> {
  await unlinkAgyScratchToken(scratch)
  return removeAgyScratchRoot(scratch, remove)
}

/** Reads the credential the CLI may have rotated inside the sandbox token file. */
export async function readAgyScratchToken(scratch: AgyScratch): Promise<AgyCredential['token'] | undefined> {
  if (!scratch.tokenPath) return undefined
  const raw = await readFile(scratch.tokenPath, 'utf8').catch(() => undefined)
  if (raw === undefined) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return undefined }
  const next = cliToken.safeParse(parsed)
  return next.success ? next.data.token : undefined
}

/**
 * Chooses the expiry to cache with a rotation: a parseable new value wins, otherwise the seed
 * expiry is kept only when it is itself valid. An unparsable value is omitted so it can never
 * discard otherwise usable access/refresh material.
 */
export function agyTokenExpiry(primary: string | undefined, fallback: string | undefined): string | undefined {
  if (primary && Number.isFinite(Date.parse(primary))) return primary
  if (fallback && Number.isFinite(Date.parse(fallback))) return fallback
  return undefined
}
