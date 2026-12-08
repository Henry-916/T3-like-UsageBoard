import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { z } from 'zod'
import type { DiscoveredAccount } from '../../../shared/types'
import type { LimitsProbeContext, LimitsProbeResult, LimitWindow } from '../../../shared/limitsTypes'
import { antigravityFamilyKey } from '../../../shared/usageLimits'
import { credentialEmail, normalizeEmail } from '../../accounts/identities'
import { killWindowsTree } from '../../processTree'
import { antigravityTokenKey, createAntigravityTokenCache, type AntigravityTokenCache } from '../antigravityTokenCache'
import { cliToken } from '../../accounts/antigravityToken'
import { isolatedCliEnvironment, resolveAgyCli } from './cli'

type Spawn = typeof spawn
type CliToken = z.infer<typeof cliToken>
type AuthMethod = 'oauth-personal' | 'oauth-business'

const MAX_CAPTURE_BYTES = 1024 * 1024
/** Failure output that means the stored login is no longer usable. */
const loginRequired = /Please sign in|invalid_grant|revoked|sign-in required|No browser is available here|https:\/\/accounts\.google\.com\//i

const usageBucket = z.object({
  id: z.string().trim().min(1),
  name: z.string().nullish(),
  description: z.string().nullish(),
  window: z.string().nullish(),
  remaining_fraction: z.number().optional(),
  disabled: z.boolean().optional(),
  reset_time: z.string().nullish()
}).passthrough()
const usageGroup = z.object({
  name: z.string().nullish(),
  buckets: z.array(usageBucket).nullish()
}).passthrough()
const usageOutput = z.object({
  status: z.string(),
  command: z.object({
    name: z.string(),
    data: z.object({
      groups: z.array(usageGroup).nullish(),
      buckets: z.array(usageBucket).nullish()
    }).passthrough()
  }).passthrough()
}).passthrough()

type UsageBucket = z.infer<typeof usageBucket>

export interface AntigravityProbeDeps {
  tokenCache?: AntigravityTokenCache
  resolveCli?: typeof resolveAgyCli
  spawn?: Spawn
  tempRoot?: string
  now?: () => number
}

type CommandRun = { kind: 'ok' | 'failed' | 'aborted'; stdout: string; stderr: string }

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex')

/** Every in-flight probe (native or sandboxed) until its child and token write-back drain. */
const jobs = new Set<Promise<unknown>>()

export function waitForAntigravityRenewals(): Promise<void> {
  return (async () => {
    while (jobs.size) await Promise.allSettled([...jobs])
  })()
}

const queues = new Map<string, Promise<unknown>>()

/** Serialize one credential's sandbox run and token write-back so rotations cannot interleave. */
function serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve()
  const job = previous.catch(() => undefined).then(task)
  queues.set(key, job)
  const cleanup = (): void => {
    if (queues.get(key) === job) queues.delete(key)
  }
  void job.then(cleanup, cleanup)
  return job
}

function track<T>(promise: Promise<T>): Promise<T> {
  jobs.add(promise)
  const forget = (): void => { jobs.delete(promise) }
  void promise.then(forget, forget)
  return promise
}

/**
 * Cross-module hook (SPEC 018 §2.3.2): the wakeup executor joins the SAME per-credential queue,
 * so its sandbox run and token write-back can never interleave with a quota probe.
 */
export function serializeAntigravityCredential<T>(key: string, task: () => Promise<T>): Promise<T> {
  return serialize(key, task)
}

/** Cross-module hook (SPEC 018 §2.3.2): cover a wakeup sandbox with `waitForAntigravityRenewals()`. */
export function trackAntigravityJob<T>(promise: Promise<T>): Promise<T> {
  return track(promise)
}

/** Host environment for the official CLI: no forced home, no API keys, no auto-update. */
function nativeEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: '1' }
  for (const key of Object.keys(env)) {
    if (/^(?:GEMINI_API_KEY|GOOGLE_API_KEY)$/i.test(key)) delete env[key]
  }
  return env
}

