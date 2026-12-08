import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import {
  createWakeupExecutor, type WakeupExecutorDeps, type WakeupProvider, type WakeupRequest
} from '../src/main/automation/wakeup'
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

function account(provider: WakeupProvider, paths: string[], current?: boolean): DiscoveredAccount {
  return {
    id: `${provider}-fixture`,
    provider,
    displayName: 'fixture@example.com',
    dataDir: join(tmpdir(), 'wakeup-fixture-data'),
    credentialPaths: paths,
    origin: 'native',
    enabled: true,
    ...(current === undefined ? {} : { current })
  }
}

function request(provider: WakeupProvider, paths: string[], windowId?: string, current?: boolean): WakeupRequest {
  const active = current ?? (provider === 'antigravity' ? true : undefined)
  return { provider, account: account(provider, paths, active), ...(windowId ? { windowId } : {}) }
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

  beforeEach(async () => {
    calls = []
    credentials = new Map()
    behavior = (_call, child) => child.finish(0)
    // `readCodexOAuthSource` refuses a candidate whose directory is not a safe real directory.
    await mkdir(join(tmpdir(), 'wakeup-fixture-credentials'), { recursive: true })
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
        return readFileSync(join(call.root!, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8')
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
      terminate: vi.fn(async () => undefined),
      modelCache: new Map(),
      ...overrides
    }
  }

  it('runs codex in the shared isolated sandbox and removes all secrets', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'codex.json')
    const credential = { tokens: { access_token: 'fixture-access', refresh_token: 'fixture-refresh' } }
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

    const result = await createWakeupExecutor(deps())(request('codex', [credentialPath]))
    expect(result).toEqual({ ok: true })
    expect(calls).toHaveLength(1)
    const call = calls[0]
    expect(call.executable).toBe(join(bin, 'codex.exe'))
    expect(call.options.env.CODEX_HOME).toBe(call.root)
    expect(call.config).toBe('cli_auth_credentials_store = "file"\n')
    expect(call.args).toEqual([
      'exec', '--ephemeral', '--skip-git-repo-check', '-s', 'read-only',
      '-c', 'features.plugins=false', '-c', 'model_reasoning_effort="low"', 'hi'
    ])
    expect(call.options.env.HOME).toBe(call.root)
    expect(call.options.env.USERPROFILE).toBe(call.root)
    expect(call.options.env.TEMP).toBe(call.root)
    for (const key of AUTH_KEYS) expect(call.options.env[key]).toBeUndefined()
    expect(call.options.cwd).not.toContain('.t3')
    expect(createdRoot).toContain('usage-codex-sandbox-')
    await expect(stat(createdRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('writes a sandbox-refreshed codex auth.json back through the CAS hook', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'codex-rotate.json')
    const credential = { tokens: { access_token: 'old-access', refresh_token: 'old-refresh' } }
    credentials.set(credentialPath, credential)
    const rotated = { tokens: {
      access_token: 'new-access', refresh_token: 'new-refresh', last_refresh: '2030-01-01T00:00:00.000Z'
    } }
    const updateCredential = vi.fn(async () => true)
    behavior = (call, child) => {
      // The official CLI refreshes auth.json inside the sandbox before exiting.
      void writeFile(join(call.root!, 'auth.json'), JSON.stringify(rotated)).then(() => child.finish(0))
    }

    const result = await createWakeupExecutor(deps({ updateCredential }))(
      request('codex', [credentialPath])
    )
    expect(result).toEqual({ ok: true })
    expect(updateCredential).toHaveBeenCalledWith(
      credentialPath, JSON.stringify(credential), JSON.stringify(rotated)
    )
  })

  it('does not write back a codex credential that the sandbox never rotated', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'codex-stable.json')
    credentials.set(credentialPath, { tokens: { access_token: 'stable-access' } })
    const updateCredential = vi.fn(async () => true)
    const result = await createWakeupExecutor(deps({ updateCredential }))(
      request('codex', [credentialPath])
    )
    expect(result).toEqual({ ok: true })
    expect(updateCredential).not.toHaveBeenCalled()
  })

  it('runs native agy with a family model inside an isolated profile', async () => {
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
    expect(result).toEqual({ ok: true, model: 'gemini-4-argon' })
    expect(calls.map(call => call.args[0])).toEqual(['models', '-p'])
    for (const call of calls) {
      expect(call.executable).toBe(join(bin, 'agy.exe'))
      expect(call.options.shell).toBe(false)
      expect(call.options.windowsHide).toBe(true)
      expect(call.options.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
      // Native auth still isolates the profile, but never forces file storage or an SSH session.
      expect(call.options.env.GEMINI_HOME).toBe(call.root)
      expect(call.options.env.USERPROFILE).toBe(call.root)
      expect(call.options.env.HOME).toBe(call.root)
      expect(call.options.env.APPDATA).toBe(call.root)
      expect(call.options.env.LOCALAPPDATA).toBe(call.root)
      expect(call.options.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined()
      expect(call.options.env.AGY_ACP_FORCE_FILE_STORAGE).toBeUndefined()
      expect(call.options.env.SSH_CONNECTION).toBeUndefined()
      expect(call.credential).toBeUndefined()
      expect(call.options.env.GEMINI_API_KEY).toBeUndefined()
      expect(call.options.env.GOOGLE_API_KEY).toBeUndefined()
    }
    const models = calls[0]
    const wakeup = calls[1]
    expect(wakeup.args).toEqual([
      '-p', 'hi', '--model', 'gemini-4-argon', '--effort', 'low', '--disable-slash-commands',
      '--print-timeout', '30s'
    ])
    expect(wakeup.options.cwd).toBe(join(wakeup.root!, 'cwd'))
    await expect(stat(createdRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(models.options.cwd).toBe(wakeup.options.cwd)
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
    expect(result).toEqual({ ok: true, model: expected })
    const wakeup = calls.find(call => call.args[0] === '-p')
    expect(wakeup?.args[wakeup.args.indexOf('--model') + 1]).toBe(expected)
  })

  it('refuses to wake an inactive account without a usable credential', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'antigravity-oauth-token')
    credentials.set(credentialPath, { auth_method: 'oauth-personal', foo: 'bar' })
    const result = await createWakeupExecutor(deps())(
      request('antigravity', [credentialPath], 'gemini-5h', false)
    )
    expect(result).toEqual({ ok: false, reason: 'no_account' })
    expect(calls).toHaveLength(0)
  })

  it('runs an inactive Antigravity account through the standard CLI token path and caches the rotation', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'antigravity-oauth-token')
    const original = {
      auth_method: 'oauth-personal',
      token: { access_token: 'fixture-access', refresh_token: 'fixture-refresh', expiry: FUTURE }
    }
    credentials.set(credentialPath, original)
    const rotated = {
      ...original,
      token: { ...original.token, access_token: 'rotated-access', expiry: '2030-06-01T00:00:00.000Z' }
    }
    const tokenCache = {
      getEntry: vi.fn(async () => undefined),
      getValid: vi.fn(async () => undefined),
      set: vi.fn(async () => undefined),
      invalidate: vi.fn(async () => undefined)
    }
    let createdRoot = ''
    behavior = (call, child) => {
      if (call.args[0] === 'models') {
        child.print(MODELS)
        child.finish(0)
        return
      }
      createdRoot = call.root!
      void writeFile(join(call.root!, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
        JSON.stringify({ ...rotated, auth_method: 'consumer' }))
        .then(() => child.finish(0))
    }

    const result = await createWakeupExecutor(deps({ tokenCache }))(
      request('antigravity', [credentialPath], 'gemini-argon-5h', false)
    )

    expect(result).toEqual({ ok: true, model: 'gemini-4-argon' })
    expect(calls.map(call => call.args[0])).toEqual(['models', '-p'])
    for (const call of calls) {
      expect(call.executable).toBe(join(bin, 'agy.exe'))
      expect(call.options.env.GEMINI_HOME).toBe(call.root)
      expect(call.options.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1')
      expect(call.options.env.AGY_ACP_FORCE_FILE_STORAGE).toBeUndefined()
      expect(call.options.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
      expect(call.options.env.SSH_CONNECTION).toBeUndefined()
      expect(call.options.env.GEMINI_API_KEY).toBeUndefined()
      expect(call.options.env.GOOGLE_API_KEY).toBeUndefined()
      expect(call.options.cwd).toBe(join(call.root!, 'cwd'))
      // No separate renewal command: the official CLI handles the refresh itself.
      expect(call.args).not.toContain('acp')
    }
    // The seeded sandbox document converts the legacy alias without touching the source.
    expect(JSON.parse(calls[0].credential!)).toEqual({ ...original, auth_method: 'consumer' })
    expect(credentials.get(credentialPath)).toEqual(original)
    const wakeup = calls[1]
    expect(wakeup.args).toEqual([
      '-p', 'hi', '--model', 'gemini-4-argon', '--effort', 'low', '--disable-slash-commands',
      '--print-timeout', '30s'
    ])
    expect(tokenCache.getEntry).toHaveBeenCalledWith(expect.stringMatching(/^[a-f0-9]{64}$/))
    expect(tokenCache.set).toHaveBeenCalledWith(expect.stringMatching(/^[a-f0-9]{64}$/), expect.objectContaining({
      accessToken: 'rotated-access',
      refreshToken: 'fixture-refresh',
      expiry: '2030-06-01T00:00:00.000Z'
    }))
    await expect(stat(createdRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each([
    ['codex', 'codex'],
    ['antigravity', 'agy']
  ] as const)('reports cli_not_found for %s without touching the credential/process', async (provider, command) => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', `${provider}.json`)
    credentials.set(credentialPath, provider === 'codex'
      ? { tokens: { access_token: 'fixture' } }
      : { token: { access_token: 'fixture', expiry: FUTURE } })
    const overrides: Partial<WakeupExecutorDeps> = command === 'agy'
      ? { resolveAgyCli: vi.fn(async () => undefined) }
      : { resolveCli: vi.fn(async name => name === command ? undefined : join(bin, `${name}.exe`)) }
    const result = await createWakeupExecutor(deps(overrides))(request(provider, [credentialPath], 'gemini-5h'))
    expect(result).toEqual({ ok: false, reason: 'cli_not_found' })
    expect(calls).toHaveLength(0)
  })

  it('enforces a 30s-style hard timeout and still cleans the sandbox', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'codex.json')
    credentials.set(credentialPath, { tokens: { access_token: 'fixture' } })
    let createdRoot = ''
    behavior = call => { createdRoot = call.root! }
    const result = await createWakeupExecutor(deps({ timeoutMs: 10 }))(request('codex', [credentialPath]))
    expect(result).toEqual({ ok: false, reason: 'send_timeout' })
    await expect(stat(createdRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('reports models_timeout when the model-list stage consumes the deadline', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'antigravity-models-timeout.json')
    credentials.set(credentialPath, {
      auth_method: 'consumer',
      token: { access_token: 'fixture-access', refresh_token: 'fixture-refresh', expiry: FUTURE }
    })
    // The injected clock keeps `remaining()` fixed through real fs setup, and the fake deadline is
    // advanced only after the `models` child is actually observed. No wall-clock margin is used.
    let observedSpawn!: () => void
    const spawned = new Promise<void>(resolve => { observedSpawn = resolve })
    behavior = () => { observedSpawn() }
    const terminate = vi.fn(async (child: unknown) => { (child as FakeChild).finish(0) })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const running = createWakeupExecutor(deps({ timeoutMs: 50, terminate }))(
        request('antigravity', [credentialPath], 'gemini-5h')
      )
      await spawned
      await vi.advanceTimersByTimeAsync(60)
      const result = await running
      expect(result).toEqual({ ok: false, reason: 'models_timeout' })
      expect(calls.map(call => call.args[0])).toEqual(['models'])
      // The phase timeout closes the listing child and never reaches the message stage.
      expect(terminate).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports send_timeout when the message stage consumes the deadline', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'antigravity-send-timeout.json')
    credentials.set(credentialPath, {
      auth_method: 'consumer',
      token: { access_token: 'fixture-access', refresh_token: 'fixture-refresh', expiry: FUTURE }
    })
    let observedSend!: () => void
    const sendSpawned = new Promise<void>(resolve => { observedSend = resolve })
    behavior = (call, child) => {
      if (call.args[0] === 'models') {
        child.print(MODELS)
        child.finish(0)
        return
      }
      // The send command never returns; the listing already succeeded.
      observedSend()
    }
    const terminate = vi.fn(async (child: unknown) => { (child as FakeChild).finish(0) })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const running = createWakeupExecutor(deps({ timeoutMs: 50, terminate }))(
        request('antigravity', [credentialPath], 'gemini-5h')
      )
      await sendSpawned
      await vi.advanceTimersByTimeAsync(60)
      const result = await running
      expect(result).toEqual({ ok: false, reason: 'send_timeout', model: 'gemini-3.6-flash-low' })
      expect(calls.map(call => call.args[0])).toEqual(['models', '-p'])
      expect(terminate).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('maps recognized auth-exhaustion failures to auth_expired without persisting raw output', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'antigravity-auth.json')
    credentials.set(credentialPath, {
      auth_method: 'consumer',
      token: { access_token: 'fixture-access', refresh_token: 'fixture-refresh', expiry: FUTURE }
    })
    const result = await createWakeupExecutor(deps({
      resolveAgyCli: vi.fn(async () => { throw new Error('401 unauthorized: token expired sk-secretvalue') })
    }))(request('antigravity', [credentialPath], 'gemini-5h'))
    expect(result).toEqual({ ok: false, reason: 'auth_expired' })
    expect(JSON.stringify(result)).not.toContain('sk-secretvalue')
    expect(calls).toHaveLength(0)
  })

  it('reports an asynchronous child error as spawn_error and cleans the sandbox', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'codex.json')
    credentials.set(credentialPath, { tokens: { access_token: 'fixture' } })
    // The mock invokes behavior asynchronously after spawn returns, like Node on ENOENT.
    behavior = (_call, child) => {
      child.emit('error', Object.assign(new Error('spawn failed'), { code: 'ENOENT' }))
      child.finish(1)
    }
    const result = await createWakeupExecutor(deps())(request('codex', [credentialPath]))
    expect(result).toEqual({ ok: false, reason: 'spawn_error' })
    expect(calls).toHaveLength(1)
    await expect(stat(calls[0].root!)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('cleans the sandbox after a failed child process', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'codex.json')
    credentials.set(credentialPath, { tokens: { access_token: 'fixture' } })
    let createdRoot = ''
    behavior = (call, child) => {
      createdRoot = call.root!
      child.finish(1)
    }
    const result = await createWakeupExecutor(deps())(request('codex', [credentialPath]))
    expect(result).toEqual({ ok: false, reason: 'cli_error' })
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

  it('rejects an agy executable inside ~/.t3 before spawning it', async () => {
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
      const result = await createWakeupExecutor(deps({
        home,
        resolveAgyCli: vi.fn(async () => join(target, 'bin', 'agy.exe'))
      }))(request('antigravity', [credentialPath], 'gemini-5h'))
      expect(result).toEqual({ ok: false, reason: 'unsafe_path' })
      expect(calls).toHaveLength(0)
    } finally {
      await rm(home, { recursive: true, force: true })
      await rm(target, { recursive: true, force: true })
    }
  })

  it('reports send_timeout when terminate closes the child while termination is pending', async () => {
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
    expect(result).toEqual({ ok: false, reason: 'send_timeout' })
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
    expect(result).toEqual({ ok: true, model: 'gemini-3.6-flash-low' })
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

  it('reports an unknown auth method explicitly instead of credential_missing', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'antigravity-business.json')
    credentials.set(credentialPath, {
      auth_method: 'oauth-business',
      token: { access_token: 'fixture-access', refresh_token: 'fixture-refresh', expiry: FUTURE }
    })
    const result = await createWakeupExecutor(deps())(
      request('antigravity', [credentialPath], 'gemini-5h', false)
    )
    expect(result).toEqual({ ok: false, reason: 'unsupported_auth_method' })
    expect(calls).toHaveLength(0)
  })

  it('caches the first refresh token rotated from an access-only seed', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'antigravity-access-only.json')
    const original = {
      auth_method: 'consumer',
      token: { access_token: 'access-only-fixture' }
    }
    credentials.set(credentialPath, original)
    const tokenCache = {
      getEntry: vi.fn(async () => undefined),
      getValid: vi.fn(async () => undefined),
      set: vi.fn(async () => undefined),
      invalidate: vi.fn(async () => undefined)
    }
    behavior = (call, child) => {
      if (call.args[0] === 'models') {
        child.print(MODELS)
        child.finish(0)
        return
      }
      void writeFile(join(call.root!, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({
        auth_method: 'consumer',
        token: { access_token: 'rotated-access', refresh_token: 'rotated-refresh' }
      })).then(() => child.finish(0))
    }
    const result = await createWakeupExecutor(deps({ tokenCache }))(
      request('antigravity', [credentialPath], 'gemini-5h', false)
    )
    expect(result).toEqual({ ok: true, model: 'gemini-3.6-flash-low' })
    expect(tokenCache.set).toHaveBeenCalledWith(expect.stringMatching(/^[a-f0-9]{64}$/), {
      accessToken: 'rotated-access',
      refreshToken: 'rotated-refresh',
      updatedAt: Date.parse('2029-01-01T00:00:00.000Z')
    })
    // The shared key is the access-token fallback, so a later run can reuse the rotation.
    expect(tokenCache.getEntry).toHaveBeenCalledWith(expect.stringMatching(/^[a-f0-9]{64}$/))
  })

  it('holds an aborted agy sandbox past the old bound until the CLI confirms exit', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'antigravity-abort.json')
    credentials.set(credentialPath, {
      auth_method: 'consumer',
      token: { access_token: 'fixture-access', refresh_token: 'fixture-refresh', expiry: FUTURE }
    })
    const controller = new AbortController()
    let wakeupChild: FakeChild | undefined
    let root = ''
    let settled = false
    let ready!: () => void
    const spawned = new Promise<void>(resolve => { ready = resolve })
    behavior = (call, child) => {
      if (call.args[0] === 'models') {
        child.print(MODELS)
        child.finish(0)
        return
      }
      wakeupChild = child
      root = call.root!
      // The CLI stays alive until the test confirms an exit.
      ready()
    }
    const running = createWakeupExecutor(deps())({
      ...request('antigravity', [credentialPath], 'gemini-5h'),
      signal: controller.signal
    })
    void running.then(() => { settled = true })
    await spawned
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      controller.abort()
      // Past the previous 2s reap bound: no cleanup and no result while the PID is unconfirmed.
      vi.advanceTimersByTime(2500)
      await Promise.resolve()
      expect(settled).toBe(false)
      await expect(stat(root)).resolves.toBeDefined()
    } finally {
      vi.useRealTimers()
    }

    wakeupChild!.finish(0)
    expect(await running).toEqual({ ok: false, reason: 'cancelled', model: 'gemini-3.6-flash-low' })
    await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('observes a synchronous agy exit during terminate before cleaning', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'antigravity-sync.json')
    credentials.set(credentialPath, {
      auth_method: 'consumer',
      token: { access_token: 'fixture-access', refresh_token: 'fixture-refresh', expiry: FUTURE }
    })
    const controller = new AbortController()
    let root = ''
    behavior = (call, child) => {
      if (call.args[0] === 'models') {
        child.print(MODELS)
        child.finish(0)
        return
      }
      root = call.root!
    }
    // terminate closes the child synchronously: the reap observer must already be attached.
    const terminate = vi.fn(async (child: unknown) => { (child as FakeChild).finish(0) })
    const running = createWakeupExecutor(deps({ terminate }))({
      ...request('antigravity', [credentialPath], 'gemini-5h'),
      signal: controller.signal
    })
    await vi.waitFor(() => expect(root).not.toBe(''))
    controller.abort()
    expect(await running).toEqual({ ok: false, reason: 'cancelled', model: 'gemini-3.6-flash-low' })
    expect(terminate).toHaveBeenCalledOnce()
    await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
