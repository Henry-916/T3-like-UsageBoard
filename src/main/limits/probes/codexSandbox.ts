import { mkdtemp, mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { DiscoveredAccount } from '../../../shared/types'
import { credentialCandidates, isolatedCliEnvironment, record, safeCliDirectory, text } from './cli'
import { codexAppServerArgs } from './codexLaunch'

/**
 * Shared Codex sandbox plumbing (SPEC 018 §2.1.2): one place that seeds an isolated
 * `CODEX_HOME` from a managed credential and writes a refreshed/rotated `auth.json`
 * back through compare-and-swap.
 */

export interface CodexOAuthSource {
  /** Credential file the sandbox auth was seeded from; undefined for in-memory slots. */
  path?: string
  /** Canonical credential text used for the compare-and-swap write-back check. */
  raw: string
  auth: Record<string, unknown>
  accountId?: string
}

export interface ReadCodexOAuthResult {
  source?: CodexOAuthSource
  /** At least one candidate credential carries `OPENAI_API_KEY` instead of OAuth tokens. */
  apiKeyOnly: boolean
}

export type CodexCredentialReader = (path: string) => Promise<unknown>

/**
 * Compare-and-swap write-back for a managed credential file.
 *
 * `expectedRaw` is the canonical `JSON.stringify` of the credential object this sandbox was
 * seeded from — never necessarily the original file bytes — because credentials are read as
 * parsed JSON (an encrypted account snapshot has no plain text at all). Implementations must
 * therefore compare the current credential semantically against `expectedRaw` and refuse to
 * overwrite a file that was changed externally in the meantime.
 */
export type UpdateCredential = (filePath: string, expectedRaw: string, nextRaw: string) => Promise<boolean>

/** Arguments that make the official CLI use the sandbox `auth.json` instead of a keyring. */
export const CODEX_APP_SERVER_ARGS: readonly string[] = codexAppServerArgs({ fileTokenStore: true })

const CODEX_CONFIG_TOML = 'cli_auth_credentials_store = "file"\n'

async function decodeSlot(blob: Buffer): Promise<unknown> {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(blob)) as unknown
  } catch { return undefined }
}

function validTokens(value: unknown): Record<string, unknown> | undefined {
  const tokens = record(record(value)?.tokens)
  return text(tokens?.access_token) || text(tokens?.refresh_token) ? tokens : undefined
}

/** Reads the first usable Codex OAuth credential (file candidates first, then the active slot). */
export async function readCodexOAuthSource(
  account: DiscoveredAccount, readCredential: CodexCredentialReader
): Promise<ReadCodexOAuthResult> {
  let sawApiKey = false
  const candidates: { path?: string; value: unknown }[] = []
  for (const path of credentialCandidates(account)) {
    // Never read or hand a protected T3-managed location to the official CLI.
    if (!await safeCliDirectory(dirname(path))) continue
    const value = await readCredential(path).catch(() => undefined)
    if (value !== undefined) candidates.push({ path, value })
  }
  if (account.currentCredential) {
    const value = await decodeSlot(account.currentCredential)
    if (value !== undefined) candidates.push({ value })
  }
  let source: CodexOAuthSource | undefined
  for (const candidate of candidates) {
    const auth = record(candidate.value)
    if (text(auth?.OPENAI_API_KEY)) sawApiKey = true
    const tokens = validTokens(auth)
    if (!tokens || source || !auth) continue
    const accountId = text(tokens.account_id) ?? text(tokens.chatgpt_account_id)
    source = {
      ...(candidate.path !== undefined ? { path: candidate.path } : {}),
      raw: JSON.stringify(candidate.value),
      auth,
      ...(accountId ? { accountId } : {})
    }
  }
  // "API key only" means there is no OAuth token to run the official CLI with.
  return { ...(source ? { source } : {}), apiKeyOnly: !source && sawApiKey }
}

export interface CodexSandboxOptions {
  updateCredential?: UpdateCredential
  /** Create an empty working directory inside the sandbox instead of running at its root. */
  withEmptyCwd?: boolean
}

export interface CodexSandboxHandle {
  sandboxDir: string
  cwd: string
  env: NodeJS.ProcessEnv
}

const rotatedTokenFields = ['access_token', 'refresh_token', 'id_token'] as const

function stamp(value: unknown): string | undefined {
  const string = text(value)
  if (string) return string
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : undefined
}

function tokenChanged(before: Record<string, unknown>, after: Record<string, unknown>): boolean {
  const left = record(before.tokens)
  const right = record(after.tokens)
  // Codex keeps the OAuth tokens nested and the refresh timestamp beside them.
  return rotatedTokenFields.some(field => text(left?.[field]) !== text(right?.[field])) ||
    stamp(before.last_refresh) !== stamp(after.last_refresh)
}

/**
 * Runs `run` inside an isolated `CODEX_HOME` seeded from `source`. Afterwards — before any
 * cleanup — a rotated sandbox `auth.json` is written back through `updateCredential` so the
 * official CLI's refresh/rotation is never lost. Cleanup always scrubs the secret first.
 */
export async function withCodexAuthSandbox<T>(
  source: CodexOAuthSource, options: CodexSandboxOptions, run: (handle: CodexSandboxHandle) => Promise<T>
): Promise<T> {
  const base = await safeCliDirectory(tmpdir())
  if (!base) throw new Error('Unsafe temporary directory')
  const sandboxDir = await mkdtemp(join(base, 'usage-codex-sandbox-'))
  const authPath = join(sandboxDir, 'auth.json')
  const configPath = join(sandboxDir, 'config.toml')
  let cwd = sandboxDir
  try {
    await writeFile(authPath, source.raw, { flag: 'wx', mode: 0o600 })
    await writeFile(configPath, CODEX_CONFIG_TOML, { flag: 'wx', mode: 0o600 })
    if (options.withEmptyCwd) {
      cwd = join(sandboxDir, 'empty-cwd')
      await mkdir(cwd, { mode: 0o700 })
    }
  } catch (error) {
    await rm(sandboxDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined)
    throw error
  }
  const env = isolatedCliEnvironment('CODEX_HOME', sandboxDir)
  try {
    return await run({ sandboxDir, cwd, env })
  } finally {
    if (source.path && options.updateCredential) {
      const nextRaw = await readFile(authPath, 'utf8').catch(() => undefined)
      const nextAuth = nextRaw === undefined ? undefined : safeParse(nextRaw)
      // Only a credential the CLI actually refreshed/rotated is worth a compare-and-swap write.
      if (nextRaw && nextAuth && validTokens(nextAuth) && tokenChanged(source.auth, nextAuth)) {
        await options.updateCredential(source.path, source.raw, nextRaw).catch(() => undefined)
      }
    }
    await unlink(authPath).catch(() => undefined)
    await rm(sandboxDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined)
  }
}

function safeParse(raw: string): Record<string, unknown> | undefined {
  try {
    return record(JSON.parse(raw) as unknown)
  } catch { return undefined }
}
