import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import type { Stats } from 'node:fs'
import { access, constants, open, readdir, realpath, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { killWindowsTree } from '../../processTree'
import type { DiscoveredAccount } from '../../../shared/types'

export function credentialCandidates(account: DiscoveredAccount): string[] {
  return account.credentialPaths ?? []
}

export async function safeCliHome(account: DiscoveredAccount): Promise<string | undefined> {
  if (!account.dataDir) return
  return safeCliDirectory(account.dataDir)
}

export async function safeCliDirectory(path: string): Promise<string | undefined> {
  if (!isAbsolute(path)) return
  const t3 = join(homedir(), '.t3')
  const within = (root: string, path: string) => {
    if (process.platform === 'win32') { root = root.toLowerCase(); path = path.toLowerCase() }
    const child = relative(root, path)
    return child === '' || (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child))
  }
  if (within(t3, path)) return
  try {
    const dataDir = await realpath(path)
    const resolvedT3 = await realpath(t3).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return t3
      throw error
    })
    if (within(t3, dataDir) || within(resolvedT3, dataDir) || !(await stat(dataDir)).isDirectory()) return
    return dataDir
  } catch { return undefined }
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

export function text(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined
}

export function number(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
}

export const clamp = (value: number): number => Math.min(100, Math.max(0, value))

export function iso(value: string | number | undefined): string | undefined {
  if (value === undefined) return
  const date = new Date(value)
  if (Number.isFinite(date.getTime())) return date.toISOString()
}

export function fingerprint(identity: string | undefined): string | undefined {
  if (identity) return createHash('sha256').update(identity).digest('hex')
}

export function cliEnvironment(homeKey: 'CODEX_HOME' | 'CLAUDE_CONFIG_DIR', dataDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  // Do not inherit provider API keys, OAuth overrides, or custom API endpoints.
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SYSTEMROOT',
    'WINDIR', 'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL',
    'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  env[homeKey] = dataDir
  return env
}

/** True when `path` is `root` itself or a descendant, using platform path rules. */
export function pathWithin(root: string, path: string): boolean {
  const normalize = (value: string): string => process.platform === 'win32' ? value.toLowerCase() : value
  const child = relative(normalize(root), normalize(path))
  return child === '' || (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child))
}

export type IsolatedHomeKey = 'CODEX_HOME' | 'CLAUDE_CONFIG_DIR' | 'GEMINI_HOME'

const isolatedEnvironmentAllow = new Set([
  'PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'LANG', 'LC_ALL',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'
])

/**
 * Credential-free environment for one-shot background CLIs. Unlike `cliEnvironment`, it never
 * inherits HOME / provider directories / API keys / custom endpoints, so user settings and hooks
 * outside the private sandbox cannot be read or executed.
 */
export function isolatedCliEnvironment(
  homeKey: IsolatedHomeKey, root: string, extra: NodeJS.ProcessEnv = {}
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of isolatedEnvironmentAllow) {
    const value = process.env[key] ?? (process.platform === 'win32'
      ? Object.entries(process.env).find(([name]) => name.toUpperCase() === key)?.[1]
      : undefined)
    if (value !== undefined) env[key] = value
  }
  Object.assign(env, {
    HOME: root,
    USERPROFILE: root,
    APPDATA: root,
    LOCALAPPDATA: root,
    XDG_CONFIG_HOME: root,
    XDG_DATA_HOME: root,
    XDG_CACHE_HOME: root,
    XDG_STATE_HOME: root,
    TEMP: root,
    TMP: root,
    TMPDIR: root,
    ...(process.platform === 'win32' && /^[a-z]:\\/i.test(root)
      ? { HOMEDRIVE: root.slice(0, 2), HOMEPATH: root.slice(2) }
      : {})
  })
  env[homeKey] = root
  return Object.assign(env, extra)
}

/**
 * A resolved CLI plus the original candidate path that selected it. The quota-probe cache keeps
 * the candidate so a hit can prove a shim/junction still points at the vetted concrete target.
 */
export interface CliResolution {
  candidate: string
  target: string
}

export async function resolveCli(command: 'codex'): Promise<string | undefined> {
  return resolveCliIn(command, process.env, process.platform, process.arch)
}

/** Non-injectable sources (switch, login, automation) keep this exact resolver contract. */
async function resolveCliIn(
  command: 'codex', env: NodeJS.ProcessEnv, platform: NodeJS.Platform, arch: string
): Promise<string | undefined> {
  return (await resolveCliResolved(command, env, platform, arch))?.target
}

