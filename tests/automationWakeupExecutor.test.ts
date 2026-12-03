import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import {
  createWakeupExecutor, type WakeupExecutorDeps, type WakeupProvider, type WakeupRequest
} from '../src/main/automation/wakeup'
import type { CachedAntigravityToken } from '../src/main/limits/antigravityTokenCache'
import type { CliRenewParams } from '../src/main/limits/probes/agyRenewal'
import type { DiscoveredAccount } from '../src/shared/types'

vi.mock('node:child_process', () => ({ spawn: vi.fn() }))

const MODELS = JSON.stringify([
  { id: 'gemini-3.6-flash-high' },
  { id: 'gemini-3.6-flash-low' },
  { id: 'claude-haiku-4-5' },
  { id: 'gemini-4-argon' },
  { id: 'gemini-4-carbon' }
])

const FUTURE = '2030-01-01T00:00:00.000Z'
const AUTH_KEYS = [
  'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN',
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL'
]

interface FakeChild extends EventEmitter {
  pid: number
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  stdout: PassThrough
  stderr: PassThrough
  stdin: PassThrough
  kill: ReturnType<typeof vi.fn>
  finish(code?: number): void
  print(text: string): void
}

interface SpawnCall {
  executable: string
  args: string[]
  options: {
    cwd: string
    env: NodeJS.ProcessEnv
    shell?: boolean
    windowsHide?: boolean
    stdio?: unknown
  }
  root?: string
  credential?: string
  config?: string
  settings?: string
}

function fakeChild(): FakeChild {
  const child = new EventEmitter() as unknown as FakeChild
  child.pid = 4321
  child.exitCode = null
  child.signalCode = null
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.stdin = new PassThrough()
  child.kill = vi.fn(() => {
    child.finish(0)
    return true
  })
  child.finish = (code = 0) => {
    if (child.exitCode !== null) return
    child.exitCode = code
    queueMicrotask(() => child.emit('close', code))
  }
  child.print = (text: string) => child.stdout.write(text)
  return child
}

function account(provider: WakeupProvider, paths: string[]): DiscoveredAccount {
  return {
    id: `${provider}-fixture`,
    provider,
    displayName: 'fixture@example.com',
    dataDir: join(tmpdir(), 'wakeup-fixture-data'),
    credentialPaths: paths,
    origin: 'native',
    enabled: true
  }
}

function request(provider: WakeupProvider, paths: string[], windowId?: string): WakeupRequest {
  return { provider, account: account(provider, paths), ...(windowId ? { windowId } : {}) }
}

function sandboxRoot(call: SpawnCall): string {
  return dirname(call.options.cwd)
}

