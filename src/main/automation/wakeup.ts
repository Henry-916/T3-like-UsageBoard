import { spawn, type ChildProcess } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, parse, resolve } from 'node:path'
import type { DiscoveredAccount } from '../../shared/types'
import { pathWithin, resolveCli } from '../limits/probes/cli'
import { codexExecArgs } from '../limits/probes/codexLaunch'
import { readCodexOAuthSource, withCodexAuthSandbox, type UpdateCredential } from '../limits/probes/codexSandbox'
import { killWindowsTree } from '../processTree'

/** SPEC 023 §2.1: Antigravity auto-wakeup is gone; only Codex is ever scheduled. */
export type WakeupProvider = 'codex'

/** Deliberately fixed, credential-free failure reasons. Never surface CLI output or tokens. */
/** Explicit failure so an unknown/missing auth method is never reported as a missing credential. */
export type WakeupFailureReason =
  | 'models_timeout'
  | 'send_timeout'
  | 'timeout'
  | 'auth_expired'
  | 'cli_not_found'
  | 'no_model'
  | 'no_account'
  | 'unsafe_path'
  | 'cancelled'
  | 'spawn_error'
  | 'cli_error'
  | 'unsupported_auth_method'

export interface WakeupRequest {
  provider: WakeupProvider
  account: DiscoveredAccount
  /** Optional app-quit/lifetime signal; an abort drains the bounded job and reports `cancelled`. */
  signal?: AbortSignal
}

export type WakeupResult =
  | { ok: true; model?: string }
  | { ok: false; reason: WakeupFailureReason; model?: string }

export type WakeupExecutor = (request: WakeupRequest) => Promise<WakeupResult>

export interface WakeupExecutorDeps {
  /** Same reader used by limits probes (`accounts.readCredential`). Required on purpose: the executor never reads files itself. */
  readCredential: (path: string) => Promise<unknown>
  spawn?: typeof spawn
  now?: () => number
  home?: string
  tempRoot?: string
  resolveCli?: (command: 'codex') => Promise<string | undefined>
  timeoutMs?: number
  terminate?: (child: ChildProcess) => Promise<void>
  /** Compare-and-swap write-back for a sandbox-rotated `auth.json` (SPEC 018 §2.1.5). */
  updateCredential?: UpdateCredential
}

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_OUTPUT_BYTES = 1024 * 1024
const PROTECTED_DIRECTORIES = ['.t3', '.codex', '.claude', '.gemini'] as const

const CODEX_ARGS = codexExecArgs(['-c', 'model_reasoning_effort="low"'])

class UnsafeWakeupPathError extends Error {}

/** In-memory only: recognized auth-exhaustion wording is converted to a typed reason. */
const AUTH_EXHAUSTED = /(?:401|unauthorized|invalid_grant|invalid_token|token (?:has )?expired|authentication|login required|not authenticated|reauth)/i

function authExhausted(error: unknown): boolean {
  const message = error instanceof Error ? error.message
    : typeof error === 'string' ? error : ''
  return AUTH_EXHAUSTED.test(message)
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
  resolveCli: (command: 'codex') => Promise<string | undefined>
  terminate: (child: ChildProcess) => Promise<void>
  updateCredential?: UpdateCredential
}

type CommandResult =
  | { kind: 'ok'; stdout: string }
  | { kind: 'timeout' }
  | { kind: 'aborted' }
  | { kind: 'spawn_error' }
  | { kind: 'failed' }

export function createWakeupExecutor(deps: WakeupExecutorDeps): WakeupExecutor {
  const spawnProcess = deps.spawn ?? spawn
  const now = deps.now ?? Date.now
  const home = deps.home ?? homedir()
  const tempRoot = deps.tempRoot ?? tmpdir()
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS

  return async (request: WakeupRequest): Promise<WakeupResult> => {
    if (request.account.provider !== request.provider) return { ok: false, reason: 'no_account' }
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
      terminate: deps.terminate ?? terminateProcess,
      ...(deps.updateCredential ? { updateCredential: deps.updateCredential } : {})
    }
    try {
      // Guard the home/temp roots (including physical junction targets) before resolvers or
      // credential path reads touch the filesystem.
      await assertSafeRoot(tempRoot, home)
      await assertSafeCredentialPaths(request.account, home)
      if (request.signal?.aborted) return { ok: false, reason: 'cancelled' }
      if (controller.signal.aborted) return { ok: false, reason: 'send_timeout' }
      if (request.provider === 'codex') return await runCodex(context)
      return { ok: false, reason: 'no_account' }
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof UnsafeWakeupPathError ? 'unsafe_path'
          : authExhausted(error) ? 'auth_expired' : 'cli_error'
      }
    } finally {
      clearTimeout(timer)
    }
  }
}

async function runCodex(context: ExecutorContext): Promise<WakeupResult> {
  const executable = await context.resolveCli('codex')
  if (!executable) return { ok: false, reason: 'cli_not_found' }
  await assertSafeExecutable(executable, context.home)
  const aborted = abortOutcome(context)
  if (aborted) return aborted
  const { source } = await readCodexOAuthSource(context.account, context.readCredential)
  if (!source) return { ok: false, reason: 'no_account' }
  if (context.remaining() <= 0) return abortOutcome(context) ?? { ok: false, reason: 'send_timeout' }
  try {
    // The shared sandbox seeds an isolated CODEX_HOME and CAS-writes a refreshed/rotated
    // `auth.json` back to the account before it is destroyed (SPEC 018 §2.1.5).
    return await withCodexAuthSandbox(source, {
      ...(context.updateCredential ? { updateCredential: context.updateCredential } : {}),
      withEmptyCwd: true
    }, async ({ cwd, env }) => {
      if (context.remaining() <= 0) return abortOutcome(context) ?? { ok: false, reason: 'send_timeout' }
      return commandOutcome(await runCommand(executable, CODEX_ARGS, {
        cwd,
        env,
        timeoutMs: context.remaining(),
        capture: false
      }, context), 'send_timeout')
    })
  } catch (error) {
    return abortOutcome(context) ?? {
      ok: false, reason: authExhausted(error) ? 'auth_expired' : 'cli_error'
    }
  }
}

function commandOutcome(result: CommandResult, timeoutReason: WakeupFailureReason): WakeupResult {
  if (result.kind === 'ok') return { ok: true }
  if (result.kind === 'aborted') return { ok: false, reason: 'cancelled' }
  if (result.kind === 'timeout') return { ok: false, reason: timeoutReason }
  if (result.kind === 'spawn_error') return { ok: false, reason: 'spawn_error' }
  return { ok: false, reason: 'cli_error' }
}

function abortOutcome(context: ExecutorContext): WakeupResult | undefined {
  if (context.externalSignal?.aborted) return { ok: false, reason: 'cancelled' }
  if (context.signal.aborted) return { ok: false, reason: 'send_timeout' }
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
      resolvePromise({ kind: 'spawn_error' })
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
      if (!terminal) finish({ kind: 'spawn_error' })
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

function hasProtectedSegment(path: string): boolean {
  const protectedNames = new Set<string>(PROTECTED_DIRECTORIES)
  return resolve(path).split(/[\\/]+/).some(segment => protectedNames.has(segment.toLowerCase()))
}

function samePath(a: string, b: string): boolean {
  return pathWithin(a, b) && pathWithin(b, a)
}