async function resolveCliResolved(
  command: 'codex', env: NodeJS.ProcessEnv, platform: NodeJS.Platform, arch: string
): Promise<CliResolution | undefined> {
  if (platform === 'win32') return resolveWindowsCliResolved(command, env, arch)
  for (const dir of (env.PATH ?? '').split(delimiter).map(entry => entry.replace(/^"|"$/g, ''))) {
    if (!isAbsolute(dir)) continue
    const path = join(dir, command)
    try {
      if (!await safeCliDirectory(dir)) continue
      await access(path, constants.X_OK)
      const target = await realpath(path)
      // A PATH shim/symlink must not resolve into ~/.t3 (including a re-pointed junction).
      if (!await safeCliDirectory(dirname(target))) continue
      return { candidate: path, target }
    } catch { /* try next PATH entry */ }
  }
}

async function nativeWindowsExecutableResolved(path: string): Promise<CliResolution | undefined> {
  try {
    const target = await realpath(path)
    if (!target.toLowerCase().endsWith('.exe')) return
    // Reject protected physical targets before stat/read, so no bytes are examined inside ~/.t3.
    if (!await safeCliDirectory(dirname(target))) return
    if (!(await stat(target)).isFile()) return
    // npm installers can leave a text placeholder or shim at a path that claims to be an executable.
    if (await hasPeHeader(target)) return { candidate: path, target }
  } catch { /* missing or unreadable candidate */ }
}

async function nativeWindowsExecutable(path: string): Promise<string | undefined> {
  return (await nativeWindowsExecutableResolved(path))?.target
}

async function hasPeHeader(path: string): Promise<boolean> {
  const file = await open(path, 'r')
  try {
    const header = Buffer.alloc(64)
    if ((await file.read(header, 0, header.length, 0)).bytesRead !== header.length ||
        header.toString('ascii', 0, 2) !== 'MZ') return false
    const offset = header.readUInt32LE(60)
    return offset >= header.length && (await file.read(header, 0, 4, offset)).bytesRead === 4 &&
      header.readUInt32LE(0) === 0x4550
  } finally { await file.close() }
}

async function packageExecutableResolved(root: string, arch: string): Promise<CliResolution | undefined> {
  if (arch !== 'x64' && arch !== 'arm64') return
  const wrapper = join(root, '@openai', 'codex')
  const platform = `codex-win32-${arch}`
  const vendor = arch === 'x64' ? 'x86_64-pc-windows-msvc' : 'aarch64-pc-windows-msvc'
  const bin = ['vendor', vendor, 'bin', 'codex.exe']
  const roots = [join(wrapper, 'node_modules'), root]
  // A pnpm wrapper is linked into the virtual store, where its dependencies are siblings.
  const linked = await realpath(wrapper).catch(() => undefined)
  if (linked && linked !== wrapper) roots.unshift(dirname(dirname(linked)))
  for (const modules of roots) {
    const installed = await nativeWindowsExecutableResolved(join(modules, '@openai', platform, ...bin))
    if (installed) return installed
  }
}

export async function resolveWindowsCli(command: 'codex', env: NodeJS.ProcessEnv, arch: string) {
  return (await resolveWindowsCliResolved(command, env, arch))?.target
}

