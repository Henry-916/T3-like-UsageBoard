import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, parse, resolve } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import type { DiscoveredAccount } from '../../shared/types'
import { antigravityFamilyKey } from '../../shared/usageLimits'
import {
  antigravityTokenKey, createAntigravityTokenCache,
  type AntigravityTokenCache
} from '../limits/antigravityTokenCache'
import { cliToken, renewAgyCliToken, type CliRenewParams, type CliRenewOutcome } from '../limits/probes/agyRenewal'
import { isolatedCliEnvironment, pathWithin, record, resolveAgyCli, resolveCli, text } from '../limits/probes/cli'
import { killWindowsTree } from '../processTree'

export type WakeupProvider = 'antigravity' | 'codex' | 'claude'

/** Deliberately fixed, credential-free failure reasons. Never surface CLI output or tokens. */
export type WakeupFailureReason =
  | 'cli_missing'
  | 'credential_missing'
  | 'expired'
  | 'timeout'
  | 'cancelled'
  | 'unsafe_path'
  | 'failed'

export interface WakeupRequest {
  provider: WakeupProvider
  account: DiscoveredAccount
  /** Antigravity session bucket id (for example `gemini-argon-5h`) used to pick a family model. */
  windowId?: string
  /** Optional app-quit/lifetime signal; an abort drains the bounded job and reports `cancelled`. */
  signal?: AbortSignal
}

export type WakeupResult = { ok: true } | { ok: false; reason: WakeupFailureReason }

export type WakeupExecutor = (request: WakeupRequest) => Promise<WakeupResult>

export interface WakeupExecutorDeps {
  /** Same reader used by limits probes (`accounts.readCredential`). Required on purpose: the executor never reads files itself. */
  readCredential: (path: string) => Promise<unknown>
  spawn?: typeof spawn
  now?: () => number
  home?: string
  tempRoot?: string
  resolveCli?: (command: 'codex' | 'claude') => Promise<string | undefined>
  resolveAgyCli?: typeof resolveAgyCli
  renewAgyToken?: (params: CliRenewParams) => Promise<CliRenewOutcome>
  tokenCache?: AntigravityTokenCache
  timeoutMs?: number
  terminate?: (child: ChildProcess) => Promise<void>
  modelCache?: Map<string, string>
}

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_OUTPUT_BYTES = 1024 * 1024
const PROTECTED_DIRECTORIES = ['.t3', '.codex', '.claude', '.gemini'] as const
const processModelCache = new Map<string, string>()

const CODEX_ARGS = [
  'exec', '--ephemeral', '--skip-git-repo-check', '-s', 'read-only',
  '-c', 'model_reasoning_effort="low"', 'hi'
]

const CLAUDE_ARGS = [
  '-p', 'hi', '--no-session-persistence', '--tools', '', '--max-turns', '1',
  '--strict-mcp-config', '--setting-sources', '', '--settings', '{"disableAllHooks":true}',
  '--model', 'haiku'
]

const AGY_FALLBACK_MODEL: Record<string, string> = {
  gemini: 'gemini-3.6-flash',
  '3p': 'claude-haiku-4-5',
  'gemini-argon': 'gemini-4-argon',
  'gemini-carbon': 'gemini-4-carbon'
}

class UnsafeWakeupPathError extends Error {}

interface Sandbox {
  root: string
  cwd: string
  secrets: string[]
}

interface AgyCredential {
  stored: Record<string, unknown>
  token: { access_token: string; refresh_token?: string; expiry?: string }
  authMethod: 'oauth-personal' | 'oauth-business'
}

interface ExecutorContext {
  account: DiscoveredAccount
  signal: AbortSignal
  externalSignal?: AbortSignal
  now: () => number
  remaining: () => number
  home: string
  tempRoot: string
  timeoutMs: number
  spawn: typeof spawn
  readCredential: (path: string) => Promise<unknown>
  resolveCli: (command: 'codex' | 'claude') => Promise<string | undefined>
  resolveAgyCli: typeof resolveAgyCli
  renewAgyToken: (params: CliRenewParams) => Promise<CliRenewOutcome>
  tokenCache: AntigravityTokenCache
  terminate: (child: ChildProcess) => Promise<void>
  modelCache: Map<string, string>
}

type CommandResult =
  | { kind: 'ok'; stdout: string }
  | { kind: 'timeout' }
  | { kind: 'aborted' }
  | { kind: 'failed' }