function runAgy(
  executable: string, args: string[],
  options: { cwd?: string; env: NodeJS.ProcessEnv; signal: AbortSignal; spawn: Spawn }
): Promise<CommandRun> {
  const { signal } = options
  if (signal.aborted) return Promise.resolve({ kind: 'aborted', stdout: '', stderr: '' })
  return new Promise(resolve => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let aborted = false
    let child: ChildProcess | undefined
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined
    const finish = (kind: CommandRun['kind']): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', abort)
      if (cleanupTimer) clearTimeout(cleanupTimer)
      resolve({ kind, stdout, stderr })
    }
    function abort(): void {
      if (aborted) return
      aborted = true
      const running = child
      if (!running) return
      if (process.platform === 'win32' && running.pid) {
        void killWindowsTree(running.pid, () => running.exitCode === null && running.signalCode === null)
          .catch(() => undefined)
          .then(() => {
            if (running.exitCode === null && running.signalCode === null) running.kill('SIGKILL')
          })
      } else running.kill('SIGKILL')
      // A wedged child must not keep the probe (and its sandbox) alive after cancellation.
      cleanupTimer = setTimeout(() => {
        running.stdout?.destroy()
        running.stderr?.destroy()
        finish('aborted')
      }, 1500)
      cleanupTimer.unref?.()
    }
    try {
      child = options.spawn(executable, args, {
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        env: options.env,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch {
      finish('failed')
      return
    }
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < MAX_CAPTURE_BYTES) stdout += chunk.slice(0, MAX_CAPTURE_BYTES - stdout.length)
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < MAX_CAPTURE_BYTES) stderr += chunk.slice(0, MAX_CAPTURE_BYTES - stderr.length)
    })
    child.once('error', () => finish(aborted ? 'aborted' : 'failed'))
    child.once('close', code => finish(aborted ? 'aborted' : code === 0 ? 'ok' : 'failed'))
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
}

function parseUsageOutput(stdout: string): unknown {
  const trimmed = stdout.trim()
  if (!trimmed) return undefined
  try { return JSON.parse(trimmed) } catch { /* fall back to the last JSON object line */ }
  const lines = trimmed.split(/\r?\n/)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim()
    if (!line.startsWith('{')) continue
    try {
      const value = JSON.parse(line) as unknown
      if (value && typeof value === 'object' && !Array.isArray(value)) return value
    } catch { /* keep looking further up the output */ }
  }
  return undefined
}