async function resolveWindowsCliResolved(
  command: 'codex', env: NodeJS.ProcessEnv, arch: string
): Promise<CliResolution | undefined> {
  const absolute = (value: string | undefined): value is string => !!value && isAbsolute(value)
  const path = (env.PATH ?? '').split(';').map(entry => entry.replace(/^"|"$/g, '')).filter(absolute)
  const pnpmHomes = [env.PNPM_HOME, absolute(env.LOCALAPPDATA) ? join(env.LOCALAPPDATA, 'pnpm') : undefined]
    .filter(absolute)
  const pnpmBins = new Set(pnpmHomes.flatMap(home => [home, join(home, 'bin')]).map(dir => resolve(dir).toLowerCase()))
  for (const dir of path) {
    // Recent pnpm versions can generate executable shims, not only .cmd/.ps1.
    if (!pnpmBins.has(resolve(dir).toLowerCase())) {
      const native = await nativeWindowsExecutableResolved(join(dir, `${command}.exe`))
      if (native) return native
    }
    const packaged = await packageExecutableResolved(join(dir, 'node_modules'), arch)
    if (packaged) return packaged
  }
  const npmHomes = [env.npm_config_prefix ?? env.NPM_CONFIG_PREFIX,
    absolute(env.APPDATA) ? join(env.APPDATA, 'npm') : undefined].filter(absolute)
  for (const dir of new Set(npmHomes)) {
    const packaged = await packageExecutableResolved(join(dir, 'node_modules'), arch)
    if (packaged) return packaged
  }
  for (const global of new Set([env.pnpm_config_global_dir ?? env.PNPM_CONFIG_GLOBAL_DIR,
    ...pnpmHomes.map(home => join(home, 'global'))].filter(absolute))) {
    const versions = await readdir(global, { withFileTypes: true }).catch(() => [])
    for (const version of versions) {
      if (!version.isDirectory() || !/^\d+$|^v11$/.test(version.name)) continue
      const dir = join(global, version.name)
      // pnpm <=10 uses numeric layout versions; >=11 exposes active groups via links.
      const installs = version.name === 'v11'
        ? (await readdir(dir, { withFileTypes: true }).catch(() => []))
          .filter(entry => entry.isSymbolicLink()).map(entry => join(dir, entry.name))
        : [dir]
      for (const install of installs) {
        const packaged = await packageExecutableResolved(join(install, 'node_modules'), arch)
        if (packaged) return packaged
      }
    }
  }
}

export interface ResolveAgyOptions {
  home?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  arch?: string
}

function agyPathKey(path: string, windows: boolean) {
  return windows ? resolve(path).toLowerCase() : resolve(path)
}

function agyPathWithin(root: string, path: string, windows: boolean) {
  const child = relative(agyPathKey(root, windows), agyPathKey(path, windows))
  return child === '' || (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child))
}

export function resolveWindowsAgyCli(options: Omit<ResolveAgyOptions, 'platform'> = {}) {
  return resolveAgyCli({ ...options, platform: 'win32' })
}

function agyEnvLookup(env: NodeJS.ProcessEnv, windows: boolean) {
  return (key: string): string | undefined => env[key] ?? (windows
    ? Object.entries(env).find(([name]) => name.toUpperCase() === key)?.[1]
    : undefined)
}

/**
 * Roots the standard CLI must never be resolved from (SPEC 019): our own managed runtime,
 * the user profile's `.t3` trees and the pnpm homes whose shims are not real executables.
 * Returns `undefined` when canonicalization itself fails.
 */
async function agyExcludedRoots(
  home: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform
): Promise<string[] | undefined> {
  const windows = platform === 'win32'
  const getEnv = agyEnvLookup(env, windows)
  const canonicalOrSelf = (path: string) => realpath(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return path
    throw error
  })
  const localAppData = getEnv('LOCALAPPDATA') || join(home, 'AppData', 'Local')
  const t3Roots = [...new Set([home, homedir()].map(dir => join(dir, '.t3')))]
  const pnpmHomes = windows ? [getEnv('PNPM_HOME'), join(localAppData, 'pnpm')]
    .filter((dir): dir is string => !!dir && isAbsolute(dir)) : []
  const excluded = [...t3Roots, ...pnpmHomes]
  try {
    return [...excluded, ...await Promise.all(excluded.map(canonicalOrSelf))]
  } catch { return undefined }
}

export async function resolveAgyCli({
  home = homedir(), env = process.env, platform = process.platform
}: ResolveAgyOptions = {}): Promise<string | undefined> {
  return (await resolveAgyResolved({ home, env, platform }))?.target
}