export function createWakeupExecutor(deps: WakeupExecutorDeps): WakeupExecutor {
  const spawnProcess = deps.spawn ?? spawn
  const now = deps.now ?? Date.now
  const home = deps.home ?? homedir()
  const tempRoot = deps.tempRoot ?? tmpdir()
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const tokenCache = deps.tokenCache ?? createAntigravityTokenCache()
  const modelCache = deps.modelCache ?? processModelCache

  return async (request: WakeupRequest): Promise<WakeupResult> => {
    if (request.account.provider !== request.provider) return { ok: false, reason: 'failed' }
    if (request.signal?.aborted) return { ok: false, reason: 'cancelled' }
    const controller = new AbortController()
    const externalSignal = request.signal
    const deadline = now() + Math.max(1, timeoutMs)
    const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs))
    timer.unref()
    const context: ExecutorContext = {
      account: request.account,
      signal: externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal,
      ...(externalSignal ? { externalSignal } : {}),
      now,
      remaining: () => deadline - now(),
      home,
      tempRoot,
      timeoutMs,
      spawn: spawnProcess,
      readCredential: deps.readCredential,
      resolveCli: deps.resolveCli ?? resolveCli,
      resolveAgyCli: deps.resolveAgyCli ?? resolveAgyCli,
      renewAgyToken: deps.renewAgyToken ?? renewAgyCliToken,
      tokenCache,
      terminate: deps.terminate ?? terminateProcess,
      modelCache
    }
    try {
      // Guard the home/temp roots (including physical junction targets) before resolvers or
      // credential path reads touch the filesystem.
      await assertSafeRoot(tempRoot, home)
      await assertSafeCredentialPaths(request.account, home)
      if (request.signal?.aborted) return { ok: false, reason: 'cancelled' }
      if (controller.signal.aborted) return { ok: false, reason: 'timeout' }
      if (request.provider === 'antigravity') {
        return await runAntigravity(request, context)
      }
      if (request.provider === 'codex') return await runCodex(context)
      return await runClaude(context)
    } catch (error) {
      return { ok: false, reason: error instanceof UnsafeWakeupPathError ? 'unsafe_path' : 'failed' }
    } finally {
      clearTimeout(timer)
    }
  }
}

async function runAntigravity(request: WakeupRequest, context: ExecutorContext): Promise<WakeupResult> {
  const executable = await context.resolveAgyCli()
  if (!executable) return { ok: false, reason: 'cli_missing' }
  // The renewal path also launches this binary, so guard it before any credential work.
  await assertSafeExecutable(executable, context.home)
  const aborted = abortOutcome(context)
  if (aborted) return aborted
  const credential = await resolveAntigravityCredential(context, executable)
  if (!credential.ok) return credential
  const sandbox = await createSandbox(context)
  let result: WakeupResult = { ok: false, reason: 'failed' }
  try {
    const appDir = join(sandbox.root, 'antigravity-acp')
    assertInside(sandbox.root, appDir)
    await writeSecret(sandbox, join(appDir, 'settings.json'),
      `${JSON.stringify({ auth: { type: credential.credential.authMethod } })}\n`)
    // Preserve extra fields (`auth_method`, `id_token_email`, ...) exactly as the probe does.
    await writeSecret(sandbox, join(appDir, 'antigravity-oauth-token'),
      JSON.stringify({ ...credential.credential.stored, token: credential.credential.token }))

    const env = isolatedCliEnvironment('GEMINI_HOME', sandbox.root, {
      SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 0',
      AGY_ACP_FORCE_FILE_STORAGE: '1',
      AGY_CLI_DISABLE_AUTO_UPDATE: '1'
    })
    const family = antigravityFamilyKey(request.windowId ?? '')
    const model = await selectAgyModel(family, executable, sandbox, env, context)
    if (model === undefined) {
      result = abortOutcome(context) ?? { ok: false, reason: 'timeout' }
    } else if (context.remaining() <= 0) {
      result = abortOutcome(context) ?? { ok: false, reason: 'timeout' }
    } else {
      result = commandOutcome(await runCommand(executable, [
        '-p', 'hi', '--model', model, '--effort', 'low', '--disable-slash-commands',
        '--print-timeout', '30s'
      ], {
        cwd: sandbox.cwd,
        env,
        timeoutMs: context.remaining(),
        capture: false
      }, context))
    }
  } finally {
    // Never report success if credential/directory cleanup could not be completed.
    if (!await removeSandbox(sandbox)) result = { ok: false, reason: 'failed' }
  }
  return result
}

