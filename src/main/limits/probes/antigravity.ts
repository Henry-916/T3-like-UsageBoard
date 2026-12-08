import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { DiscoveredAccount } from '../../../shared/types'
import type { LimitsProbeContext, LimitsProbeResult, LimitWindow } from '../../../shared/limitsTypes'
import { antigravityFamilyKey } from '../../../shared/usageLimits'
import { credentialEmail, normalizeEmail } from '../../accounts/identities'
import { killWindowsTree } from '../../processTree'
import { antigravityTokenKey, createAntigravityTokenCache, type AntigravityTokenCache, type CachedAntigravityToken } from '../antigravityTokenCache'
import { cliToken } from '../../accounts/antigravityToken'
import {
  agyAuthMethod, agyTokenExpiry, createAgyScratch, readAgyScratchToken,
  removeAgyScratchRoot, unlinkAgyScratchToken,
  UnsupportedAgyAuthMethodError, type AgyCredential, type AgyScratch
} from '../../accounts/antigravityCli'
import { resolveProbeAgyCli } from './cli'

type Spawn = typeof spawn
type CliToken = AgyCredential

const MAX_CAPTURE_BYTES = 1024 * 1024
/**
 * Only an explicit OAuth rejection means the login is unusable (SPEC 019 §2.1.2). A missing
 * sandbox file (`Please sign in`), a browser prompt, an unsupported auth method, a timeout or a
 * process failure must never be reported as `expired` or clear the rotation cache.
 */
const oauthRejected = /\binvalid_grant\b|token (?:has been |was )?revoked|revoked token|refresh[_ ]token[_ ]revoked|refresh token (?:is )?(?:revoked|invalid)|refresh rejected/i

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
  resolveCli?: () => Promise<string | undefined>
  spawn?: Spawn
  tempRoot?: string
  now?: () => number
  /** Test seams for sandbox disposal; defaults are the real scrub primitives. */
  unlinkScratchToken?: typeof unlinkAgyScratchToken
  removeScratchRoot?: typeof removeAgyScratchRoot
  /** Delay between retained-cleanup retries (default 15s); tests use a tiny value. */
  scrubRetryDelayMs?: number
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
 * Secret-first sandbox disposal (SPEC 020 §2.4). Once the CLI exited and the rotation was
 * written back, the plaintext token is unlinked while the concurrency slot is still held; the
 * remaining empty tree is then deleted outside the slot but tracked, so an app quit still
 * drains it. If the token cannot be unlinked, the bounded full scrub runs inside the slot and
 * the result reports whether plaintext removal could actually be confirmed — callers fail
 * closed on `false` instead of reporting success over leftover credential material.
 */
async function disposeAgyScratch(scratch: AgyScratch, deps: AntigravityProbeDeps): Promise<boolean> {
  const unlinkToken = deps.unlinkScratchToken ?? unlinkAgyScratchToken
  const removeRoot = deps.removeScratchRoot ?? removeAgyScratchRoot
  if (await unlinkToken(scratch).catch(() => false)) {
    // No plaintext left: the empty directory may be reclaimed after the slot is released.
    void track(removeRoot(scratch).catch(() => false))
    return true
  }
  // The token may still be on disk, so finish the bounded scrub before returning. `rm` carries
  // its own retry cap, so this stays bounded rather than blocking the app indefinitely.
  await removeRoot(scratch).catch(() => false)
  // Confirm the plaintext itself is gone: a removed tree (ENOENT) or a successful retry passes.
  return await unlinkToken(scratch).catch(() => false)
}

/** Low-frequency retry for a sandbox whose plaintext token removal failed (SPEC 020 §2.4). */
const SCRUB_RETRY_MS = 15_000

const scrubShutdown = new AbortController()
const retainedScrubs = new Set<Promise<void>>()

/**
 * Retries a failed sandbox scrub while the caller keeps the concurrency slot (SPEC 020 §2.4).
 * Each attempt is bounded (`rm` carries its own retry cap) and retries are spaced out, so a
 * transient file lock can clear without ever reusing the slot meanwhile. When the app quits,
 * the loop stops after one final bounded attempt instead of retrying forever.
 */
