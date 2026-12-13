import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import {
  createWakeupExecutor, type WakeupExecutorDeps, type WakeupRequest
} from '../src/main/automation/wakeup'
import type { DiscoveredAccount } from '../src/shared/types'

vi.mock('node:child_process', () => ({ spawn: vi.fn() }))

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

function account(paths: string[]): DiscoveredAccount {
  return {
    id: 'codex-fixture',
    provider: 'codex',
    displayName: 'fixture@example.com',
    dataDir: join(tmpdir(), 'wakeup-fixture-data'),
    credentialPaths: paths,
    origin: 'native',
    enabled: true
  }
}

function request(paths: string[], signal?: AbortSignal): WakeupRequest {
  return { provider: 'codex', account: account(paths), ...(signal ? { signal } : {}) }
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
      terminate: vi.fn(async () => undefined),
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

    const result = await createWakeupExecutor(deps())(request([credentialPath]))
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
      request([credentialPath])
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
      request([credentialPath])
    )
    expect(result).toEqual({ ok: true })
    expect(updateCredential).not.toHaveBeenCalled()
  })

  it('reports cli_not_found without touching the credential/process', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'codex-missing.json')
    credentials.set(credentialPath, { tokens: { access_token: 'fixture' } })
    const result = await createWakeupExecutor(deps({ resolveCli: vi.fn(async () => undefined) }))(
      request([credentialPath])
    )
    expect(result).toEqual({ ok: false, reason: 'cli_not_found' })
    expect(calls).toHaveLength(0)
  })

  it('enforces a 30s-style hard timeout and still cleans the sandbox', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'codex.json')
    credentials.set(credentialPath, { tokens: { access_token: 'fixture' } })
    let createdRoot = ''
    behavior = call => { createdRoot = call.root! }
    const result = await createWakeupExecutor(deps({ timeoutMs: 10 }))(request([credentialPath]))
    expect(result).toEqual({ ok: false, reason: 'send_timeout' })
    await expect(stat(createdRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('reports an asynchronous child error as spawn_error and cleans the sandbox', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'codex.json')
    credentials.set(credentialPath, { tokens: { access_token: 'fixture' } })
    // The mock invokes behavior asynchronously after spawn returns, like Node on ENOENT.
    behavior = (_call, child) => {
      child.emit('error', Object.assign(new Error('spawn failed'), { code: 'ENOENT' }))
      child.finish(1)
    }
    const result = await createWakeupExecutor(deps())(request([credentialPath]))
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
    const result = await createWakeupExecutor(deps())(request([credentialPath]))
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
      ...request([credentialPath]),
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
      request([protectedCredential])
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
        request([credentialPath])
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
      }))(request([credentialPath]))
      expect(result).toEqual({ ok: false, reason: 'unsafe_path' })
      expect(calls).toHaveLength(0)
    } finally {
      await rm(home, { recursive: true, force: true })
      await rm(target, { recursive: true, force: true })
    }
  })

  it('reports send_timeout when terminate closes the child while termination is pending', async () => {
    // Fake timers make the timeout independent of machine load: the deadline only advances after
    // the child has really spawned, so a slow filesystem guard can never answer `send_timeout`.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'codex.json')
      credentials.set(credentialPath, { tokens: { access_token: 'fixture' } })
      const terminate = vi.fn(async (child: unknown) => {
        const fake = child as FakeChild
        fake.finish(0)
        await new Promise<void>(resolve => setTimeout(resolve, 5))
      })
      let spawned!: () => void
      const spawnSeen = new Promise<void>(resolve => { spawned = resolve })
      behavior = () => { spawned() } // close never arrives on its own
      const pending = createWakeupExecutor(deps({ timeoutMs: 500, terminate }))(
        request([credentialPath])
      )
      await spawnSeen
      // Fire the 500 ms deadline, then let the pending termination (5 ms) settle.
      await vi.advanceTimersByTimeAsync(500)
      await vi.advanceTimersByTimeAsync(10)
      const result = await pending
      expect(result).toEqual({ ok: false, reason: 'send_timeout' })
      expect(terminate).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses a temp root inside a protected directory before touching it', async () => {
    const credentialPath = join(tmpdir(), 'wakeup-fixture-credentials', 'codex.json')
    credentials.set(credentialPath, { tokens: { access_token: 'fixture' } })
    const protectedRoot = join(fakeHome, '.t3')
    const result = await createWakeupExecutor(deps({ tempRoot: protectedRoot }))(
      request([credentialPath])
    )
    expect(result).toEqual({ ok: false, reason: 'unsafe_path' })
    expect(calls).toHaveLength(0)
    await expect(stat(protectedRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