async function runCodex(context: ExecutorContext): Promise<WakeupResult> {
  const executable = await context.resolveCli('codex')
  if (!executable) return { ok: false, reason: 'cli_missing' }
  await assertSafeExecutable(executable, context.home)
  const aborted = abortOutcome(context)
  if (aborted) return aborted
  const credential = await resolveCodexCredential(context)
  if (!credential) return { ok: false, reason: 'credential_missing' }
  const sandbox = await createSandbox(context)
  let result: WakeupResult = { ok: false, reason: 'failed' }
  try {
    await writeSecret(sandbox, join(sandbox.root, 'auth.json'), JSON.stringify(credential))
    // Keep the isolated home on file auth; never fall back to the native credential store.
    await writeSecret(sandbox, join(sandbox.root, 'config.toml'), 'cli_auth_credentials_store = "file"\n')
    const env = isolatedCliEnvironment('CODEX_HOME', sandbox.root)
    if (context.remaining() <= 0) {
      result = abortOutcome(context) ?? { ok: false, reason: 'timeout' }
    } else {
      result = commandOutcome(await runCommand(executable, CODEX_ARGS, {
        cwd: sandbox.cwd,
        env,
        timeoutMs: context.remaining(),
        capture: false
      }, context))
    }
  } finally {
    if (!await removeSandbox(sandbox)) result = { ok: false, reason: 'failed' }
  }
  return result
}

async function runClaude(context: ExecutorContext): Promise<WakeupResult> {
  const executable = await context.resolveCli('claude')
  if (!executable) return { ok: false, reason: 'cli_missing' }
  await assertSafeExecutable(executable, context.home)
  const aborted = abortOutcome(context)
  if (aborted) return aborted
  const credential = await resolveClaudeCredential(context)
  if (!credential) return { ok: false, reason: 'credential_missing' }
  const sandbox = await createSandbox(context)
  let result: WakeupResult = { ok: false, reason: 'failed' }
  try {
    await writeSecret(sandbox, join(sandbox.root, '.credentials.json'), JSON.stringify(credential))
    const env = isolatedCliEnvironment('CLAUDE_CONFIG_DIR', sandbox.root, {
      DISABLE_AUTOUPDATER: '1',
      ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
      CLAUDE_CODE_AUTO_CONNECT_IDE: '0',
      CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: '1',
      CLAUDE_CODE_ENTRYPOINT: 'sdk-ts'
    })
    if (context.remaining() <= 0) {
      result = abortOutcome(context) ?? { ok: false, reason: 'timeout' }
    } else {
      result = commandOutcome(await runCommand(executable, CLAUDE_ARGS, {
        cwd: sandbox.cwd,
        env,
        timeoutMs: context.remaining(),
        capture: false
      }, context))
    }
  } finally {
    if (!await removeSandbox(sandbox)) result = { ok: false, reason: 'failed' }
  }
  return result
}

function commandOutcome(result: CommandResult): WakeupResult {
  if (result.kind === 'ok') return { ok: true }
  return { ok: false, reason: result.kind === 'aborted' ? 'cancelled' : result.kind }
}

function abortOutcome(context: ExecutorContext): WakeupResult | undefined {
  if (context.externalSignal?.aborted) return { ok: false, reason: 'cancelled' }
  if (context.signal.aborted) return { ok: false, reason: 'timeout' }
}