function retryScrub(scratch: AgyScratch, deps: AntigravityProbeDeps): Promise<void> {
  const unlinkToken = deps.unlinkScratchToken ?? unlinkAgyScratchToken
  const removeRoot = deps.removeScratchRoot ?? removeAgyScratchRoot
  const job = (async () => {
    while (!scrubShutdown.signal.aborted) {
      if (await unlinkToken(scratch).catch(() => false)) break
      if (await removeRoot(scratch).catch(() => false)) break
      await delay(deps.scrubRetryDelayMs ?? SCRUB_RETRY_MS, undefined, { signal: scrubShutdown.signal })
        .catch(() => undefined)
    }
    // Shutdown or a successful scrub: make sure the tree is reclaimed, bounded by `rm`'s retries.
    if (scrubShutdown.signal.aborted) await unlinkToken(scratch).catch(() => false)
    await removeRoot(scratch).catch(() => false)
  })()
  retainedScrubs.add(job)
  const forget = (): void => { retainedScrubs.delete(job) }
  void job.then(forget, forget)
  return job
}

/**
 * Stop the retained sandbox retries (app quit). Each finishes its current bounded attempt and
 * then gives up, so quitting is never held hostage by an unrecoverable permission/handle error.
 * A caller that awaits this waits at most one `rm` retry window per leaked sandbox.
 */
export function stopAntigravityScrubs(): Promise<void> {
  scrubShutdown.abort()
  return (async () => {
    while (retainedScrubs.size) await Promise.allSettled([...retainedScrubs])
  })()
}