async function resolveAgyResolved({
  home = homedir(), env = process.env, platform = process.platform
}: ResolveAgyOptions = {}): Promise<CliResolution | undefined> {
  if (!isAbsolute(home)) return
  const windows = platform === 'win32'
  const getEnv = agyEnvLookup(env, windows)
  const excludedRoots = await agyExcludedRoots(home, env, platform)
  if (!excludedRoots) return undefined
  async function external(path: string): Promise<CliResolution | undefined> {
    if (excludedRoots!.some(root => agyPathWithin(root, path, windows))) return
    try {
      const target = await realpath(path)
      if (excludedRoots!.some(root => agyPathWithin(root, target, windows))) return
      if (windows) {
        const native = await nativeWindowsExecutable(target)
        return native ? { candidate: path, target: native } : undefined
      }
      if (!(await stat(target)).isFile()) return
      await access(target, constants.X_OK)
      return { candidate: path, target }
    } catch { /* try the next candidate */ }
  }
  const names = windows ? ['agy.exe'] : ['agy', 'antigravity']
  const dirs = (getEnv('PATH') ?? '').split(windows ? ';' : ':').map(dir => dir.replace(/^"|"$/g, ''))
  for (const dir of dirs) {
    if (!isAbsolute(dir)) continue
    for (const name of names) {
      const installed = await external(join(dir, name))
      if (installed) return installed
    }
  }
  if (windows) {
    const localAppData = getEnv('LOCALAPPDATA') || join(home, 'AppData', 'Local')
    if (isAbsolute(localAppData)) {
      const installed = await external(join(localAppData, 'agy', 'bin', 'agy.exe'))
      if (installed) return installed
    }
  }
  return external(join(home, '.local', 'bin', names[0]))
}

/** A resolved target is reused for this long inside one quota-probe cycle and across nearby ones. */
const PROBE_RESOLUTION_TTL_MS = 45_000

/**
 * Environment inputs that can move or shadow an installed CLI (SPEC 020 §2.2.2). A change in
 * any of them starts a fresh positive-cache bucket instead of serving a stale path.
 */
const PROBE_ENV_KEYS = [
  'PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'PNPM_HOME', 'NPM_CONFIG_PREFIX', 'npm_config_prefix',
  'PNPM_CONFIG_GLOBAL_DIR', 'pnpm_config_global_dir'
] as const

function probeEnvBucket(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const getEnv = agyEnvLookup(env, platform === 'win32')
  return PROBE_ENV_KEYS.map(key => `${key}=${getEnv(key) ?? ''}`).join('\u0000')
}

/** Re-checks that a cached Codex target is still an executable outside `~/.t3`. */
async function verifyCodexProbeTarget(path: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    const target = await realpath(path)
    // A PATH shim/junction may have been re-pointed into ~/.t3 after it was first resolved.
    if (!await safeCliDirectory(dirname(target))) return false
    if (platform === 'win32') return await verifyWindowsProbeExecutable(target)
    if (!(await stat(target)).isFile()) return false
    await access(target, constants.X_OK)
    return true
  } catch { return false }
}

/** Re-checks a cached agy target against the same exclusion rules the first resolution used. */
async function verifyAgyProbeTarget(
  path: string, home: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform
): Promise<boolean> {
  const windows = platform === 'win32'
  const excludedRoots = await agyExcludedRoots(home, env, platform)
  if (!excludedRoots) return false
  const within = (value: string) => excludedRoots.some(root => agyPathWithin(root, value, windows))
  if (within(path)) return false
  try {
    const target = await realpath(path)
    if (within(target)) return false
    if (windows) return await verifyWindowsProbeExecutable(target)
    if (!(await stat(target)).isFile()) return false
    await access(target, constants.X_OK)
    return true
  } catch { return false }
}

/** The stat inputs that decide whether a previously read PE verdict still describes this file. */
function peStamp(info: Stats): { stamp: string; reliable: boolean } {
  // `ino`/`dev` are the replacement identity; some Windows/network filesystems report 0, and a
  // verdict without a trustworthy identity must never be reused (conservative re-read).
  const reliable = Number.isFinite(info.ino) && info.ino > 0 && Number.isFinite(info.dev) && info.dev > 0
  return {
    reliable,
    stamp: `${info.size}:${info.mtimeMs}:${info.ctimeMs}:${info.ino}:${info.dev}`
  }
}

export interface PeVerdictCache {
  /** The PE verdict for `target`, re-reading only when the file identity changed. */
  verify(target: string, info: Stats): Promise<boolean>
}

/**
 * Bounded PE-header verdict memo (SPEC 020 §2.2.2). The spec requires rechecking the PE header
 * when a target changes, not on every cache hit: the verdict is reused only while size, mtime,
 * ctime, inode and device all match. An unreliable identity always re-reads.
 */
