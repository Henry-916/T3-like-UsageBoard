import { createHash } from 'node:crypto'
import { mkdirSync, watch, type FSWatcher } from 'node:fs'
import { access, constants, readFile, rm } from 'node:fs/promises'
import { basename, delimiter, isAbsolute, join, resolve } from 'node:path'
import type { ClaudeStatusLineStatus } from '../../shared/limitsTypes'
import { readJson, writeFileAtomic, writeJsonAtomic } from '../jsonFile'
import { assertSwitchPath } from './switchAccount'

/** One managed Claude config directory (SPEC 018 §2.2.1). */
export interface ClaudeStatusLineEntry {
  dirHash: string
  configDir: string
  /** The user's statusLine before we wrapped it; null means there was no field. */
  previousStatusLine: unknown | null
  installedCommand: string
  installedAt: string
}

export interface ClaudeStatusLineSnapshot {
  version: 1
  dirHash: string
  configDir: string
  capturedAt: string
  rateLimits: {
    five_hour?: { used_percentage: number; resets_at?: number }
    seven_day?: { used_percentage: number; resets_at?: number }
    spend_limit?: {
      used_percentage?: number
      resets_at?: number
      used_usd?: number
      limit_usd?: number
      period?: string
    }
  }
  model?: string
}

export interface ClaudeStatusLinePaths {
  root: string
  bridge: string
  registry: string
  snapshots: string
}

export function claudeStatusLinePaths(userData: string): ClaudeStatusLinePaths {
  const root = join(userData, 'claude-statusline')
  return { root, bridge: join(root, 'bridge.cjs'), registry: join(root, 'registry.json'), snapshots: join(root, 'snapshots') }
}

const normalizeDir = (configDir: string): string => {
  const resolved = resolve(configDir)
  return process.platform === 'win32' ? resolved.toLowerCase().replace(/\\/g, '/') : resolved
}

/** SHA-256 of the normalized config directory, first 16 hex characters. */
export function claudeDirHash(configDir: string): string {
  return createHash('sha256').update(normalizeDir(configDir)).digest('hex').slice(0, 16)
}

const posix = (value: string): string => value.replace(/\\/g, '/')

function commandFor(bridge: string, dirHash: string): string {
  return `node "${posix(bridge)}" "${dirHash}"`
}

function isBridgeCommand(command: string | undefined, bridge: string, dirHash: string, entry?: ClaudeStatusLineEntry): boolean {
  const value = command?.replace(/\s+/g, ' ').trim()
  if (!value) return false
  const expected = commandFor(bridge, dirHash)
  if (value === expected) return true
  if (entry && value === entry.installedCommand.replace(/\s+/g, ' ').trim()) return true
  // Tolerate a bridge path that moved with the app's userData directory.
  return value.includes('bridge.cjs') && value.endsWith(`"${dirHash}"`)
}

function statusLineCommand(settings: Record<string, unknown> | undefined): string | undefined {
  const value = settings?.statusLine
  if (typeof value === 'string') return value.trim() || undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const command = (value as Record<string, unknown>).command
  return typeof command === 'string' && command.trim() ? command.trim() : undefined
}

/** Extracts the passthrough command from a stored `previousStatusLine`. */
function upstreamCommand(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const command = (value as Record<string, unknown>).command
  return typeof command === 'string' && command.trim() ? command.trim() : undefined
}

const invalidSettings = 'Claude 配置文件 settings.json 格式无效，未修改任何内容。'
const missingNode = '未检测到 Node.js，无法启用 Claude StatusLine 监听。'

async function readSettingsFile(file: string): Promise<Record<string, unknown> | undefined> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    throw new Error(invalidSettings)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(invalidSettings)
  return parsed as Record<string, unknown>
}