async function resolveAntigravityCredential(
  context: ExecutorContext, executable: string
): Promise<{ ok: true; credential: AgyCredential } | { ok: false; reason: WakeupFailureReason }> {
  const candidates = await credentialCandidates(context)
  let reason: WakeupFailureReason = 'credential_missing'
  for (const candidate of candidates) {
    if (context.externalSignal?.aborted) return { ok: false, reason: 'cancelled' }
    if (context.signal.aborted) return { ok: false, reason: 'timeout' }
    const value = decodeCredential(candidate.value)
    if (typeof value === 'string') {
      if (!/^[A-Za-z0-9\-._~+/]+=*$/.test(value)) continue
      return {
        ok: true,
        credential: {
          stored: { token: { access_token: value } },
          token: { access_token: value },
          authMethod: 'oauth-personal'
        }
      }
    }
    const parsed = cliToken.safeParse(value)
    if (!parsed.success) continue
    const stored = parsed.data
    const authMethod = text(stored.auth_method) === 'oauth-business' ? 'oauth-business' : 'oauth-personal'
    const original = stored.token
    const now = context.now()
    const fresh = original.expiry !== undefined && Date.parse(original.expiry) > now + 60_000
    if (fresh) {
      return { ok: true, credential: { stored, token: original, authMethod } }
    }
    const refreshToken = text(original.refresh_token)
    if (!refreshToken) {
      reason = 'expired'
      continue
    }
    const key = await antigravityTokenKey(candidate.path, refreshToken)
    const cached = await context.tokenCache.getValid(key, now).catch(() => undefined)
    if (cached) {
      return {
        ok: true,
        credential: {
          stored,
          token: {
            access_token: cached.accessToken,
            refresh_token: cached.refreshToken ?? refreshToken,
            expiry: cached.expiry
          },
          authMethod
        }
      }
    }
    if (context.externalSignal?.aborted) return { ok: false, reason: 'cancelled' }
    if (context.signal.aborted) return { ok: false, reason: 'timeout' }
    const remaining = context.remaining()
    if (remaining <= 0) return { ok: false, reason: 'timeout' }
    let renewed: CliRenewOutcome
    try {
      renewed = await context.renewAgyToken({
        executable,
        stored,
        authMethod,
        refreshToken,
        signal: AbortSignal.any([context.signal, AbortSignal.timeout(remaining)]),
        now: context.now
      })
    } catch {
      renewed = { kind: 'failed' }
    }
    if (renewed.kind !== 'ok') {
      if (context.externalSignal?.aborted) return { ok: false, reason: 'cancelled' }
      if (context.signal.aborted) return { ok: false, reason: 'timeout' }
      reason = 'expired'
      continue
    }
    await context.tokenCache.set(key, renewed.token).catch(() => undefined)
    return {
      ok: true,
      credential: {
        stored,
        token: {
          access_token: renewed.token.accessToken,
          refresh_token: renewed.token.refreshToken ?? refreshToken,
          expiry: renewed.token.expiry
        },
        authMethod
      }
    }
  }
  return { ok: false, reason }
}

async function resolveCodexCredential(context: ExecutorContext): Promise<Record<string, unknown> | undefined> {
  for (const candidate of await credentialCandidates(context)) {
    const value = decodeCredential(candidate.value)
    const root = record(value)
    const tokens = record(root?.tokens)
    if (root && tokens && (text(tokens.access_token) || text(tokens.refresh_token))) return root
  }
}

async function resolveClaudeCredential(context: ExecutorContext): Promise<Record<string, unknown> | undefined> {
  for (const candidate of await credentialCandidates(context)) {
    const value = decodeCredential(candidate.value)
    const root = record(value)
    const oauth = record(root?.claudeAiOauth)
    if (root && oauth && (text(oauth.accessToken) || text(oauth.refreshToken))) return root
  }
}

async function credentialCandidates(
  context: ExecutorContext
): Promise<{ value: unknown; path?: string }[]> {
  const candidates: { value: unknown; path?: string }[] = []
  if (context.account.currentCredential) {
    try {
      candidates.push({
        value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(context.account.currentCredential))
      })
    } catch { /* fall through to on-disk credential files */ }
  }
  for (const path of context.account.credentialPaths ?? []) {
    if (typeof path !== 'string' || !path) continue
    // Reject `~/.t3` and physical aliases (junctions/symlinks) there before reading contents.
    await assertSafeCredentialPath(path, context.home)
    try {
      const value = await context.readCredential(path)
      if (value != null) candidates.push({ value, path })
    } catch { /* a missing or unreadable credential is equivalent to no credential */ }
  }
  return candidates
}

function decodeCredential(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const trimmed = value.replace(/^\uFEFF/, '').trim()
  if (!trimmed) return undefined
  try {
    return JSON.parse(trimmed) as unknown
  } catch {
    return trimmed
  }
}