export function createPeVerdictCache(
  readPe: (path: string) => Promise<boolean> = hasPeHeader, limit = 8
): PeVerdictCache {
  const max = Math.max(1, Math.floor(limit))
  const entries = new Map<string, { stamp: string; verdict: boolean }>()
  return {
    async verify(target, info) {
      const { stamp, reliable } = peStamp(info)
      const cached = entries.get(target)
      if (reliable && cached?.stamp === stamp) {
        // Refresh insertion order so the tiny memo keeps the most recently used targets.
        entries.delete(target)
        entries.set(target, cached)
        return cached.verdict
      }
      const verdict = await readPe(target)
      if (!reliable) {
        entries.delete(target)
        return verdict
      }
      entries.delete(target)
      entries.set(target, { stamp, verdict })
      while (entries.size > max) {
        const oldest = entries.keys().next().value
        if (oldest === undefined) break
        entries.delete(oldest)
      }
      return verdict
    }
  }
}

const peVerdicts = createPeVerdictCache()

/**
 * The Windows half of a probe cache hit: stat for existence/identity, then a PE check that is
 * only re-read after the file identity changed. Nothing is examined inside `~/.t3`; callers
 * already rejected such targets before reaching here.
 */
async function verifyWindowsProbeExecutable(target: string): Promise<boolean> {
  try {
    if (!target.toLowerCase().endsWith('.exe')) return false
    const info = await stat(target)
    if (!info.isFile()) return false
    return await peVerdicts.verify(target, info)
  } catch { return false }
}

export interface ProbeCliCacheOptions {
  env?: NodeJS.ProcessEnv
  home?: string
  platform?: NodeJS.Platform
  arch?: string
  now?: () => number
  ttlMs?: number
  /** Injection seams for tests; the defaults are the real resolvers above. */
  locate?: (
    command: 'codex' | 'agy', env: NodeJS.ProcessEnv, platform: NodeJS.Platform, arch: string, home: string
  ) => Promise<string | CliResolution | undefined>
  verify?: (
    command: 'codex' | 'agy', path: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string
  ) => Promise<boolean>
}

export interface ProbeCliCache {
  resolve(command: 'codex' | 'agy'): Promise<string | undefined>
}

/**
 * Quota-probe-only CLI resolution (SPEC 020 §2.2.2): concurrent lookups in one refresh round
 * share a single PATH scan, and a positive result is reused for a short TTL. A cache hit still
 * re-checks the exclusion/link rules and the target's existence, and it verifies that the
 * originally selected candidate (PATH shim, junction, pnpm link) still resolves to that same
 * concrete target, so a re-pointed install is resolved again instead of silently reused. When
 * the candidate *is* the concrete target there is no shim to follow: keeping that vetted target
 * is safe, and the TTL bounds how long a replaced install or a reordered PATH stays unnoticed.
 * Negative results are never cached across rounds.
 */
export function createProbeCliCache(options: ProbeCliCacheOptions = {}): ProbeCliCache {
  const {
    env = process.env, home = homedir(), platform = process.platform, arch = process.arch,
    now = Date.now, ttlMs = PROBE_RESOLUTION_TTL_MS,
    locate = (command, env, platform, arch, home) => command === 'codex'
      ? resolveCliResolved(command, env, platform, arch)
      : resolveAgyResolved({ home, env, platform }),
    verify = (command, path, env, platform, home) => command === 'codex'
      ? verifyCodexProbeTarget(path, platform)
      : verifyAgyProbeTarget(path, home, env, platform)
  } = options
  interface Entry {
    target: string
    candidate?: string
    expiresAt: number
  }
  const cache = new Map<string, Entry>()
  const inFlight = new Map<string, Promise<string | undefined>>()
  const keyFor = (command: 'codex' | 'agy'): string =>
    `${command}\u0000${platform}\u0000${arch}\u0000${home}\u0000${probeEnvBucket(env, platform)}`
  const canonical = (value: string): string => platform === 'win32'
    ? resolve(value).toLowerCase()
    : resolve(value)
  const check = async (command: 'codex' | 'agy', path: string): Promise<boolean> =>
    verify(command, path, env, platform, home).catch(() => false)
  /** A cached candidate must still select the concrete target that was verified. */
  const candidateSelects = async (candidate: string, target: string): Promise<boolean> => {
    if (canonical(candidate) === canonical(target)) return true
    try {
      return canonical(await realpath(candidate)) === canonical(target)
    } catch { return false }
  }

  return {
    resolve(command: 'codex' | 'agy') {
      const key = keyFor(command)
      const pending = inFlight.get(key)
      if (pending) return pending
      const job = (async () => {
        const cached = cache.get(key)
        if (cached) {
          const valid = cached.expiresAt > now()
            && (!cached.candidate || await candidateSelects(cached.candidate, cached.target))
            && await check(command, cached.target)
          if (valid) return cached.target
          cache.delete(key)
        }
        const found = await locate(command, env, platform, arch, home)
        const resolution: CliResolution | undefined = typeof found === 'string' ? { target: found, candidate: found } : found
        if (!resolution || !await check(command, resolution.target)) return undefined
        cache.set(key, {
          target: resolution.target,
          candidate: resolution.candidate,
          expiresAt: now() + ttlMs
        })
        return resolution.target
      })()
      inFlight.set(key, job)
      const forget = (): void => { if (inFlight.get(key) === job) inFlight.delete(key) }
      void job.then(forget, forget)
      return job
    }
  }
}