/** How many sandboxes currently keep a probe slot alive after their result (tests/diagnostics). */
export function retainedAntigravityScrubs(): number {
  return retainedScrubs.size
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

/** Host-safe environment and scratch root are created by `accounts/antigravityCli`. */

/**
 * Bounded stop attempts. The confirmation timer never releases the sandbox on its own: the
 * physical limiter slot stays held until the OS reports the CLI exited (SPEC 019 §2.1.1).
 */
const ABORT_RETRY_MS = 1500
const ABORT_CONFIRM_MS = 5000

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
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let confirmTimer: ReturnType<typeof setTimeout> | undefined
    const alive = (running: ChildProcess): boolean =>
      running.exitCode === null && running.signalCode === null
    const releaseStdio = (running: ChildProcess): void => {
      // Wedged grandchildren can hold the pipes open after the CLI itself exited.
      running.stdout?.destroy()
      running.stderr?.destroy()
    }
    const finish = (kind: CommandRun['kind']): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', abort)
      if (retryTimer) clearTimeout(retryTimer)
      if (confirmTimer) clearTimeout(confirmTimer)
      resolve({ kind, stdout, stderr })
    }
    function stop(running: ChildProcess): void {
      if (process.platform === 'win32' && running.pid) {
        void killWindowsTree(running.pid, () => alive(running))
          .catch(() => undefined)
          .then(() => { if (alive(running)) running.kill('SIGKILL') })
        return
      }
      running.kill('SIGKILL')
    }
    function abort(): void {
      if (aborted) return
      aborted = true
      const running = child
      if (!running) {
        // No process was ever started, so nothing physical can still write the sandbox.
        finish('aborted')
        return
      }
      stop(running)
      // Cancellation must not finish before the CLI really exited: the sandbox token is read
      // and unlinked right afterwards, so a still-running process could corrupt the rotation.
      retryTimer = setTimeout(() => {
        if (!settled && aborted && alive(running)) stop(running)
      }, ABORT_RETRY_MS)
      retryTimer.unref?.()
      confirmTimer = setTimeout(() => {
        if (settled || alive(running)) return
        // Exit confirmed but its stdio never closed (a wedged descendant holds the pipes):
        // release them so 'close' can arrive and the sandbox can be cleaned.
        releaseStdio(running)
        finish('aborted')
      }, ABORT_CONFIRM_MS)
      confirmTimer.unref?.()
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
    child.once('exit', () => {
      // A cancelled run whose descendants hold the pipes still gets its stdio released.
      if (aborted) releaseStdio(child!)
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
    return oauthRejected.test(output) ? { kind: 'failed', reason: 'expired' } : { kind: 'failed' }
  }
  const body = usageOutput.safeParse(parseUsageOutput(run.stdout))
  if (!body.success || body.data.status !== 'SUCCESS' || body.data.command.name !== 'usage') {
    return oauthRejected.test(output) ? { kind: 'failed', reason: 'expired' } : { kind: 'failed' }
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
  const executable = await (deps.resolveCli ?? resolveProbeAgyCli)()
  ctx.signal.throwIfAborted()
  if (!executable) return { kind: 'failed', reason: 'cli_missing' }
  let scratch: AgyScratch | undefined
  let run: CommandRun | undefined
  try {
    // Native auth: an isolated profile, but the Windows session credential stays visible.
    scratch = await createAgyScratch({
      mode: 'native', ...(deps.tempRoot ? { tempRoot: deps.tempRoot } : {}), signal: ctx.signal
    })
    run = await runAgy(executable, ['usage', '--json'], {
      cwd: scratch.cwd, env: scratch.env, signal: ctx.signal, spawn: deps.spawn ?? spawn
    })
  } catch {
    return { kind: 'failed' }
  } finally {
    if (scratch) await disposeAgyScratch(scratch, deps)
  }
  if (!run) return { kind: 'failed' }
  const result = interpretUsage(run, now())
  if (result.kind !== 'ok') return result
  await reportEmail(account, decodeCredential(account.currentCredential), ctx)
  return { ...result, fingerprint: sha256('antigravity-current') }
}

interface SandboxOptions {
  executable: string
  original: CliToken
  sourceRefreshToken?: string
  cacheKey?: string
  tokenCache: AntigravityTokenCache
  account: DiscoveredAccount
  ctx: LimitsProbeContext
  now: () => number
  deps: AntigravityProbeDeps
}

const laterExpiry = (cachedExpiry: string | undefined, current: string | undefined): boolean => {
  const cachedAt = Date.parse(cachedExpiry ?? '')
  const currentAt = Date.parse(current ?? '')
  return Number.isFinite(cachedAt) && (!Number.isFinite(currentAt) || cachedAt > currentAt)
}

/**
 * A rotation that landed after this credential was read is still the newest usable token. A
 * cached entry without an expiry is accepted when it carries a refresh token, because only a
 * validated rotation is ever stored.
 */
const cachedIsNewest = (
  cached: CachedAntigravityToken, sourceRefreshToken: string | undefined, currentExpiry: string | undefined
): boolean => {
  if (cached.refreshToken !== undefined && cached.refreshToken !== sourceRefreshToken) return true
  if (cached.refreshToken !== undefined && cached.expiry === undefined) return true
  return laterExpiry(cached.expiry, currentExpiry)
}

/**
 * Persist a sandbox rotation before cleanup, even when the run failed or was cancelled.
 * Returns true when a validated, changed token was written to the cache. A malformed expiry
 * never discards usable access/refresh material; it is omitted or replaced by the seed expiry.
 */
async function writeBackToken(
  scratch: AgyScratch, written: CliToken['token'], options: SandboxOptions
): Promise<boolean> {
  if (!options.cacheKey) return false
  const token = await readAgyScratchToken(scratch)
  if (!token) return false
  const changed = token.access_token !== written.access_token
    || (token.refresh_token ?? undefined) !== (written.refresh_token ?? undefined)
    || (token.expiry ?? undefined) !== (written.expiry ?? undefined)
  if (!changed) return false
  const expiry = agyTokenExpiry(token.expiry, written.expiry)
  await options.tokenCache.set(options.cacheKey, {
    accessToken: token.access_token,
    ...(token.refresh_token ?? written.refresh_token ?? options.sourceRefreshToken
      ? { refreshToken: token.refresh_token ?? written.refresh_token ?? options.sourceRefreshToken }
      : {}),
    ...(expiry ? { expiry } : {}),
    updatedAt: options.now()
  })
  return true
}

async function runSandbox(options: SandboxOptions): Promise<LimitsProbeResult> {
  const { ctx, original, tokenCache } = options
  if (ctx.signal.aborted) return { kind: 'failed' }
  let token = original.token
  if (options.cacheKey) {
    const cached = await tokenCache.getEntry(options.cacheKey)
    if (cached && cachedIsNewest(cached, options.sourceRefreshToken, token.expiry)) {
      token = {
        ...token,
        access_token: cached.accessToken,
        ...(cached.refreshToken ?? options.sourceRefreshToken
          ? { refresh_token: cached.refreshToken ?? options.sourceRefreshToken }
          : {}),
        ...(cached.expiry ? { expiry: cached.expiry } : {})
      }
    }
  }
  if (ctx.signal.aborted) return { kind: 'failed' }

  let scratch: AgyScratch | undefined
  let persisted = false
  let scrubbed = true
  let result: LimitsProbeResult = { kind: 'failed' }
  try {
    // File auth: the standard CLI path, not the login flow's `antigravity-acp` directory.
    scratch = await createAgyScratch({
      mode: 'file', credential: { ...original, token },
      ...(options.deps.tempRoot ? { tempRoot: options.deps.tempRoot } : {}), signal: ctx.signal
    })
    const run = await runAgy(options.executable, ['usage', '--json'], {
      cwd: scratch.cwd, env: scratch.env, signal: ctx.signal, spawn: options.deps.spawn ?? spawn
    })
    result = interpretUsage(run, options.now())
  } catch {
    result = { kind: 'failed' }
  } finally {
    // The rotation is read unconditionally, and a cache write failure must never skip the
    // secret unlink or the scratch removal.
    try {
      if (scratch) persisted = await writeBackToken(scratch, token, options)
    } catch {
      persisted = false
    } finally {
      if (scratch) scrubbed = await disposeAgyScratch(scratch, options.deps)
    }
  }
  // Fail closed: a quota reading is not usable when plaintext removal could not be confirmed.
  if (!scrubbed) {
    // Strict SPEC 020 §2.4: the slot must not be reused while plaintext may remain on disk.
    // The caller still gets its failed result now; the scheduler holds the slot until the
    // retained cleanup settles (and a shutdown stops retrying after one bounded attempt).
    if (scratch && ctx.retainSlot) ctx.retainSlot(retryScrub(scratch, options.deps))
    return { kind: 'failed' }
  }
  if (result.kind === 'ok') {
    await reportEmail(options.account, original, ctx)
    return {
      ...result,
      fingerprint: sha256(`antigravity-cli\0${options.sourceRefreshToken || original.token.access_token}`)
    }
  }
  if (result.kind === 'failed' && result.reason === 'expired'
    && options.cacheKey && !ctx.signal.aborted && !persisted) {
    // Never invalidate a token this very run just rotated (SPEC 019 §2.1.2).
    await tokenCache.invalidate(options.cacheKey)
  }
  return result
}

async function runInactive(
  account: DiscoveredAccount, ctx: LimitsProbeContext, tokenCache: AntigravityTokenCache,
  now: () => number, deps: AntigravityProbeDeps
): Promise<LimitsProbeResult> {
  const executable = await (deps.resolveCli ?? resolveProbeAgyCli)()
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
  try {
    // Validated up front: the scratch seed must never guess an unknown method.
    agyAuthMethod(original.auth_method)
  } catch (error) {
    if (error instanceof UnsupportedAgyAuthMethodError) {
      // A configuration/format problem, never a login failure: keep the last quota (stale).
      return { kind: 'failed', reason: 'unsupported_auth_method' }
    }
    throw error
  }

  const sourceRefreshToken = original.token.refresh_token
  // A credential with only an access token still gets a stable key, so the first rotation
  // that adds a refresh token is persisted instead of being discarded.
  const stableKey = await antigravityTokenKey(
    credentialPath, sourceRefreshToken ?? original.token.access_token
  )
  return serialize(stableKey, () => runSandbox({
    executable, original, ...(sourceRefreshToken ? { sourceRefreshToken } : {}),
    cacheKey: stableKey, tokenCache, account, ctx, now, deps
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
