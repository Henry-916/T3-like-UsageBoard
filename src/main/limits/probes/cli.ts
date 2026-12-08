import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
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

export async function resolveCli(command: 'codex'): Promise<string | undefined> {
  if (process.platform === 'win32') return resolveWindowsCli(command, process.env, process.arch)
  for (const dir of (process.env.PATH ?? '').split(delimiter).map(entry => entry.replace(/^"|"$/g, ''))) {
    if (!isAbsolute(dir)) continue
    const path = join(dir, command)
    try {
      if (!await safeCliDirectory(dir)) continue
      await access(path, constants.X_OK)
      const target = await realpath(path)
      // A PATH shim/symlink must not resolve into ~/.t3 (including a re-pointed junction).
      if (!await safeCliDirectory(dirname(target))) continue
      return target
    } catch { /* try next PATH entry */ }
  }
}

async function nativeWindowsExecutable(path: string): Promise<string | undefined> {
  try {
    const target = await realpath(path)
    if (!target.toLowerCase().endsWith('.exe')) return
    // Reject protected physical targets before stat/read, so no bytes are examined inside ~/.t3.
    if (!await safeCliDirectory(dirname(target))) return
    if (!(await stat(target)).isFile()) return
    // npm installers can leave a text placeholder or shim at a path that claims to be an executable.
    if (await hasPeHeader(target)) return target
  } catch { /* missing or unreadable candidate */ }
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

async function packageExecutable(root: string, arch: string) {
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
    const installed = await nativeWindowsExecutable(join(modules, '@openai', platform, ...bin))
    if (installed) return installed
  }
}

export async function resolveWindowsCli(command: 'codex', env: NodeJS.ProcessEnv, arch: string) {
  const absolute = (value: string | undefined): value is string => !!value && isAbsolute(value)
  const path = (env.PATH ?? '').split(';').map(entry => entry.replace(/^"|"$/g, '')).filter(absolute)
  const pnpmHomes = [env.PNPM_HOME, absolute(env.LOCALAPPDATA) ? join(env.LOCALAPPDATA, 'pnpm') : undefined]
    .filter(absolute)
  const pnpmBins = new Set(pnpmHomes.flatMap(home => [home, join(home, 'bin')]).map(dir => resolve(dir).toLowerCase()))
  for (const dir of path) {
    // Recent pnpm versions can generate executable shims, not only .cmd/.ps1.
    if (!pnpmBins.has(resolve(dir).toLowerCase())) {
      const native = await nativeWindowsExecutable(join(dir, `${command}.exe`))
      if (native) return native
    }
    const packaged = await packageExecutable(join(dir, 'node_modules'), arch)
    if (packaged) return packaged
  }
  const npmHomes = [env.npm_config_prefix ?? env.NPM_CONFIG_PREFIX,
    absolute(env.APPDATA) ? join(env.APPDATA, 'npm') : undefined].filter(absolute)
  for (const dir of new Set(npmHomes)) {
    const packaged = await packageExecutable(join(dir, 'node_modules'), arch)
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
        const packaged = await packageExecutable(join(install, 'node_modules'), arch)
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

export async function resolveAgyCli({
  home = homedir(), env = process.env, platform = process.platform
}: ResolveAgyOptions = {}): Promise<string | undefined> {
  if (!isAbsolute(home)) return
  const windows = platform === 'win32'
  const getEnv = (key: string) => env[key] ?? (windows
    ? Object.entries(env).find(([name]) => name.toUpperCase() === key)?.[1]
    : undefined)
  const canonicalOrSelf = (path: string) => realpath(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return path
    throw error
  })
  const localAppData = getEnv('LOCALAPPDATA') || join(home, 'AppData', 'Local')
  const t3Roots = [...new Set([home, homedir()].map(dir => join(dir, '.t3')))]
  const pnpmHomes = windows ? [getEnv('PNPM_HOME'), join(localAppData, 'pnpm')]
    .filter((dir): dir is string => !!dir && isAbsolute(dir)) : []
  const excluded = [...t3Roots, ...pnpmHomes]
  let excludedRoots: string[]
  try {
    excludedRoots = [...excluded, ...await Promise.all(excluded.map(canonicalOrSelf))]
  } catch { return undefined }
  async function external(path: string) {
    if (excludedRoots.some(root => agyPathWithin(root, path, windows))) return
    try {
      const target = await realpath(path)
      if (excludedRoots.some(root => agyPathWithin(root, target, windows))) return
      if (windows) return await nativeWindowsExecutable(target)
      if (!(await stat(target)).isFile()) return
      await access(target, constants.X_OK)
      return target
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
  if (windows && isAbsolute(localAppData)) {
    const installed = await external(join(localAppData, 'agy', 'bin', 'agy.exe'))
    if (installed) return installed
  }
  const installed = await external(join(home, '.local', 'bin', names[0]))
  return installed
}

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