function writeSettingsFile(file: string, value: Record<string, unknown>): Promise<void> {
  return writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`)
}

function entryOf(value: unknown): value is ClaudeStatusLineEntry {
  const row = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  return Boolean(row) && typeof row!.dirHash === 'string' && typeof row!.configDir === 'string'
    && typeof row!.installedCommand === 'string' && typeof row!.installedAt === 'string'
}

/** Resolves a usable `node` for the wrapper command; Electron's own binary does not run scripts. */
async function assertNodeAvailable(): Promise<void> {
  const self = basename(process.execPath).toLowerCase()
  if (self === 'node' || self === 'node.exe') {
    try {
      await access(process.execPath, constants.X_OK)
      return
    } catch { /* fall through to PATH */ }
  }
  const name = process.platform === 'win32' ? 'node.exe' : 'node'
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    const dir = entry.replace(/^"|"$/g, '')
    if (!isAbsolute(dir)) continue
    try {
      await access(join(dir, name), constants.X_OK)
      return
    } catch { /* try the next PATH entry */ }
  }
  throw new Error(missingNode)
}

export interface ClaudeStatusLineOptions {
  /** Application userData root; the service keeps its files under `<userData>/claude-statusline/`. */
  userData: string
  /** Path guard applied to the Claude config directory before any write. */
  assertPath?: (path: string) => Promise<void>
}

export type ClaudeStatusLineService = ReturnType<typeof createClaudeStatusLineService>

export function createClaudeStatusLineService({ userData, assertPath = assertSwitchPath }: ClaudeStatusLineOptions) {
  const paths = claudeStatusLinePaths(userData)
  const settingsFile = (configDir: string): string => join(configDir, 'settings.json')
  const snapshotFile = (dirHash: string): string => join(paths.snapshots, `${dirHash}.json`)

  let bridgeTail: Promise<unknown> = Promise.resolve()
  let registryTail: Promise<unknown> = Promise.resolve()

  async function ensureBridge(): Promise<void> {
    const run = bridgeTail.then(async () => {
      const current = await readFile(paths.bridge, 'utf8').catch(() => undefined)
      if (current === BRIDGE_SOURCE) return
      await writeFileAtomic(paths.bridge, BRIDGE_SOURCE)
    })
    bridgeTail = run.catch(() => undefined)
    return run
  }

  async function readRegistry(): Promise<ClaudeStatusLineEntry[]> {
    const value = await readJson(paths.registry).catch(() => undefined)
    const entries = value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>).entries
      : undefined
    return Array.isArray(entries) ? entries.filter(entryOf) : []
  }

  async function readEntry(dirHash: string): Promise<ClaudeStatusLineEntry | undefined> {
    return (await readRegistry()).find(entry => entry.dirHash === dirHash)
  }

  function updateRegistry(task: (entries: ClaudeStatusLineEntry[]) => ClaudeStatusLineEntry[]): Promise<void> {
    const run = registryTail.then(async () => {
      const next = task(await readRegistry())
      await writeJsonAtomic(paths.registry, { version: 1, entries: next })
    })
    registryTail = run.catch(() => undefined)
    return run
  }

  async function readSnapshot(configDir: string): Promise<ClaudeStatusLineSnapshot | undefined> {
    const value = await readJson(snapshotFile(claudeDirHash(configDir))).catch(() => undefined)
    const row = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
    if (!row || row.version !== 1) return undefined
    const rateLimits = row.rateLimits
    if (!rateLimits || typeof rateLimits !== 'object' || Array.isArray(rateLimits)) return undefined
    return value as ClaudeStatusLineSnapshot
  }

  async function getStatus(configDir: string): Promise<ClaudeStatusLineStatus> {
    const dir = resolve(configDir)
    const dirHash = claudeDirHash(dir)
    const entry = await readEntry(dirHash)
    const settings = await readSettingsFile(settingsFile(dir)).catch(() => undefined)
    const active = isBridgeCommand(statusLineCommand(settings), paths.bridge, dirHash, entry)
    const snapshot = await readSnapshot(dir)
    return {
      state: active ? 'active' : entry ? 'overridden' : 'not_configured',
      configDir: dir,
      hasUpstream: entry ? upstreamCommand(entry.previousStatusLine) !== undefined : false,
      hasSnapshot: snapshot !== undefined,
      ...(snapshot?.capturedAt ? { capturedAt: snapshot.capturedAt } : {})
    }
  }

  async function enable(configDir: string): Promise<ClaudeStatusLineStatus> {
    const dir = resolve(configDir)
    await assertPath(dir)
    await assertNodeAvailable()
    await ensureBridge()
    const dirHash = claudeDirHash(dir)
    const current = await readSettingsFile(settingsFile(dir))
    const entry = await readEntry(dirHash)
    const command = commandFor(paths.bridge, dirHash)
    // Re-enabling an active wrapper must never nest the bridge into its own upstream.
    const alreadyOurs = isBridgeCommand(statusLineCommand(current), paths.bridge, dirHash, entry)
    const previousStatusLine = alreadyOurs
      ? entry?.previousStatusLine ?? null
      : current?.statusLine ?? null
    await writeSettingsFile(settingsFile(dir), { ...current, statusLine: { type: 'command', command } })
    await updateRegistry(entries => [
      ...entries.filter(row => row.dirHash !== dirHash),
      { dirHash, configDir: dir, previousStatusLine, installedCommand: command, installedAt: new Date().toISOString() }
    ])
    return getStatus(dir)
  }

  async function disable(configDir: string): Promise<ClaudeStatusLineStatus> {
    const dir = resolve(configDir)
    const dirHash = claudeDirHash(dir)
    const entry = await readEntry(dirHash)
    const current = await readSettingsFile(settingsFile(dir))
    // Restore only a settings.json that still points at our bridge; a user override wins.
    if (isBridgeCommand(statusLineCommand(current), paths.bridge, dirHash, entry)) {
      const previous = entry?.previousStatusLine
      if (previous === null || previous === undefined) {
        const { statusLine: _dropped, ...rest } = current ?? {}
        await writeSettingsFile(settingsFile(dir), rest)
      } else {
        await writeSettingsFile(settingsFile(dir), { ...current, statusLine: previous })
      }
    }
    await updateRegistry(entries => entries.filter(row => row.dirHash !== dirHash))
    await rm(snapshotFile(dirHash), { force: true }).catch(() => undefined)
    return getStatus(dir)
  }

  function watchSnapshots(onChange: () => void): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined
    const fire = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = undefined
        onChange()
      }, 300)
    }
    // The snapshots directory may not exist before the first enable; create it so a single
    // recursive watch sees the initial write AND every later overwrite (Windows must not
    // fall back to watching the parent, which misses renames inside subdirectories).
    let watcher: FSWatcher | undefined
    try {
      mkdirSync(paths.snapshots, { recursive: true })
      watcher = watch(paths.snapshots, { persistent: false }, fire)
    } catch { watcher = undefined }
    return () => {
      if (timer !== undefined) clearTimeout(timer)
      watcher?.close()
    }
  }

  return { ensureBridge, getStatus, enable, disable, readSnapshot, watchSnapshots, paths }
}

/**
 * Zero-dependency CommonJS bridge installed as `statusLine.command`. It never fails the user's
 * statusLine: capture errors are swallowed, stdin is passed through byte for byte to the HUD.
 */
const BRIDGE_SOURCE = `'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')