function usageWindows(
  data: z.infer<typeof usageOutput>['command']['data'], requestedAt: number
): LimitWindow[] {
  const groups = data.groups?.some(group => group.buckets?.length)
    ? data.groups
    : [{ name: undefined, buckets: data.buckets }]
  const windows = new Map<string, LimitWindow>()
  const spentWeeklyFamilies = new Set<string>()
  const disabledSessions: { bucket: UsageBucket; family: string }[] = []
  for (const group of groups) {
    for (const bucket of group.buckets ?? []) {
      const id = bucket.id
      const groupName = group.name?.trim()
      const family = id.startsWith('gemini-argon-') ? groupName || 'Gemini Argon'
        : id.startsWith('gemini-carbon-') ? groupName || 'Gemini Carbon'
        : id.startsWith('gemini-') ? 'Gemini'
        : id.startsWith('3p-') ? 'Claude & GPT (shared)' : groupName || id
      const kind = bucket.window === 'weekly' ? 'weekly' : bucket.window === '5h' ? 'session' : 'other'
      const label = kind === 'weekly' ? 'Weekly' : kind === 'session' ? '5-hour' : bucket.name?.trim() || 'Quota'
      if (bucket.disabled) {
        if (kind === 'session') disabledSessions.push({ bucket, family })
        continue
      }
      if (bucket.remaining_fraction === undefined) continue
      const duration = kind === 'weekly' ? 10080 : kind === 'session' ? 300 : undefined
      const reset = Date.parse(bucket.reset_time ?? '')
      const untouched = duration !== undefined && bucket.remaining_fraction === 1 && !bucket.description
        && Math.abs(reset - requestedAt - duration * 60_000) <= 60_000
      const usedPercent = (1 - Math.max(0, Math.min(1, bucket.remaining_fraction))) * 100
      windows.set(id, {
        id, label: `${family} · ${label}`, kind, usedPercent,
        ...(reset > 0 && !untouched ? { resetsAt: new Date(reset).toISOString() } : {}),
        ...(duration !== undefined ? { windowDurationMins: duration } : {})
      })
      if (kind === 'weekly' && usedPercent >= 100) spentWeeklyFamilies.add(antigravityFamilyKey(id))
    }
  }
  // A disabled 5-hour bucket is the only visible evidence left once its family's weekly quota is spent.
  for (const { bucket, family } of disabledSessions) {
    if (windows.has(bucket.id) || !spentWeeklyFamilies.has(antigravityFamilyKey(bucket.id))) continue
    const fraction = bucket.remaining_fraction ?? 1
    const reset = Date.parse(bucket.reset_time ?? '')
    const valid = bucket.remaining_fraction !== undefined && reset > 0
    const remaining = valid ? bucket.remaining_fraction! : fraction > 0 ? fraction : 1
    windows.set(bucket.id, {
      id: bucket.id, label: `${family} · 5-hour`, kind: 'session',
      usedPercent: (1 - Math.max(0, Math.min(1, remaining))) * 100,
      ...(valid ? { resetsAt: new Date(reset).toISOString() } : {}),
      windowDurationMins: 300
    })
  }
  return [...windows.values()]
}

function interpretUsage(run: CommandRun, requestedAt: number): LimitsProbeResult {
  const output = `${run.stdout}\n${run.stderr}`
  if (run.kind !== 'ok') {
    return loginRequired.test(output) ? { kind: 'failed', reason: 'expired' } : { kind: 'failed' }
  }
  const body = usageOutput.safeParse(parseUsageOutput(run.stdout))
  if (!body.success || body.data.status !== 'SUCCESS' || body.data.command.name !== 'usage') {
    return loginRequired.test(output) ? { kind: 'failed', reason: 'expired' } : { kind: 'failed' }
  }
  const windows = usageWindows(body.data.command.data, requestedAt)
  return windows.length ? { kind: 'ok', windows } : { kind: 'failed' }
}

function decodeCredential(blob: Buffer | undefined): unknown {
  if (!blob) return undefined
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(blob)) as unknown
  } catch { return undefined }
}

async function reportEmail(
  account: DiscoveredAccount, stored: unknown, ctx: LimitsProbeContext
): Promise<void> {
  if (ctx.signal.aborted) return
  const email = normalizeEmail(account.email) ?? credentialEmail('antigravity', stored)
  if (email) await ctx.reportEmail?.(email).catch(() => undefined)
}

async function runActive(
  account: DiscoveredAccount, ctx: LimitsProbeContext, now: () => number, deps: AntigravityProbeDeps
): Promise<LimitsProbeResult> {
  const executable = await (deps.resolveCli ?? resolveAgyCli)()
  ctx.signal.throwIfAborted()
  if (!executable) return { kind: 'failed', reason: 'cli_missing' }
  const run = await runAgy(executable, ['usage', '--json'], {
    env: nativeEnvironment(), signal: ctx.signal, spawn: deps.spawn ?? spawn
  })
  const result = interpretUsage(run, now())
  if (result.kind !== 'ok') return result
  await reportEmail(account, decodeCredential(account.currentCredential), ctx)
  return { ...result, fingerprint: sha256('antigravity-current') }
}