async function selectAgyModel(
  family: string, executable: string, sandbox: Sandbox, env: NodeJS.ProcessEnv, context: ExecutorContext
): Promise<string | undefined> {
  const cached = context.modelCache.get(family)
  if (cached) return cached
  const remaining = context.remaining()
  if (remaining > 0) {
    const listing = await runCommand(executable, ['models'], {
      cwd: sandbox.cwd,
      env,
      timeoutMs: remaining,
      capture: true
    }, context)
    if (listing.kind === 'ok') {
      const model = pickModel(parseModels(listing.stdout), family)
      if (model) {
        context.modelCache.set(family, model)
        return model
      }
    } else if (listing.kind === 'timeout') {
      return undefined
    }
  }
  return AGY_FALLBACK_MODEL[family] ?? AGY_FALLBACK_MODEL.gemini
}

const MODEL_ID = /^(?:models\/)?(?:gemini-(?:\d[\w.-]*|flash[\w.-]*|pro[\w.-]*|lite[\w.-]*|ultra[\w.-]*|nano[\w.-]*)|claude-[\w.-]*\d[\w.-]*|gpt-[\w.-]*\d[\w.-]*|openai\/[\w.-]+|anthropic\/[\w.-]+)$/i

function parseModels(stdout: string): string[] {
  const clean = stripVTControlCharacters(stdout)
  const values = new Set<string>()
  const add = (value: unknown): void => {
    // Only model-shaped IDs; ignore banners, headings, JSON keys, and log noise.
    if (typeof value === 'string' && value.length <= 120 && MODEL_ID.test(value)) values.add(value)
  }
  try {
    const walk = (value: unknown): void => {
      if (typeof value === 'string') add(value)
      else if (Array.isArray(value)) value.forEach(walk)
      else if (record(value)) Object.values(value as Record<string, unknown>).forEach(walk)
    }
    walk(JSON.parse(clean) as unknown)
  } catch { /* not JSON: fall back to token scanning */ }
  for (const match of clean.matchAll(/[A-Za-z0-9][A-Za-z0-9._-]{2,120}/g)) add(match[0])
  return [...values]
}

function pickModel(models: string[], family: string): string | undefined {
  const candidates = models.filter(model => matchesFamily(model, family))
  if (!candidates.length) return
  return candidates
    .map(model => ({ model, score: scoreModel(model, family) }))
    .sort((a, b) => b.score - a.score || a.model.localeCompare(b.model))[0].model
}

function matchesFamily(model: string, family: string): boolean {
  const value = model.toLowerCase()
  if (family === 'gemini') return value.includes('gemini') && !value.includes('argon') && !value.includes('carbon')
  if (family === 'gemini-argon') return value.includes('argon')
  if (family === 'gemini-carbon') return value.includes('carbon')
  if (family === '3p') return /(?:claude|gpt|openai|anthropic)/.test(value) && !value.includes('gemini')
  return value.includes('gemini')
}

function scoreModel(model: string, family: string): number {
  const value = model.toLowerCase()
  let score = 0
  if (value.includes('flash')) score += 4
  if (value.includes('lite')) score += 3
  if (value.includes('hydrogen')) score += 3
  if (value.includes('haiku')) score += 5
  if (value.includes('mini')) score += 3
  if (value.includes('extra-low')) score += 3
  else if (value.includes('low')) score += 1
  if (value.includes('high')) score -= 2
  if (value.includes('thinking')) score -= 2
  if (value.includes('pro')) score -= 3
  if (value.includes('image')) score -= 3
  if (family === '3p' && /(?:claude|gpt)/.test(value)) score += 2
  return score
}