const defaultProbeCliCache = createProbeCliCache()

/** The quota probe's own resolver: never used by account switch, login or automation execution. */
export const resolveProbeCli = (command: 'codex'): Promise<string | undefined> =>
  defaultProbeCliCache.resolve(command)

/** The quota probe's own agy resolver (same short TTL and in-flight coalescing). */
export const resolveProbeAgyCli = (): Promise<string | undefined> => defaultProbeCliCache.resolve('agy')

type Exchange<T> = (frame: Record<string, unknown>, send: (frame: object) => void) => T | undefined

export interface ExchangeOptions {
  /** Trusted working directory, such as one of our own validated sandboxes. */
  cwd?: string
  /**
   * When set, a settled exchange closes stdin and waits this long for the child to exit on its
   * own before a forced kill, so a CLI can flush state (e.g. a refreshed Codex `auth.json`).
   */
  gracefulCloseMs?: number
}

export async function exchangeCli<T>(
  executable: string, args: readonly string[], env: NodeJS.ProcessEnv, signal: AbortSignal,
  start: object, receive: Exchange<T>, options: ExchangeOptions = {}
): Promise<T | undefined> {
  const cwd = options.cwd ?? await safeCliDirectory(tmpdir())
  if (!cwd || signal.aborted) return
  return new Promise(resolve => {
    const group = process.platform !== 'win32'
    const child = spawn(executable, args, { env, cwd, detached: group,
      shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
    let output = ''
    let result: T | undefined
    let settled = false
    let stopping = false
    let grace: NodeJS.Timeout | undefined
    const clearGrace = () => {
      if (!grace) return
      clearTimeout(grace)
      grace = undefined
    }
    const stop = () => {
      if (stopping) return
      stopping = true
      clearGrace()
      child.stdin.destroy()
      child.stdout.destroy()
      if (group && child.pid) {
        // POSIX npm shims may start a native grandchild. Stop their isolated group.
        try { process.kill(-child.pid, 'SIGKILL'); return } catch { /* process already gone */ }
      }
      if (process.platform === 'win32' && child.pid) {
        // Windows CLIs spawn their own tree; a bare SIGKILL leaves grandchildren behind.
        void killWindowsTree(child.pid, () => child.exitCode === null && child.signalCode === null)
          .catch(() => undefined)
          .then(() => {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
          })
        return
      }
      child.kill('SIGKILL')
    }
    const finish = () => {
      if (settled) return
      settled = true
      const wait = options.gracefulCloseMs
      if (wait !== undefined && wait > 0) {
        // Let the child flush its own state and exit on its own; kill only after the grace period.
        child.stdin.end()
        grace = setTimeout(stop, wait)
        return
      }
      stop()
    }
    const abort = () => { result = undefined; settled = true; stop() }
    signal.addEventListener('abort', abort, { once: true })
    child.once('error', stop)
    child.once('close', () => {
      clearGrace()
      signal.removeEventListener('abort', abort)
      resolve(result)
    })
    child.stdin.on('error', stop)
    child.stdout.on('error', stop)
    const send = (frame: object) => {
      if (!stopping) child.stdin.write(`${JSON.stringify(frame)}\n`)
    }
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (stopping || settled) return
      output += chunk
      if (output.length > 1024 * 1024) { stop(); return }
      let newline: number
      while (!stopping && !settled && (newline = output.indexOf('\n')) >= 0) {
        const line = output.slice(0, newline)
        output = output.slice(newline + 1)
        let frame
        try { frame = record(JSON.parse(line)) } catch { continue }
        if (!frame) continue
        result = receive(frame, send)
        if (result !== undefined) finish()
      }
    })
    send(start)
  })
}