interface SandboxOptions {
  executable: string
  original: CliToken
  authMethod: AuthMethod
  sourceRefreshToken?: string
  cacheKey?: string
  tokenCache: AntigravityTokenCache
  account: DiscoveredAccount
  ctx: LimitsProbeContext
  now: () => number
  deps: AntigravityProbeDeps
}

const laterExpiry = (cachedExpiry: string, current: string | undefined): boolean => {
  const cachedAt = Date.parse(cachedExpiry)
  const currentAt = Date.parse(current ?? '')
  return Number.isFinite(cachedAt) && (!Number.isFinite(currentAt) || cachedAt > currentAt)
}

async function writeBackToken(
  path: string, written: CliToken['token'], options: SandboxOptions
): Promise<void> {
  if (!options.cacheKey) return
  const raw = await readFile(path, 'utf8').catch(() => undefined)
  if (raw === undefined) return
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return }
  const next = cliToken.safeParse(parsed)
  if (!next.success) return
  const token = next.data.token
  const changed = token.access_token !== written.access_token
    || (token.refresh_token ?? undefined) !== (written.refresh_token ?? undefined)
    || (token.expiry ?? undefined) !== (written.expiry ?? undefined)
  if (!changed) return
  const expiry = token.expiry ?? written.expiry
  if (!expiry || !Number.isFinite(Date.parse(expiry))) return
  await options.tokenCache.set(options.cacheKey, {
    accessToken: token.access_token,
    ...(token.refresh_token ?? written.refresh_token ?? options.sourceRefreshToken
      ? { refreshToken: token.refresh_token ?? written.refresh_token ?? options.sourceRefreshToken }
      : {}),
    expiry,
    updatedAt: options.now()
  })
}

async function runSandbox(options: SandboxOptions): Promise<LimitsProbeResult> {
  const { ctx, original, tokenCache } = options
  if (ctx.signal.aborted) return { kind: 'failed' }
  let token = original.token
  if (options.cacheKey) {
    const cached = await tokenCache.getEntry(options.cacheKey)
    const rotated = cached?.refreshToken !== undefined && cached.refreshToken !== options.sourceRefreshToken
    // A rotation that landed after this credential was read is still the newest usable token.
    if (cached && (rotated || laterExpiry(cached.expiry, token.expiry))) {
      token = {
        ...token,
        access_token: cached.accessToken,
        ...(cached.refreshToken ?? options.sourceRefreshToken
          ? { refresh_token: cached.refreshToken ?? options.sourceRefreshToken }
          : {}),
        expiry: cached.expiry
      }
    }
  }
  if (ctx.signal.aborted) return { kind: 'failed' }

  let root: string | undefined
  let tokenPath: string | undefined
  let result: LimitsProbeResult = { kind: 'failed' }
  try {
    root = await mkdtemp(join(options.deps.tempRoot ?? tmpdir(), 'usage-agy-usage-'))
    const app = join(root, 'antigravity-acp')
    const cwd = join(root, 'cwd')
    await mkdir(app)
    await mkdir(cwd)
    tokenPath = join(app, 'antigravity-oauth-token')
    await writeFile(join(app, 'settings.json'), `${JSON.stringify({ auth: { type: options.authMethod } })}\n`,
      { signal: ctx.signal })
    await writeFile(tokenPath, JSON.stringify({ ...original, token }), { signal: ctx.signal, mode: 0o600 })

    const env = isolatedCliEnvironment('GEMINI_HOME', root, {
      AGY_ACP_FORCE_FILE_STORAGE: '1',
      AGY_CLI_DISABLE_AUTO_UPDATE: '1',
      SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 0'
    })
    const run = await runAgy(options.executable, ['usage', '--json'], {
      cwd, env, signal: ctx.signal, spawn: options.deps.spawn ?? spawn
    })
    // Persist a rotation before cleanup: it remains useful for a later switch even after abort.
    await writeBackToken(tokenPath, token, options)

    result = interpretUsage(run, options.now())
    if (result.kind === 'ok') {
      await reportEmail(options.account, original, ctx)
      result = {
        ...result,
        fingerprint: sha256(`antigravity-cli\0${options.sourceRefreshToken || original.token.access_token}`)
      }
    } else if (result.kind === 'failed' && result.reason === 'expired'
      && options.cacheKey && !ctx.signal.aborted) {
      await tokenCache.invalidate(options.cacheKey)
    }
  } catch {
    result = { kind: 'failed' }
  } finally {
    // Remove the secret first; recursive removal also retries if the CLI still has it open.
    if (tokenPath) await unlink(tokenPath).catch(() => undefined)
    if (root) {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(async () => {
        if (tokenPath) await unlink(tokenPath).catch(() => undefined)
      })
    }
  }
  return result
}