async function runCommand(
  executable: string, args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; capture: boolean },
  context: ExecutorContext
): Promise<CommandResult> {
  if (!isAbsolute(executable)) return { kind: 'failed' }
  if (context.externalSignal?.aborted) return { kind: 'aborted' }
  if (context.signal.aborted) return { kind: 'timeout' }
  await assertSafeExecutable(executable, context.home)
  if (context.externalSignal?.aborted) return { kind: 'aborted' }
  if (context.signal.aborted) return { kind: 'timeout' }
  // `assertSafeExecutable` is async, so re-derive against the global deadline.
  const timeout = Math.floor(Math.min(options.timeoutMs, context.remaining()))
  if (timeout <= 0) return { kind: 'timeout' }
  return new Promise<CommandResult>(resolvePromise => {
    let settled = false
    let terminal: 'timeout' | 'aborted' | 'failed' | undefined
    let stopping: Promise<void> | undefined
    let stdout = ''
    let timer: ReturnType<typeof setTimeout> | undefined
    let child: ChildProcess
    try {
      child = context.spawn(executable, args, {
        cwd: options.cwd,
        env: options.env,
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        // stderr is never surfaced; ignore it so a noisy CLI cannot block on a full pipe.
        stdio: options.capture ? ['ignore', 'pipe', 'ignore'] : 'ignore'
      })
    } catch {
      resolvePromise({ kind: 'failed' })
      return
    }
    const stop = (): Promise<void> => {
      if (!stopping) {
        stopping = (async () => {
          try {
            await context.terminate(child)
          } catch { /* best effort; the timeout/abort result still wins */ }
        })()
      }
      return stopping
    }
    const finish = (result: CommandResult): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      context.signal.removeEventListener('abort', abort)
      resolvePromise(result)
    }
    const terminateWith = (kind: 'timeout' | 'aborted' | 'failed'): void => {
      if (settled || terminal) return
      terminal = kind
      void stop().finally(() => finish({ kind }))
    }
    // The global controller (internal 30s deadline) and an external quit signal both land here.
    const abort = (): void => terminateWith(context.externalSignal?.aborted ? 'aborted' : 'timeout')
    context.signal.addEventListener('abort', abort, { once: true })
    if (context.signal.aborted) abort()
    child.once('error', () => {
      if (!terminal) finish({ kind: 'failed' })
    })
    child.once('close', code => {
      // A close/error racing our terminate must not downgrade the deterministic timeout/abort.
      if (terminal) return
      finish(code === 0 ? { kind: 'ok', stdout } : { kind: 'failed' })
    })
    if (options.capture && child.stdout) {
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        if (settled || terminal) return
        stdout += chunk
        if (stdout.length > MAX_OUTPUT_BYTES) {
          stdout = ''
          terminateWith('failed')
        }
      })
    }
    timer = setTimeout(() => terminateWith('timeout'), timeout)
    timer.unref()
  })
}

async function terminateProcess(child: ChildProcess): Promise<void> {
  if (process.platform === 'win32' && child.pid) {
    await killWindowsTree(child.pid, () => child.exitCode === null && child.signalCode === null)
      .catch(() => undefined)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    return
  }
  if (process.platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, 'SIGKILL')
      return
    } catch { /* fall back to the direct child */ }
  }
  child.kill('SIGKILL')
}

async function createSandbox(context: ExecutorContext): Promise<Sandbox> {
  await assertSafeRoot(context.tempRoot, context.home)
  let root: string | undefined
  try {
    root = await mkdtemp(join(context.tempRoot, 'usage-wakeup-'))
    const actual = await realpath(root)
    await assertSafeRoot(actual, context.home)
    const actualBase = await realpath(context.tempRoot)
    if (!pathWithin(actualBase, actual)) throw new UnsafeWakeupPathError()
    const cwd = join(actual, 'empty-cwd')
    assertInside(actual, cwd)
    await mkdir(cwd, { recursive: true, mode: 0o700 })
    return { root: actual, cwd, secrets: [] }
  } catch (error) {
    if (root) await removeSandbox({ root, cwd: root, secrets: [] })
    throw error
  }
}

async function writeSecret(sandbox: Sandbox, path: string, data: string): Promise<void> {
  assertInside(sandbox.root, path)
  const parent = dirname(path)
  if (!pathWithin(sandbox.root, parent) || hasProtectedSegment(parent)) throw new UnsafeWakeupPathError()
  await mkdir(parent, { recursive: true, mode: 0o700 })
  // Register before the exclusive create so a partial write is still scrubbed on failure.
  sandbox.secrets.push(path)
  await writeFile(path, data, { flag: 'wx', mode: 0o600 })
}

async function removeSandbox(sandbox: Sandbox): Promise<boolean> {
  for (const secret of sandbox.secrets) {
    if (!pathWithin(sandbox.root, secret)) continue
    await unlinkSecret(secret)
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await rm(sandbox.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
      return true
    } catch {
      if (attempt < 2) await delay(100)
    }
  }
  return false
}

async function unlinkSecret(path: string): Promise<boolean> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await unlink(path)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
      if (attempt < 4) await delay(100)
    }
  }
  return false
}