describe('createWakeupExecutor', () => {
  let calls: SpawnCall[]
  let credentials: Map<string, unknown>
  let behavior: (call: SpawnCall, child: FakeChild) => void
  const spawnMock = vi.mocked(spawn)
  const savedEnv: Record<string, string | undefined> = {}
  const fakeHome = join(tmpdir(), 'wakeup-fixture-home')
  const bin = join(tmpdir(), 'wakeup-fixture-bin')

  beforeEach(() => {
    calls = []
    credentials = new Map()
    behavior = (_call, child) => child.finish(0)
    spawnMock.mockReset()
    spawnMock.mockImplementation(((executable: string, args: readonly string[], options: SpawnCall['options']) => {
      const call: SpawnCall = { executable, args: [...args], options }
      call.root = sandboxRoot(call)
      call.credential = readCredentialFor(call)
      calls.push(call)
      const child = fakeChild()
      queueMicrotask(() => behavior(call, child))
      return child as unknown as ReturnType<typeof spawn>
    }) as typeof spawn)
    for (const key of AUTH_KEYS) {
      savedEnv[key] = process.env[key]
      process.env[key] = `fixture-${key.toLowerCase()}`
    }
  })

  afterEach(() => {
    for (const key of AUTH_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
  })

  function readCredentialFor(call: SpawnCall): string | undefined {
    try {
      if (call.options.env.CODEX_HOME) {
        call.config = readFileSync(join(call.root!, 'config.toml'), 'utf8')
        return readFileSync(join(call.root!, 'auth.json'), 'utf8')
      }
      if (call.options.env.CLAUDE_CONFIG_DIR) return readFileSync(join(call.root!, '.credentials.json'), 'utf8')
      if (call.options.env.GEMINI_HOME) {
        call.settings = readFileSync(join(call.root!, 'antigravity-acp', 'settings.json'), 'utf8')
        return readFileSync(join(call.root!, 'antigravity-acp', 'antigravity-oauth-token'), 'utf8')
      }
    } catch { /* the credential is written before spawn; absence is asserted below */ }
    return undefined
  }

  function deps(overrides: Partial<WakeupExecutorDeps> = {}): WakeupExecutorDeps {
    return {
      readCredential: vi.fn(async (path: string) => credentials.get(path)),
      now: () => Date.parse('2029-01-01T00:00:00.000Z'),
      home: fakeHome,
      tempRoot: tmpdir(),
      resolveCli: vi.fn(async command => join(bin, `${command}.exe`)),
      resolveAgyCli: vi.fn(async () => join(bin, 'agy.exe')),
      renewAgyToken: vi.fn(async () => ({ kind: 'failed' as const })),
      terminate: vi.fn(async () => undefined),
      modelCache: new Map(),
      ...overrides
    }
  }

  it.each(['codex', 'claude'] as const)('runs %s in an isolated sandbox and removes all secrets', async provider => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', `${provider}.json`)
    const credential = provider === 'codex'
      ? { tokens: { access_token: 'fixture-access', refresh_token: 'fixture-refresh' } }
      : { claudeAiOauth: { accessToken: 'fixture-access', refreshToken: 'fixture-refresh' } }
    credentials.set(credentialPath, credential)
    let createdRoot = ''

    behavior = (call, child) => {
      expect(call.options.shell).toBe(false)
      expect(call.options.windowsHide).toBe(true)
      expect(call.options.cwd).toBe(join(call.root!, 'empty-cwd'))
      expect(call.credential).toBe(JSON.stringify(credential))
      createdRoot = call.root!
      child.finish(0)
    }

    const result = await createWakeupExecutor(deps())(request(provider, [credentialPath]))
    expect(result).toEqual({ ok: true })
    expect(calls).toHaveLength(1)
    const call = calls[0]
    expect(call.executable).toBe(join(bin, `${provider}.exe`))
    if (provider === 'codex') {
      expect(call.options.env.CODEX_HOME).toBe(call.root)
      expect(call.config).toBe('cli_auth_credentials_store = "file"\n')
      expect(call.args).toEqual([
        'exec', '--ephemeral', '--skip-git-repo-check', '-s', 'read-only',
        '-c', 'model_reasoning_effort="low"', 'hi'
      ])
    } else {
      expect(call.options.env.CLAUDE_CONFIG_DIR).toBe(call.root)
      expect(call.args).toEqual([
        '-p', 'hi', '--no-session-persistence', '--tools', '', '--max-turns', '1',
        '--strict-mcp-config', '--setting-sources', '', '--settings', '{"disableAllHooks":true}',
        '--model', 'haiku'
      ])
      expect(call.options.env.DISABLE_AUTOUPDATER).toBe('1')
      expect(call.options.env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe('false')
    }
    expect(call.options.env.HOME).toBe(call.root)
    expect(call.options.env.USERPROFILE).toBe(call.root)
    expect(call.options.env.TEMP).toBe(call.root)
    for (const key of AUTH_KEYS) expect(call.options.env[key]).toBeUndefined()
    expect(call.options.cwd).not.toContain('.t3')
    expect(createdRoot).toContain(`usage-wakeup-`)
    await expect(stat(createdRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('runs agy with a family model, isolated GEMINI_HOME, and one-shot flags', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'antigravity-oauth-token')
    credentials.set(credentialPath, {
      auth_method: 'oauth-personal',
      id_token_email: 'fixture@example.com',
      token: { access_token: 'fixture-access', refresh_token: 'fixture-refresh', expiry: FUTURE }
    })
    let createdRoot = ''
    behavior = (call, child) => {
      if (call.args[0] === 'models') {
        child.print(MODELS)
        child.finish(0)
        return
      }
      createdRoot = call.root!
      child.finish(0)
    }

    const result = await createWakeupExecutor(deps())(request('antigravity', [credentialPath], 'gemini-argon-5h'))
    expect(result).toEqual({ ok: true })
    expect(calls.map(call => call.args[0])).toEqual(['models', '-p'])
    const models = calls[0]
    expect(models.options.shell).toBe(false)
    expect(models.options.windowsHide).toBe(true)
    expect(models.options.env.GEMINI_HOME).toBe(models.root)
    expect(models.options.env.AGY_ACP_FORCE_FILE_STORAGE).toBe('1')
    expect(models.options.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('1')
    expect(models.options.env.SSH_CONNECTION).toBe('127.0.0.1 0 127.0.0.1 0')
    expect(JSON.parse(models.credential!)).toMatchObject({
      auth_method: 'oauth-personal',
      id_token_email: 'fixture@example.com',
      token: { access_token: 'fixture-access', refresh_token: 'fixture-refresh', expiry: FUTURE }
    })
    expect(JSON.parse(models.settings!)).toEqual({ auth: { type: 'oauth-personal' } })
    const wakeup = calls[1]
    expect(wakeup.args).toEqual([
      '-p', 'hi', '--model', 'gemini-4-argon', '--effort', 'low', '--disable-slash-commands',
      '--print-timeout', '30s'
    ])
    expect(wakeup.options.cwd).toBe(join(wakeup.root!, 'empty-cwd'))
    expect(wakeup.options.env.HOME).toBe(wakeup.root)
    for (const key of AUTH_KEYS) expect(wakeup.options.env[key]).toBeUndefined()
    await expect(stat(createdRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each([
    ['gemini-5h', 'gemini-3.6-flash-low'],
    ['3p-5h', 'claude-haiku-4-5'],
    ['gemini-argon-5h', 'gemini-4-argon'],
    ['gemini-carbon-5h', 'gemini-4-carbon']
  ] as const)('selects the lightweight %s family model', async (windowId, expected) => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'antigravity-oauth-token')
    credentials.set(credentialPath, {
      token: { access_token: 'fixture-access', refresh_token: 'fixture-refresh', expiry: FUTURE }
    })
    behavior = (call, child) => {
      if (call.args[0] === 'models') child.print(MODELS)
      child.finish(0)
    }
    const result = await createWakeupExecutor(deps())(request('antigravity', [credentialPath], windowId))
    expect(result).toEqual({ ok: true })
    const wakeup = calls.find(call => call.args[0] === '-p')
    expect(wakeup?.args[wakeup.args.indexOf('--model') + 1]).toBe(expected)
  })

  it('refreshes an expired agy token once and caches the rotated credential', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'antigravity-oauth-token')
    const stored = {
      auth_method: 'oauth-business',
      token: { access_token: 'expired-access', refresh_token: 'fixture-refresh', expiry: '2020-01-01T00:00:00.000Z' }
    }
    credentials.set(credentialPath, stored)
    const renewAgyToken = vi.fn(async (_params: CliRenewParams) => ({
      kind: 'ok' as const,
      token: {
        accessToken: 'renewed-access', refreshToken: 'rotated-refresh',
        expiry: FUTURE, updatedAt: Date.parse('2029-01-01T00:00:00.000Z')
      }
    }))
    const tokenCache = {
      getEntry: vi.fn(async () => undefined),
      getValid: vi.fn(async () => undefined),
      set: vi.fn(async (_key: string, _entry: CachedAntigravityToken) => undefined),
      invalidate: vi.fn(async () => undefined)
    }
    behavior = (call, child) => {
      if (call.args[0] === 'models') child.print(MODELS)
      if (call.args[0] === '-p') {
        expect(JSON.parse(call.credential!)).toMatchObject({
          auth_method: 'oauth-business',
          token: { access_token: 'renewed-access', refresh_token: 'rotated-refresh', expiry: FUTURE }
        })
      }
      child.finish(0)
    }

    const result = await createWakeupExecutor(deps({ renewAgyToken, tokenCache }))(
      request('antigravity', [credentialPath], 'gemini-5h')
    )
    expect(result).toEqual({ ok: true })
    expect(renewAgyToken).toHaveBeenCalledOnce()
    expect(renewAgyToken.mock.calls[0][0]).toMatchObject({
      executable: join(bin, 'agy.exe'),
      stored,
      authMethod: 'oauth-business',
      refreshToken: 'fixture-refresh'
    })
    expect(tokenCache.set).toHaveBeenCalledOnce()
    expect(tokenCache.set.mock.calls[0][1]).toMatchObject({ accessToken: 'renewed-access' })
    // Renewal was fully mocked; only the isolated listing and wakeup commands were spawned.
    expect(calls).toHaveLength(2)
    expect(calls.every(call => call.executable === join(bin, 'agy.exe'))).toBe(true)
  })

  it('returns expired without spawning when the agy refresh fails', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'antigravity-oauth-token')
    credentials.set(credentialPath, {
      token: { access_token: 'expired-access', refresh_token: 'fixture-refresh', expiry: '2020-01-01T00:00:00.000Z' }
    })
    const result = await createWakeupExecutor(deps())(request('antigravity', [credentialPath], 'gemini-5h'))
    expect(result).toEqual({ ok: false, reason: 'expired' })
    expect(calls).toHaveLength(0)
  })

  it.each([
    ['codex', 'codex'],
    ['claude', 'claude'],
    ['antigravity', 'agy']
  ] as const)('reports cli_missing for %s without touching the credential/process', async (provider, command) => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', `${provider}.json`)
    credentials.set(credentialPath, provider === 'codex'
      ? { tokens: { access_token: 'fixture' } }
      : provider === 'claude'
        ? { claudeAiOauth: { accessToken: 'fixture' } }
        : { token: { access_token: 'fixture', expiry: FUTURE } })
    const overrides: Partial<WakeupExecutorDeps> = command === 'agy'
      ? { resolveAgyCli: vi.fn(async () => undefined) }
      : { resolveCli: vi.fn(async name => name === command ? undefined : join(bin, `${name}.exe`)) }
    const result = await createWakeupExecutor(deps(overrides))(request(provider, [credentialPath], 'gemini-5h'))
    expect(result).toEqual({ ok: false, reason: 'cli_missing' })
    expect(calls).toHaveLength(0)
  })

  it('enforces a 30s-style hard timeout and still cleans the sandbox', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'codex.json')
    credentials.set(credentialPath, { tokens: { access_token: 'fixture' } })
    let createdRoot = ''
    behavior = call => { createdRoot = call.root! }
    const result = await createWakeupExecutor(deps({ timeoutMs: 10 }))(request('codex', [credentialPath]))
    expect(result).toEqual({ ok: false, reason: 'timeout' })
    await expect(stat(createdRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('cleans the sandbox after a failed child process', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'claude.json')
    credentials.set(credentialPath, { claudeAiOauth: { accessToken: 'fixture' } })
    let createdRoot = ''
    behavior = (call, child) => {
      createdRoot = call.root!
      child.finish(1)
    }
    const result = await createWakeupExecutor(deps())(request('claude', [credentialPath]))
    expect(result).toEqual({ ok: false, reason: 'failed' })
    await expect(stat(createdRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('drains an in-flight command when the caller aborts for quit', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'codex.json')
    credentials.set(credentialPath, { tokens: { access_token: 'fixture' } })
    const controller = new AbortController()
    let createdRoot = ''
    behavior = call => {
      createdRoot = call.root!
      queueMicrotask(() => controller.abort())
    }
    const result = await createWakeupExecutor(deps())({
      ...request('codex', [credentialPath]),
      signal: controller.signal
    })
    expect(result).toEqual({ ok: false, reason: 'cancelled' })
    expect(calls).toHaveLength(1)
    await expect(stat(createdRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('refuses a credential path inside ~/.t3 before reading it', async () => {
    const protectedCredential = join(fakeHome, '.t3', 'providers', 'codex', 'auth.json')
    const readCredential = vi.fn(async () => ({ tokens: { access_token: 'fixture' } }))
    const result = await createWakeupExecutor(deps({ readCredential }))(
      request('codex', [protectedCredential])
    )
    expect(result).toEqual({ ok: false, reason: 'unsafe_path' })
    expect(readCredential).not.toHaveBeenCalled()
    expect(calls).toHaveLength(0)
  })

  it('rejects a temp root under the physical target of a redirected ~/.t3', async () => {
    const home = await mkdtemp(join(tmpdir(), 'wakeup-home-'))
    const target = await mkdtemp(join(tmpdir(), 'wakeup-target-'))
    try {
      try {
        await symlink(target, join(home, '.t3'), process.platform === 'win32' ? 'junction' : 'dir')
      } catch {
        return // platforms without symlink privileges still rely on the lexical guard
      }
      const tempRoot = join(target, 'sandbox')
      await mkdir(tempRoot)
      const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'codex.json')
      credentials.set(credentialPath, { tokens: { access_token: 'fixture' } })
      const result = await createWakeupExecutor(deps({ home, tempRoot }))(
        request('codex', [credentialPath])
      )
      expect(result).toEqual({ ok: false, reason: 'unsafe_path' })
      expect(calls).toHaveLength(0)
    } finally {
      await rm(home, { recursive: true, force: true })
      await rm(target, { recursive: true, force: true })
    }
  })

  it('rejects a resolved executable whose physical target is inside ~/.t3', async () => {
    const home = await mkdtemp(join(tmpdir(), 'wakeup-home-'))
    const target = await mkdtemp(join(tmpdir(), 'wakeup-target-'))
    try {
      try {
        await symlink(target, join(home, '.t3'), process.platform === 'win32' ? 'junction' : 'dir')
      } catch {
        return
      }
      const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'codex.json')
      credentials.set(credentialPath, { tokens: { access_token: 'fixture' } })
      const executable = join(target, 'bin', 'codex.exe')
      const result = await createWakeupExecutor(deps({
        home,
        resolveCli: vi.fn(async () => executable)
      }))(request('codex', [credentialPath]))
      expect(result).toEqual({ ok: false, reason: 'unsafe_path' })
      expect(calls).toHaveLength(0)
    } finally {
      await rm(home, { recursive: true, force: true })
      await rm(target, { recursive: true, force: true })
    }
  })

  it('rejects an agy executable inside ~/.t3 before renewal can spawn it', async () => {
    const home = await mkdtemp(join(tmpdir(), 'wakeup-home-'))
    const target = await mkdtemp(join(tmpdir(), 'wakeup-target-'))
    try {
      try {
        await symlink(target, join(home, '.t3'), process.platform === 'win32' ? 'junction' : 'dir')
      } catch {
        return
      }
      const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'antigravity-oauth-token')
      credentials.set(credentialPath, {
        token: { access_token: 'expired', refresh_token: 'fixture-refresh', expiry: '2020-01-01T00:00:00.000Z' }
      })
      const renewAgyToken = vi.fn(async (_params: CliRenewParams) => ({ kind: 'failed' as const }))
      const result = await createWakeupExecutor(deps({
        home,
        resolveAgyCli: vi.fn(async () => join(target, 'bin', 'agy.exe')),
        renewAgyToken
      }))(request('antigravity', [credentialPath], 'gemini-5h'))
      expect(result).toEqual({ ok: false, reason: 'unsafe_path' })
      expect(renewAgyToken).not.toHaveBeenCalled()
      expect(calls).toHaveLength(0)
    } finally {
      await rm(home, { recursive: true, force: true })
      await rm(target, { recursive: true, force: true })
    }
  })

  it('reports timeout when terminate closes the child while termination is pending', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'codex.json')
    credentials.set(credentialPath, { tokens: { access_token: 'fixture' } })
    const terminate = vi.fn(async (child: unknown) => {
      const fake = child as FakeChild
      fake.finish(0)
      await new Promise<void>(resolve => setTimeout(resolve, 5))
    })
    behavior = () => undefined // close never arrives on its own
    const result = await createWakeupExecutor(deps({ timeoutMs: 500, terminate }))(
      request('codex', [credentialPath])
    )
    expect(result).toEqual({ ok: false, reason: 'timeout' })
    expect(terminate).toHaveBeenCalledOnce()
  })

  it('ignores banner/noise tokens when selecting a model id', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'antigravity-oauth-token')
    credentials.set(credentialPath, {
      token: { access_token: 'fixture-access', refresh_token: 'fixture-refresh', expiry: FUTURE }
    })
    behavior = (call, child) => {
      if (call.args[0] === 'models') {
        child.print([
          'Available models for gemini:',
          'id: gemini',
          '- gemini-models (banner, not a model)',
          '- gemini-3.6-flash-high',
          '- gemini-3.6-flash-low',
          '- claude-haiku-4-5',
          '- gemini-4-argon',
          '- gemini-4-carbon',
          'note: choose flash'
        ].join('\n'))
      }
      child.finish(0)
    }
    const result = await createWakeupExecutor(deps())(request('antigravity', [credentialPath], 'gemini-5h'))
    expect(result).toEqual({ ok: true })
    const wakeup = calls.find(call => call.args[0] === '-p')
    expect(wakeup?.args[wakeup.args.indexOf('--model') + 1]).toBe('gemini-3.6-flash-low')
    expect(calls.some(call => call.args.includes('gemini-models'))).toBe(false)
  })

  it('refuses a temp root inside a protected directory before touching it', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'codex.json')
    credentials.set(credentialPath, { tokens: { access_token: 'fixture' } })
    const protectedRoot = join(fakeHome, '.t3')
    const result = await createWakeupExecutor(deps({ tempRoot: protectedRoot }))(
      request('codex', [credentialPath])
    )
    expect(result).toEqual({ ok: false, reason: 'unsafe_path' })
    expect(calls).toHaveLength(0)
    await expect(stat(protectedRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