const dirHash = process.argv[2] || ''
const root = __dirname
const snapshots = path.join(root, 'snapshots')

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').trim()) } catch { return undefined }
}

function readEntry() {
  const registry = readJson(path.join(root, 'registry.json'))
  const entries = registry && Array.isArray(registry.entries) ? registry.entries : []
  return entries.find(function (entry) { return entry && entry.dirHash === dirHash })
}

function commandOf(value) {
  if (typeof value === 'string') return value.trim() || undefined
  if (value && typeof value === 'object' && typeof value.command === 'string') return value.command.trim() || undefined
  return undefined
}

function finite(value) { return typeof value === 'number' && Number.isFinite(value) }

function windowValue(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const used = finite(value.used_percentage) ? value.used_percentage : undefined
  const usedUsd = finite(value.used_usd) ? value.used_usd : undefined
  const limitUsd = finite(value.limit_usd) ? value.limit_usd : undefined
  const spendable = usedUsd !== undefined && limitUsd !== undefined && limitUsd > 0
  if (used === undefined && !spendable) return undefined
  const out = {}
  if (used !== undefined) out.used_percentage = used
  if (finite(value.resets_at)) out.resets_at = value.resets_at
  if (usedUsd !== undefined) out.used_usd = usedUsd
  if (limitUsd !== undefined) out.limit_usd = limitUsd
  if (typeof value.period === 'string') out.period = value.period
  return out
}

function modelOf(payload) {
  if (typeof payload.model === 'string') return payload.model.trim() || undefined
  if (!payload.model || typeof payload.model !== 'object') return undefined
  const name = typeof payload.model.display_name === 'string' ? payload.model.display_name : payload.model.id
  return typeof name === 'string' && name.trim() ? name.trim() : undefined
}

function writeSnapshot(payload, entry) {
  if (!dirHash) return
  try {
    const limits = payload && typeof payload.rate_limits === 'object' && !Array.isArray(payload.rate_limits)
      ? payload.rate_limits : undefined
    if (!limits) return
    const rateLimits = {}
    const keys = ['five_hour', 'seven_day', 'spend_limit']
    for (let index = 0; index < keys.length; index++) {
      const value = windowValue(limits[keys[index]])
      if (value) rateLimits[keys[index]] = value
    }
    if (!Object.keys(rateLimits).length) return
    const snapshot = {
      version: 1,
      dirHash: dirHash,
      configDir: entry && typeof entry.configDir === 'string' ? entry.configDir : '',
      capturedAt: new Date().toISOString(),
      rateLimits: rateLimits
    }
    const model = modelOf(payload)
    if (model) snapshot.model = model
    fs.mkdirSync(snapshots, { recursive: true })
    const temporary = path.join(snapshots, dirHash + '.' + process.pid + '.' + Date.now() + '.tmp')
    fs.writeFileSync(temporary, JSON.stringify(snapshot), { mode: 0o600 })
    fs.renameSync(temporary, path.join(snapshots, dirHash + '.json'))
  } catch { /* capture must never affect the statusLine exit code */ }
}

function parse(chunks) {
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return undefined }
}

function run(chunks) {
  const entry = readEntry()
  writeSnapshot(parse(chunks), entry)
  const upstream = commandOf(entry && entry.previousStatusLine)
  if (!upstream) process.exit(0)
  const input = Buffer.concat(chunks)
  const child = spawn(upstream, { shell: true, stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true })
  child.on('error', function () { process.exit(0) })
  child.on('exit', function (code) { process.exit(typeof code === 'number' ? code : 0) })
  child.stdin.on('error', function () {})
  if (input.length) child.stdin.write(input)
  child.stdin.end()
}

const chunks = []
process.stdin.on('data', function (chunk) {
  chunks.push(Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(String(chunk)))
})
process.stdin.on('end', function () {
  try { run(chunks) } catch { process.exit(0) }
})
process.stdin.on('error', function () { process.exit(0) })
`