function delay(ms: number): Promise<void> {
  return new Promise(resolvePromise => {
    const timer = setTimeout(resolvePromise, ms)
    timer.unref()
  })
}

async function assertSafeRoot(candidate: string, home: string): Promise<void> {
  if (!isAbsolute(candidate) || !isAbsolute(home)) throw new UnsafeWakeupPathError()
  const root = resolve(candidate)
  const userHome = resolve(home)
  if (root === parse(root).root) throw new UnsafeWakeupPathError()
  if (hasProtectedSegment(root)) throw new UnsafeWakeupPathError()
  if (samePath(root, userHome)) throw new UnsafeWakeupPathError()
  const protectedPaths = await protectedPhysicalPaths(userHome)
  for (const protectedPath of protectedPaths) {
    if (pathWithin(protectedPath, root)) throw new UnsafeWakeupPathError()
  }
  const actual = await resolvePhysicalPath(root)
  if (!actual) return
  if (hasProtectedSegment(actual) || samePath(actual, userHome)) throw new UnsafeWakeupPathError()
  for (const protectedPath of protectedPaths) {
    if (pathWithin(protectedPath, actual)) throw new UnsafeWakeupPathError()
  }
}

/** Lexical protected roots plus their physical targets, so a `.t3` junction is still caught. */
async function protectedPhysicalPaths(home: string): Promise<string[]> {
  const paths = new Set<string>()
  for (const name of PROTECTED_DIRECTORIES) {
    const lexical = join(home, name)
    paths.add(lexical)
    const actual = await realpath(lexical).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return lexical
      throw new UnsafeWakeupPathError()
    })
    paths.add(actual)
  }
  return [...paths]
}

async function assertSafeExecutable(executable: string, home: string): Promise<void> {
  if (!isAbsolute(executable)) throw new UnsafeWakeupPathError()
  const lexical = resolve(executable)
  const protectedPaths = await protectedPhysicalPaths(resolve(home))
  for (const protectedPath of protectedPaths) {
    if (pathWithin(protectedPath, lexical)) throw new UnsafeWakeupPathError()
  }
  const actual = await resolvePhysicalPath(lexical)
  if (!actual) return
  if (hasProtectedSegment(actual)) throw new UnsafeWakeupPathError()
  for (const protectedPath of protectedPaths) {
    if (pathWithin(protectedPath, actual)) throw new UnsafeWakeupPathError()
  }
}

async function assertSafeCredentialPaths(account: DiscoveredAccount, home: string): Promise<void> {
  for (const path of account.credentialPaths ?? []) {
    if (typeof path === 'string' && path) await assertSafeCredentialPath(path, home)
  }
}

/**
 * Refuse a credential source in `~/.t3` (or a junction/symlink whose physical target is there)
 * before the caller-supplied reader opens it. Only path metadata is resolved here; contents are
 * never read until this guard returns.
 */
async function assertSafeCredentialPath(path: string, home: string): Promise<void> {
  if (!isAbsolute(path)) throw new UnsafeWakeupPathError()
  const t3 = join(home, '.t3')
  const actualT3 = await realpath(t3).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return t3
    throw new UnsafeWakeupPathError()
  })
  const lexical = resolve(path)
  if (pathWithin(t3, lexical) || pathWithin(actualT3, lexical)) throw new UnsafeWakeupPathError()
  const actual = await resolvePhysicalPath(lexical)
  if (actual && (pathWithin(t3, actual) || pathWithin(actualT3, actual))) {
    throw new UnsafeWakeupPathError()
  }
}

async function resolvePhysicalPath(path: string): Promise<string | undefined> {
  let current = path
  for (;;) {
    try {
      return await realpath(current)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw new UnsafeWakeupPathError()
      const parent = dirname(current)
      if (parent === current) return undefined
      current = parent
    }
  }
}

function assertInside(root: string, path: string): void {
  if (!pathWithin(root, path) || samePath(root, path) || hasProtectedSegment(path)) {
    throw new UnsafeWakeupPathError()
  }
}

function hasProtectedSegment(path: string): boolean {
  const protectedNames = new Set<string>(PROTECTED_DIRECTORIES)
  return resolve(path).split(/[\\/]+/).some(segment => protectedNames.has(segment.toLowerCase()))
}

function samePath(a: string, b: string): boolean {
  return pathWithin(a, b) && pathWithin(b, a)
}