async function runInactive(
  account: DiscoveredAccount, ctx: LimitsProbeContext, tokenCache: AntigravityTokenCache,
  now: () => number, deps: AntigravityProbeDeps
): Promise<LimitsProbeResult> {
  const executable = await (deps.resolveCli ?? resolveAgyCli)()
  ctx.signal.throwIfAborted()
  if (!executable) return { kind: 'failed', reason: 'cli_missing' }
  const paths = (account.credentialPaths ?? []).filter(path => basename(path).toLowerCase() !== 'acp_token.json')
  let credentialPath: string | undefined
  let original: CliToken | undefined
  for (const path of paths) {
    const value = await ctx.readCredential(path).catch((error: NodeJS.ErrnoException) => {
      if (error?.code !== 'ENOENT') throw error
      return undefined
    })
    ctx.signal.throwIfAborted()
    if (value == null) continue
    const parsed = cliToken.safeParse(value)
    if (!parsed.success) return { kind: 'unsupported' }
    original = parsed.data
    credentialPath = path
    break
  }
  if (!original) return { kind: 'unsupported' }

  const storedMethod = original.auth_method === 'consumer' ? 'oauth-personal' : original.auth_method
  if (storedMethod != null && storedMethod !== 'oauth-personal' && storedMethod !== 'oauth-business') {
    return { kind: 'unsupported' }
  }
  const authMethod: AuthMethod = storedMethod === 'oauth-business' ? 'oauth-business' : 'oauth-personal'

  const sourceRefreshToken = original.token.refresh_token
  const serialKey = await antigravityTokenKey(credentialPath, sourceRefreshToken ?? original.token.access_token)
  const cacheKey = sourceRefreshToken
    ? await antigravityTokenKey(credentialPath, sourceRefreshToken)
    : undefined
  return serialize(serialKey, () => runSandbox({
    executable, original, authMethod, ...(sourceRefreshToken ? { sourceRefreshToken } : {}),
    ...(cacheKey ? { cacheKey } : {}), tokenCache, account, ctx, now, deps
  }))
}

async function probe(
  account: DiscoveredAccount, ctx: LimitsProbeContext, tokenCache: AntigravityTokenCache,
  now: () => number, deps: AntigravityProbeDeps
): Promise<LimitsProbeResult> {
  try {
    ctx.signal.throwIfAborted()
    return account.current === true || account.currentCredential !== undefined
      ? await runActive(account, ctx, now, deps)
      : await runInactive(account, ctx, tokenCache, now, deps)
  } catch {
    return { kind: 'failed' }
  }
}

export function createAntigravityProbe(deps: AntigravityProbeDeps = {}) {
  const tokenCache = deps.tokenCache ?? createAntigravityTokenCache()
  const now = deps.now ?? Date.now
  return (account: DiscoveredAccount, ctx: LimitsProbeContext): Promise<LimitsProbeResult> =>
    track(probe(account, ctx, tokenCache, now, deps))
}

export const probeAntigravity = createAntigravityProbe()
