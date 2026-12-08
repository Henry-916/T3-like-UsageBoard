import { mkdir, mkdtemp, readFile, realpath, rm, rmdir, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { exchangeCli, resolveWindowsAgyCli, resolveWindowsCli } from '../src/main/limits/probes/cli'

describe('Windows CLI resolution', () => {
  let root: string
  let env: NodeJS.ProcessEnv

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cli-resolution-'))
    env = { USERPROFILE: join(root, 'profile'), APPDATA: join(root, 'appdata') }
  })

  afterEach(async () => { await rm(root, { recursive: true, force: true }) })

  async function write(path: string, content: Buffer | string) {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, content)
    return realpath(path)
  }

  async function executable(...parts: string[]) {
    const pe = Buffer.alloc(68)
    pe.write('MZ')
    pe.writeUInt32LE(64, 60)
    pe.writeUInt32LE(0x4550, 64)
    return write(join(...parts), pe)
  }

  async function link(target: string, path: string) {
    await mkdir(dirname(path), { recursive: true })
    await symlink(target, path, 'junction')
  }

  it('prefers an absolute PATH executable and skips non-executable shims', async () => {
    const path = join(root, 'path with spaces')
    env.PATH = `;relative;"${path}"`
    await write(join(path, 'codex.cmd'), '@echo off')
    await mkdir(join(path, 'codex.exe'))
    expect(await resolveWindowsCli('codex', env, 'x64')).toBeUndefined()
    await rmdir(join(path, 'codex.exe'))
    const onPath = await executable(path, 'codex.exe')
    expect(await resolveWindowsCli('codex', env, 'x64')).toBe(onPath)
  })

  it('never resolves a Claude install, on PATH or in the npm layout', async () => {
    env.PATH = join(root, 'bin')
    const onPath = await executable(env.PATH, 'claude.exe')
    const native = await executable(env.USERPROFILE!, '.local', 'bin', 'claude.exe')
    const scope = join(env.APPDATA!, 'npm', 'node_modules', '@anthropic-ai')
    const npm = await executable(scope, 'claude-code', 'claude.exe')
    expect(await resolveWindowsCli('codex', env, 'x64')).toBeUndefined()
    expect([onPath, native, npm]).toHaveLength(3)
  })

  it('resolves the Codex npm alias from its standard nested layout', async () => {
    const prefix = join(root, 'npm custom')
    env.NPM_CONFIG_PREFIX = prefix
    const native = await executable(prefix, 'node_modules', '@openai', 'codex', 'node_modules', '@openai',
      'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe')
    expect(await resolveWindowsCli('codex', env, 'x64')).toBe(native)
  })

  it.each(['5', 'v11'])('follows the pnpm %s wrapper into its linked platform dependencies', async version => {
    env.LOCALAPPDATA = join(root, 'local appdata')
    const home = version === 'v11' ? join(env.LOCALAPPDATA, 'pnpm') : join(root, 'custom pnpm')
    if (version !== 'v11') env.PNPM_HOME = home
    const bin = join(home, 'bin')
    if (version !== 'v11') env.PATH = bin
    await executable(bin, 'codex.exe') // A pnpm executable shim must not be selected.
    const global = join(home, 'global', version)
    const install = version === 'v11' ? join(global, 'hash-target') : global
    const modules = join(install, 'node_modules')
    const shared = join(root, 'virtual store', 'codex', 'node_modules', '@openai')
    const wrapper = join(shared, 'codex')
    await mkdir(wrapper, { recursive: true })
    await link(wrapper, join(modules, '@openai', 'codex'))
    const native = await executable(shared, 'codex-win32-arm64', 'vendor', 'aarch64-pc-windows-msvc', 'bin', 'codex.exe')
    if (version === 'v11') {
      expect(await resolveWindowsCli('codex', env, 'arm64')).toBeUndefined()
      await link(install, join(global, 'hash'))
    }
    expect(await resolveWindowsCli('codex', env, 'arm64')).toBe(native)
  })

  it('never resolves the removed T3 managed runtime', async () => {
    const home = await realpath(root)
    const managed = join(home, '.t3', 'userdata', 'tools', 'antigravity-acp', 'win32-x64')
    const releaseId = 'a'.repeat(64)
    const release = join(managed, 'versions', releaseId)
    await executable(release, 'agy.exe')
    await write(join(managed, 'active.json'), JSON.stringify({ releaseId }))
    expect(await resolveWindowsAgyCli({ home, env: {}, arch: 'x64' })).toBeUndefined()
  })

  it('matches agy.exe on PATH but never the Antigravity desktop GUI executable', async () => {
    const home = await realpath(root)
    const path = join(root, 'desktop app')
    env.PATH = path
    const gui = await executable(path, 'Antigravity.exe')
    expect(await resolveWindowsAgyCli({ home, env, arch: 'x64' })).toBeUndefined()
    const cli = await executable(path, 'agy.exe')
    expect(await resolveWindowsAgyCli({ home, env, arch: 'x64' })).toBe(cli)
    expect(cli).not.toBe(gui)
  })
})

describe('exchangeCli close behavior', () => {
  let root: string
  let marker: string
  let script: string

  // Replies to the first frame, then optionally flushes a marker when stdin closes.
  const PEER = `
const fs = require('node:fs')
const marker = process.argv[2]
const flushDelay = Number(process.argv[3] ?? -1)
const newline = String.fromCharCode(10)
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index = buffer.indexOf(newline)
  while (index >= 0) {
    const frame = JSON.parse(buffer.slice(0, index))
    buffer = buffer.slice(index + 1)
    if (frame.id === 1) process.stdout.write(JSON.stringify({ id: 1, result: { cwd: process.cwd() } }) + newline)
    index = buffer.indexOf(newline)
  }
})
if (flushDelay >= 0) {
  process.stdin.on('end', () => setTimeout(() => {
    fs.writeFileSync(marker, 'flushed')
    process.exit(0)
  }, flushDelay))
}
setInterval(() => {}, 1000)
`

  const exchange = (flushDelay: number, options: { gracefulCloseMs?: number }) => exchangeCli<{ cwd: string }>(
    process.execPath, [script, marker, String(flushDelay)], process.env, new AbortController().signal,
    { id: 1, method: 'initialize', params: null },
    frame => frame.id === 1 ? frame.result as { cwd: string } : undefined,
    { cwd: root, ...options }
  )

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'exchange-cli-'))
    marker = join(root, 'flushed.txt')
    script = join(root, 'peer.cjs')
    await writeFile(script, PEER)
  })

  afterEach(async () => { await rm(root, { recursive: true, force: true }) })

  it('lets the child flush and exit by itself when a grace period is set', async () => {
    const result = await exchange(50, { gracefulCloseMs: 5000 })
    expect(result).toEqual({ cwd: expect.any(String) })
    expect(result!.cwd.toLowerCase()).toBe((await realpath(root)).toLowerCase())
    expect(await readFile(marker, 'utf8')).toBe('flushed')
  })

  it('kills the child right away without a grace period', async () => {
    expect(await exchange(1500, {})).toEqual({ cwd: expect.any(String) })
    // The tree kill is async on Windows but far faster than the child's 1.5s flush timer,
    // so the marker must never appear — even under parallel test load.
    await new Promise(resolve => setTimeout(resolve, 1200))
    await expect(readFile(marker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('force-kills a child that ignores the end of stdin after the grace period', async () => {
    const started = Date.now()
    expect(await exchange(-1, { gracefulCloseMs: 150 })).toEqual({ cwd: expect.any(String) })
    expect(Date.now() - started).toBeGreaterThanOrEqual(100)
  })
})
