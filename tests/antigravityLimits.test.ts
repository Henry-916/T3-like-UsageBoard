import { existsSync, statSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcess, spawn } from 'node:child_process'
import { expect, it, vi } from 'vitest'
import {
  createAntigravityProbe, retainedAntigravityScrubs, stopAntigravityScrubs,
  waitForAntigravityRenewals, type AntigravityProbeDeps
} from '../src/main/limits/probes/antigravity'
import { antigravityTokenKey, createAntigravityTokenCache } from '../src/main/limits/antigravityTokenCache'
import {
  removeAgyScratchRoot, unlinkAgyScratchToken, type AgyScratch
} from '../src/main/accounts/antigravityCli'
import type { LimitsProbeContext } from '../src/shared/limitsTypes'
import type { DiscoveredAccount } from '../src/shared/types'

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex')
const TOKEN_PATH = join('C:', 'fixture', 'antigravity-oauth-token')
const ACP_PATH = join('C:', 'fixture', 'acp_token.json')
const NOW = Date.parse('2026-12-07T00:00:00Z')

const account: DiscoveredAccount = {
  id: 'fake-ag', provider: 'antigravity', origin: 'native', enabled: true, displayName: 'Fake',
  credentialPaths: [ACP_PATH, TOKEN_PATH]
}

interface FakeChild extends EventEmitter {
  pid?: number
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  stdout: PassThrough
  stderr: PassThrough
  kill: ReturnType<typeof vi.fn>
  finish(code?: number): void
}

function fakeChild(): FakeChild {
  const child = new EventEmitter() as unknown as FakeChild
  child.pid = undefined
  child.exitCode = null
  child.signalCode = null
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.kill = vi.fn(() => {
    child.finish(0)
    return true
  })
  child.finish = (code = 0) => {
    if (child.exitCode !== null) return
    child.exitCode = code
    queueMicrotask(() => child.emit('close', code))
  }
  return child
}

interface SpawnCall {
  executable: string
  args: string[]
  options: { cwd?: string; env: NodeJS.ProcessEnv; shell?: boolean; windowsHide?: boolean; stdio?: unknown }
}

type Behavior = (call: SpawnCall, child: FakeChild) => void | Promise<void>

function fixture(behavior: Behavior) {
  const calls: SpawnCall[] = []
  const spawnMock = vi.fn(((executable: string, args: readonly string[], options: SpawnCall['options']) => {
    const call: SpawnCall = { executable, args: [...args], options }
    calls.push(call)
    const child = fakeChild()
    queueMicrotask(() => { void behavior(call, child) })
    return child as unknown as ChildProcess
  }) as unknown as typeof spawn)
  const deps = (overrides: Partial<AntigravityProbeDeps> = {}): AntigravityProbeDeps => ({
    resolveCli: async () => 'C:/fixture/agy.exe',
    spawn: spawnMock as unknown as typeof spawn,
    now: () => NOW,
    ...overrides
  })
  return { calls, deps }
}

function context(overrides: Partial<LimitsProbeContext> = {}): LimitsProbeContext {
  return {
    signal: new AbortController().signal,
    fetch: vi.fn<typeof globalThis.fetch>(),
    readCredential: async () => undefined,
    ...overrides
  }
}

const cliToken = {
  auth_method: 'consumer',
  extra: 'synthetic-extra',
  token: { access_token: 'source-access', refresh_token: 'source-refresh', expiry: '2026-12-08T00:00:00Z' }
}

const usage = (buckets: unknown[], groupName?: string) => JSON.stringify({
  status: 'SUCCESS',
  command: { name: 'usage', data: { groups: [{ ...(groupName ? { name: groupName } : {}), buckets }] } }
})

it('reads the active account through native agy usage in an isolated profile', async () => {
  let root = ''
  const { calls, deps } = fixture((call, child) => {
    root = dirname(call.options.cwd!)
    expect(call.executable).toBe('C:/fixture/agy.exe')
    expect(call.args).toEqual(['usage', '--json'])
    expect(call.options.cwd).toBe(join(root, 'cwd'))
    expect(call.options.shell).toBe(false)
    expect(call.options.windowsHide).toBe(true)
    expect(call.options.stdio).toEqual(['ignore', 'pipe', 'pipe'])
    // Native auth isolates the profile so no host MCP config is discovered...
    expect(call.options.env.GEMINI_HOME).toBe(root)
    expect(call.options.env.USERPROFILE).toBe(root)
    expect(call.options.env.HOME).toBe(root)
    expect(call.options.env.APPDATA).toBe(root)
    expect(call.options.env.LOCALAPPDATA).toBe(root)
    if (process.platform === 'win32' && /^[a-z]:[\\/]/i.test(root)) {
      expect(call.options.env.HOMEDRIVE).toBe(root.slice(0, 2))
      expect(call.options.env.HOMEPATH).toBe(root.slice(2))
    }
    // ...but the Windows session credential stays visible to CredReadW.
    expect(call.options.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
    expect(call.options.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined()
    expect(call.options.env.AGY_ACP_FORCE_FILE_STORAGE).toBeUndefined()
    expect(call.options.env.SSH_CONNECTION).toBeUndefined()
    expect(call.options.env.SSH_CLIENT).toBeUndefined()
    expect(call.options.env.GEMINI_API_KEY).toBeUndefined()
    expect(call.options.env.GOOGLE_API_KEY).toBeUndefined()
    child.stdout.write(usage([{
      id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly',
      remaining_fraction: 0.5004575252532959, reset_time: '2026-12-13T00:44:22Z'
    }], 'Gemini Models'))
    child.finish(0)
  })
  const reportEmail = vi.fn(async () => undefined)
  const saved = {
    GEMINI_API_KEY: process.env.GEMINI_API_KEY, GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
    SSH_CONNECTION: process.env.SSH_CONNECTION
  }
  process.env.GEMINI_API_KEY = 'host-fixture'
  process.env.GOOGLE_API_KEY = 'host-fixture'
  process.env.SSH_CONNECTION = '10.0.0.1 1000 10.0.0.2 22'
  try {
    const result = await createAntigravityProbe(deps())(
      { ...account, current: true }, context({ reportEmail })
    )
    expect(result).toEqual({
      kind: 'ok',
      fingerprint: sha256('antigravity-current'),
      windows: [{
        id: 'gemini-weekly', label: 'Gemini · Weekly', kind: 'weekly',
        usedPercent: (1 - 0.5004575252532959) * 100, windowDurationMins: 10080,
        resetsAt: '2026-12-13T00:44:22.000Z'
      }]
    })
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  expect(calls).toHaveLength(1)
  expect(reportEmail).not.toHaveBeenCalled()
  await waitForAntigravityRenewals()
  await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('marks the native sandbox with the unified marker when the active credential is unified', async () => {
  const stored = { token: { access_token: 'active-unified' }, unified: true }
  const seen: { unifiedFlag: boolean; legacyToken: boolean } = { unifiedFlag: false, legacyToken: false }
  const { calls, deps } = fixture((call, child) => {
    const root = dirname(call.options.cwd!)
    // The marker decides the slot for the CLI before it reads CredMan.
    seen.unifiedFlag = statSync(join(root, '.gemini', 'antigravity-unified-session')).isFile()
    seen.legacyToken = existsSync(join(root, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'))
    child.stdout.write(usage([{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.5 }]))
    child.finish(0)
  })
  const result = await createAntigravityProbe(deps())({
    ...account, currentCredential: Buffer.from(JSON.stringify(stored))
  }, context())
  expect(result.kind).toBe('ok')
  expect(seen).toEqual({ unifiedFlag: true, legacyToken: false })
  expect(calls).toHaveLength(1)
  await waitForAntigravityRenewals()
})

it('reports a locally decoded id_token email and tolerates a leading log line', async () => {
  const payload = Buffer.from(JSON.stringify({ email: 'Fixture@Example.COM' })).toString('base64url')
  const stored = { token: { access_token: 'active-access', id_token: `header.${payload}.signature` } }
  const { deps } = fixture((_call, child) => {
    child.stdout.write('booting agy\n')
    child.stdout.write(`${usage([{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.5 }])}\n`)
    child.finish(0)
  })
  const reportEmail = vi.fn(async () => undefined)
  const result = await createAntigravityProbe(deps())({
    ...account, currentCredential: Buffer.from(JSON.stringify(stored))
  }, context({ reportEmail }))
  expect(result.kind).toBe('ok')
  expect(reportEmail).toHaveBeenCalledWith('fixture@example.com')
})

it('runs an inactive account through the standard CLI token path and persists the rotation', async () => {
  const tokenCache = createAntigravityTokenCache()
  const key = await antigravityTokenKey(TOKEN_PATH, 'source-refresh')
  let root = ''
  let sandboxToken: Record<string, unknown> | undefined
  const { deps } = fixture(async (call, child) => {
    root = dirname(call.options.cwd!)
    const tokenPath = join(root, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
    expect(call.args).toEqual(['usage', '--json'])
    expect(call.options.cwd).toBe(join(root, 'cwd'))
    expect(call.options.env.GEMINI_HOME).toBe(root)
    expect(call.options.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1')
    expect(call.options.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
    // The standard CLI path no longer fakes an SSH session.
    expect(call.options.env.SSH_CONNECTION).toBeUndefined()
    expect(call.options.env.AGY_ACP_FORCE_FILE_STORAGE).toBeUndefined()
    expect(call.options.env.GEMINI_API_KEY).toBeUndefined()
    await expect(stat(join(root, 'antigravity-acp'))).rejects.toMatchObject({ code: 'ENOENT' })
    sandboxToken = JSON.parse(await readFile(tokenPath, 'utf8'))
    await writeFile(tokenPath, JSON.stringify({
      ...cliToken,
      token: { access_token: 'rotated-access', refresh_token: 'rotated-refresh', expiry: '2026-12-09T00:00:00Z' }
    }))
    child.stdout.write(usage([{ id: '3p-weekly', window: 'weekly', remaining_fraction: 0.25 }]))
    child.finish(0)
  })
  const readCredential = vi.fn(async (path: string): Promise<unknown> => {
    if (path === ACP_PATH) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    return path === TOKEN_PATH ? cliToken : undefined
  })
  const result = await createAntigravityProbe(deps({ tokenCache }))(account, context({ readCredential }))
  expect(result).toEqual({
    kind: 'ok',
    fingerprint: sha256('antigravity-cli\0source-refresh'),
    windows: [{
      id: '3p-weekly', label: 'Claude & GPT (shared) · Weekly', kind: 'weekly',
      usedPercent: 75, windowDurationMins: 10080
    }]
  })
  expect(readCredential.mock.calls).toEqual([[TOKEN_PATH]])
  expect(sandboxToken).toMatchObject({
    auth_method: 'consumer', extra: 'synthetic-extra',
    token: { access_token: 'source-access', refresh_token: 'source-refresh' }
  })
  expect(await tokenCache.getEntry(key)).toMatchObject({
    accessToken: 'rotated-access', refreshToken: 'rotated-refresh', expiry: '2026-12-09T00:00:00Z'
  })
  await waitForAntigravityRenewals()
  await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('merges a cached rotation into the sandbox token before probing', async () => {
  const tokenCache = createAntigravityTokenCache()
  const key = await antigravityTokenKey(TOKEN_PATH, 'source-refresh')
  await tokenCache.set(key, {
    accessToken: 'cached-access', refreshToken: 'cached-refresh',
    expiry: '2026-12-10T00:00:00Z', updatedAt: NOW
  })
  let written: Record<string, unknown> | undefined
  const { deps } = fixture(async (_call, child) => {
    const root = dirname(_call.options.cwd!)
    written = JSON.parse(await readFile(
      join(root, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8'
    ))
    child.stdout.write(usage([{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.5 }]))
    child.finish(0)
  })
  const result = await createAntigravityProbe(deps({ tokenCache }))(account,
    context({ readCredential: async () => cliToken }))
  expect(result.kind).toBe('ok')
  expect(written).toMatchObject({
    token: { access_token: 'cached-access', refresh_token: 'cached-refresh', expiry: '2026-12-10T00:00:00Z' }
  })
})

it('omits reset times for untouched and epoch buckets', async () => {
  const untouchedReset = new Date(NOW + 10080 * 60_000).toISOString()
  const { deps } = fixture((_call, child) => {
    child.stdout.write(usage([
      { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
      { id: 'gemini-argon-weekly', window: 'weekly', remaining_fraction: 1, reset_time: untouchedReset },
      { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.5, reset_time: '2026-12-13T00:44:22Z' }
    ]))
    child.finish(0)
  })
  const result = await createAntigravityProbe(deps())({ ...account, current: true }, context())
  expect(result.kind).toBe('ok')
  if (result.kind !== 'ok') return
  const byId = new Map(result.windows.map(window => [window.id, window]))
  expect(byId.get('gemini-weekly')).toEqual({
    id: 'gemini-weekly', label: 'Gemini · Weekly', kind: 'weekly', usedPercent: 0, windowDurationMins: 10080
  })
  expect(byId.get('gemini-argon-weekly')).not.toHaveProperty('resetsAt')
  expect(byId.get('3p-weekly')?.resetsAt).toBe('2026-12-13T00:44:22.000Z')
})

it('keeps a disabled 5-hour bucket only when its family weekly quota is spent', async () => {
  const { deps } = fixture((_call, child) => {
    child.stdout.write(usage([
      { id: 'gemini-5h', window: '5h', disabled: true, remaining_fraction: 0.25, reset_time: '2026-12-07T05:00:00Z' },
      { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0 },
      { id: '3p-5h', window: '5h', disabled: true, remaining_fraction: 0.5 },
      { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.5 }
    ]))
    child.finish(0)
  })
  const result = await createAntigravityProbe(deps())({ ...account, current: true }, context())
  expect(result.kind).toBe('ok')
  if (result.kind !== 'ok') return
  expect(result.windows.map(window => window.id)).toEqual(['gemini-weekly', '3p-weekly', 'gemini-5h'])
  expect(result.windows.find(window => window.id === 'gemini-5h')).toEqual({
    id: 'gemini-5h', label: 'Gemini · 5-hour', kind: 'session', usedPercent: 75,
    resetsAt: '2026-12-07T05:00:00.000Z', windowDurationMins: 300
  })
})

it('keeps a disabled 5-hour bucket without remaining_fraction when its family weekly quota is spent', async () => {
  const { deps } = fixture((_call, child) => {
    child.stdout.write(usage([
      { id: 'gemini-5h', window: '5h', disabled: true },
      { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0 }
    ]))
    child.finish(0)
  })
  const result = await createAntigravityProbe(deps())({ ...account, current: true }, context())
  expect(result.kind).toBe('ok')
  if (result.kind !== 'ok') return
  expect(result.windows.find(window => window.id === 'gemini-5h')).toEqual({
    id: 'gemini-5h', label: 'Gemini · 5-hour', kind: 'session', usedPercent: 0, windowDurationMins: 300
  })
})

it('maps a missing CLI and unsupported credential to fixed results without guessing a login state', async () => {
  const missing = fixture(() => undefined)
  expect(await createAntigravityProbe(missing.deps({ resolveCli: async () => undefined }))(
    { ...account, current: true }, context()
  )).toEqual({ kind: 'failed', reason: 'cli_missing' })
  expect(missing.calls).toHaveLength(0)

  const unsupported = fixture(() => undefined)
  expect(await createAntigravityProbe(unsupported.deps())(
    account, context({ readCredential: async () => 'bare-access-token' })
  )).toEqual({ kind: 'unsupported' })
  expect(unsupported.calls).toHaveLength(0)
})

it('reports a sign-in prompt as a non-expired failure and only a real OAuth rejection as expired', async () => {
  // SPEC 019 §2.1.2: a missing sandbox token must not read as "login expired".
  let root = ''
  const signIn = fixture((call, child) => {
    root = dirname(call.options.cwd!)
    child.stderr.write('Please sign in to continue\n')
    child.finish(1)
  })
  expect(await createAntigravityProbe(signIn.deps())(
    account, context({ readCredential: async () => cliToken })
  )).toEqual({ kind: 'failed' })
  await waitForAntigravityRenewals()
  await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' })

  const browser = fixture((_call, child) => {
    child.stderr.write('No browser is available here\nUnknown auth method\n')
    child.finish(1)
  })
  expect(await createAntigravityProbe(browser.deps())(
    account, context({ readCredential: async () => cliToken })
  )).toEqual({ kind: 'failed' })

  const revoked = fixture((_call, child) => {
    child.stderr.write('oauth token refresh rejected: invalid_grant\n')
    child.finish(1)
  })
  expect(await createAntigravityProbe(revoked.deps())({ ...account, current: true }, context()))
    .toEqual({ kind: 'failed', reason: 'expired' })
})

it('refuses to guess an unknown or missing auth_method without running the sandbox', async () => {
  for (const auth_method of ['oauth-business', undefined]) {
    const tokenCache = createAntigravityTokenCache()
    const { calls, deps } = fixture(() => undefined)
    const credential = auth_method === undefined
      ? { token: cliToken.token }
      : { ...cliToken, auth_method }
    // A configuration/format problem, not a login failure: the last quota stays visible (stale).
    expect(await createAntigravityProbe(deps({ tokenCache }))(
      account, context({ readCredential: async () => credential })
    )).toEqual({ kind: 'failed', reason: 'unsupported_auth_method' })
    expect(calls).toHaveLength(0)
  }
})

it('maps the legacy oauth-personal alias to consumer and passes gcp through', async () => {
  for (const [stored, expected] of [['oauth-personal', 'consumer'], ['consumer', 'consumer'], ['gcp', 'gcp']] as const) {
    let seeded: Record<string, unknown> | undefined
    const { deps } = fixture(async (call, child) => {
      const root = dirname(call.options.cwd!)
      seeded = JSON.parse(await readFile(
        join(root, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8'
      ))
      child.stdout.write(usage([{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.5 }]))
      child.finish(0)
    })
    const result = await createAntigravityProbe(deps())(account,
      context({ readCredential: async () => ({ ...cliToken, auth_method: stored }) }))
    expect(result.kind).toBe('ok')
    expect(seeded).toMatchObject({ auth_method: expected, extra: 'synthetic-extra' })
  }
})

it('invalidates a rejected sandbox credential and cleans the directory', async () => {
  const tokenCache = createAntigravityTokenCache()
  const key = await antigravityTokenKey(TOKEN_PATH, 'source-refresh')
  await tokenCache.set(key, {
    accessToken: 'cached-access', refreshToken: 'source-refresh',
    expiry: '2026-12-10T00:00:00Z', updatedAt: NOW
  })
  let root = ''
  const { deps } = fixture((call, child) => {
    root = dirname(call.options.cwd!)
    child.stdout.write('{"status":"ERROR","command":{"name":"usage","data":{"groups":[]}}}')
    child.stderr.write('refresh rejected: invalid_grant')
    child.finish(0)
  })
  expect(await createAntigravityProbe(deps({ tokenCache }))(
    account, context({
      readCredential: async () => ({
        ...cliToken, token: { ...cliToken.token, expiry: '2026-12-10T00:00:00Z' }
      })
    })
  )).toEqual({ kind: 'failed', reason: 'expired' })
  expect(await tokenCache.getEntry(key)).toBeUndefined()
  await waitForAntigravityRenewals()
  await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('keeps a rotation the failed run just wrote instead of invalidating it', async () => {
  const tokenCache = createAntigravityTokenCache()
  const key = await antigravityTokenKey(TOKEN_PATH, 'source-refresh')
  await tokenCache.set(key, {
    accessToken: 'cached-access', refreshToken: 'source-refresh',
    expiry: '2026-12-10T00:00:00Z', updatedAt: NOW
  })
  const { deps } = fixture(async (call, child) => {
    const root = dirname(call.options.cwd!)
    await writeFile(join(root, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({
      ...cliToken,
      token: { access_token: 'fresh-access', refresh_token: 'fresh-refresh', expiry: '2026-12-12T00:00:00Z' }
    }))
    // The CLI rotated the token, then the later step still reported a revocation.
    child.stderr.write('invalid_grant')
    child.finish(1)
  })
  expect(await createAntigravityProbe(deps({ tokenCache }))(
    account, context({ readCredential: async () => cliToken })
  )).toEqual({ kind: 'failed', reason: 'expired' })
  expect(await tokenCache.getEntry(key)).toMatchObject({
    accessToken: 'fresh-access', refreshToken: 'fresh-refresh'
  })
})

it('persists a rotation even when the caller aborts, then reports failure and cleans up', async () => {
  const tokenCache = createAntigravityTokenCache()
  const key = await antigravityTokenKey(TOKEN_PATH, 'source-refresh')
  const controller = new AbortController()
  let root = ''
  const { deps } = fixture(async (call, child) => {
    root = dirname(call.options.cwd!)
    await writeFile(join(root, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({
      ...cliToken,
      token: { access_token: 'aborted-access', refresh_token: 'aborted-refresh', expiry: '2026-12-11T00:00:00Z' }
    }))
    controller.abort()
    child.finish(0)
  })
  expect(await createAntigravityProbe(deps({ tokenCache }))(
    account, context({ signal: controller.signal, readCredential: async () => cliToken })
  )).toEqual({ kind: 'failed' })
  await waitForAntigravityRenewals()
  expect(await tokenCache.getEntry(key)).toMatchObject({
    accessToken: 'aborted-access', refreshToken: 'aborted-refresh'
  })
  await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('waits for running probes before reporting drained', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const { deps } = fixture(async (_call, child) => {
    await gate
    child.stdout.write(usage([{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.5 }]))
    child.finish(0)
  })
  const probe = createAntigravityProbe(deps())({ ...account, current: true }, context())
  let drained = false
  const drain = waitForAntigravityRenewals().then(() => { drained = true })
  await Promise.resolve()
  expect(drained).toBe(false)
  release()
  await drain
  expect(await probe).toMatchObject({ kind: 'ok' })
})

it('serializes probes for the same credential and cleans before draining', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let root = ''
  const { calls, deps } = fixture(async (call, child) => {
    root = dirname(call.options.cwd!)
    await gate
    child.stdout.write(usage([{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.5 }]))
    child.finish(0)
  })
  const probe = createAntigravityProbe(deps())(account, context({ readCredential: async () => cliToken }))
  await vi.waitFor(() => expect(calls).toHaveLength(1))

  // A second probe for the same credential waits instead of interleaving a rotation.
  const second = createAntigravityProbe(deps())(account, context({ readCredential: async () => cliToken }))
  await new Promise(resolve => setTimeout(resolve, 25))
  expect(calls).toHaveLength(1)

  release()
  expect(await probe).toMatchObject({ kind: 'ok' })
  expect(await second).toMatchObject({ kind: 'ok' })
  expect(calls).toHaveLength(2)
  await waitForAntigravityRenewals()
  await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('persists a rotated refresh token even when the CLI dropped the expiry', async () => {
  const tokenCache = createAntigravityTokenCache()
  const key = await antigravityTokenKey(TOKEN_PATH, 'source-refresh')
  const { deps } = fixture(async (call, child) => {
    const root = dirname(call.options.cwd!)
    await writeFile(join(root, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({
      ...cliToken,
      token: { access_token: 'no-expiry-access', refresh_token: 'no-expiry-refresh' }
    }))
    child.stdout.write(usage([{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.5 }]))
    child.finish(0)
  })
  expect(await createAntigravityProbe(deps({ tokenCache }))(
    account, context({ readCredential: async () => cliToken })
  )).toMatchObject({ kind: 'ok' })
  // The rotation is kept; the seed expiry is only a fallback, never a reason to drop it.
  expect(await tokenCache.getEntry(key)).toMatchObject({
    accessToken: 'no-expiry-access', refreshToken: 'no-expiry-refresh',
    expiry: cliToken.token.expiry
  })
})

it('caches the first refresh token rotated from an access-only seed and reuses it', async () => {
  const tokenCache = createAntigravityTokenCache()
  const accessOnly = {
    auth_method: 'consumer',
    token: { access_token: 'source-access' }
  }
  const key = await antigravityTokenKey(TOKEN_PATH, 'source-access')
  let probeCount = 0
  let secondSeed: Record<string, unknown> | undefined
  const { deps } = fixture(async (call, child) => {
    probeCount += 1
    const tokenPath = join(dirname(call.options.cwd!), '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
    if (probeCount === 1) {
      // The CLI turns the access-only seed into its first refresh token, without an expiry.
      await writeFile(tokenPath, JSON.stringify({
        auth_method: 'consumer',
        token: { access_token: 'rotated-access', refresh_token: 'rotated-refresh' }
      }))
    } else {
      secondSeed = JSON.parse(await readFile(tokenPath, 'utf8'))
    }
    child.stdout.write(usage([{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.5 }]))
    child.finish(0)
  })

  expect((await createAntigravityProbe(deps({ tokenCache }))(
    account, context({ readCredential: async () => accessOnly })
  )).kind).toBe('ok')
  // The cache key falls back to the access token, so the first refresh token is kept.
  const cached = await tokenCache.getEntry(key)
  expect(cached).toMatchObject({ accessToken: 'rotated-access', refreshToken: 'rotated-refresh' })
  expect(cached).not.toHaveProperty('expiry')

  expect((await createAntigravityProbe(deps({ tokenCache }))(
    account, context({ readCredential: async () => accessOnly })
  )).kind).toBe('ok')
  expect(secondSeed?.token).toMatchObject({
    access_token: 'rotated-access', refresh_token: 'rotated-refresh'
  })
  expect(probeCount).toBe(2)
})

it('reuses a cached rotation that carries no expiry', async () => {
  const tokenCache = createAntigravityTokenCache()
  const key = await antigravityTokenKey(TOKEN_PATH, 'source-refresh')
  await tokenCache.set(key, {
    accessToken: 'cached-access-no-expiry', refreshToken: 'source-refresh', updatedAt: NOW
  })
  let seeded: Record<string, unknown> | undefined
  const { deps } = fixture(async (call, child) => {
    const tokenPath = join(dirname(call.options.cwd!), '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
    seeded = JSON.parse(await readFile(tokenPath, 'utf8'))
    child.stdout.write(usage([{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.5 }]))
    child.finish(0)
  })
  expect((await createAntigravityProbe(deps({ tokenCache }))(
    account, context({ readCredential: async () => cliToken })
  )).kind).toBe('ok')
  expect(seeded?.token).toMatchObject({ access_token: 'cached-access-no-expiry' })
})

it('omits an unparsable rotated expiry but keeps the usable tokens', async () => {
  const tokenCache = createAntigravityTokenCache()
  const key = await antigravityTokenKey(TOKEN_PATH, 'source-refresh')
  const { deps } = fixture(async (call, child) => {
    const tokenPath = join(dirname(call.options.cwd!), '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
    await writeFile(tokenPath, JSON.stringify({
      auth_method: 'consumer',
      token: { access_token: 'bad-expiry-access', refresh_token: 'bad-expiry-refresh', expiry: 'not-a-date' }
    }))
    child.stdout.write(usage([{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.5 }]))
    child.finish(0)
  })
  expect((await createAntigravityProbe(deps({ tokenCache }))(
    account, context({ readCredential: async () => cliToken })
  )).kind).toBe('ok')
  // The seed expiry is valid, so it is the documented fallback; the tokens are never discarded.
  expect(await tokenCache.getEntry(key)).toMatchObject({
    accessToken: 'bad-expiry-access', refreshToken: 'bad-expiry-refresh',
    expiry: cliToken.token.expiry
  })
})

it('cleans the sandbox even when persisting the rotation throws', async () => {
  let root = ''
  const tokenCache = {
    getEntry: vi.fn(async () => undefined),
    getValid: vi.fn(async () => undefined),
    set: vi.fn(async () => { throw new Error('cache write failed') }),
    invalidate: vi.fn(async () => undefined)
  }
  const { deps } = fixture(async (call, child) => {
    root = dirname(call.options.cwd!)
    await writeFile(join(root, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({
      ...cliToken,
      token: { access_token: 'rotated-access', refresh_token: 'rotated-refresh', expiry: '2026-12-09T00:00:00Z' }
    }))
    child.stdout.write(usage([{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.5 }]))
    child.finish(0)
  })
  // A cache failure is not a quota result change; the probe still reports what the CLI printed.
  expect((await createAntigravityProbe(deps({ tokenCache }))(
    account, context({ readCredential: async () => cliToken })
  )).kind).toBe('ok')
  expect(tokenCache.set).toHaveBeenCalled()
  await waitForAntigravityRenewals()
  await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('holds the slot and the token past the confirmation bound until the aborted CLI exits', async () => {
  const tokenCache = createAntigravityTokenCache()
  const key = await antigravityTokenKey(TOKEN_PATH, 'source-refresh')
  const controller = new AbortController()
  let root = ''
  let childRef: FakeChild | undefined
  let settled = false
  let ready!: () => void
  const seeded = new Promise<void>(resolve => { ready = resolve })
  const { deps } = fixture(async (call, child) => {
    childRef = child
    // Only an explicit close may confirm the exit; a kill alone must not release the probe.
    child.kill = vi.fn(() => true)
    root = dirname(call.options.cwd!)
    await writeFile(join(root, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({
      ...cliToken,
      token: { access_token: 'late-access', refresh_token: 'source-refresh', expiry: '2026-12-09T00:00:00Z' }
    }))
    ready()
  })
  const probe = createAntigravityProbe(deps({ tokenCache }))(
    account, context({ signal: controller.signal, readCredential: async () => cliToken })
  )
  void probe.then(() => { settled = true })
  await seeded
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    controller.abort()
    // Advance past both the 1.5s retry and the 5s confirmation bound: the OS has not confirmed
    // the exit, so nothing physical may be released, read or unlinked.
    vi.advanceTimersByTime(6000)
    await Promise.resolve()
    expect(settled).toBe(false)
    // Initial stop plus one bounded retry; the confirmation timer never releases on its own.
    expect(childRef!.kill).toHaveBeenCalledTimes(2)
    expect(await tokenCache.getEntry(key)).toBeUndefined()
    await expect(stat(root)).resolves.toBeDefined()
  } finally {
    vi.useRealTimers()
  }

  childRef!.finish(0)
  expect(await probe).toEqual({ kind: 'failed' })
  expect(await tokenCache.getEntry(key)).toMatchObject({
    accessToken: 'late-access', refreshToken: 'source-refresh'
  })
  await waitForAntigravityRenewals()
  await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('releases the probe once the plaintext token is gone and finishes the empty-tree removal outside the slot', async () => {
  let root = ''
  let scratchRef: AgyScratch | undefined
  let releaseRoot!: () => void
  const rootGate = new Promise<void>(resolve => { releaseRoot = resolve })
  let removeStarted!: () => void
  const removing = new Promise<void>(resolve => { removeStarted = resolve })
  const unlink = vi.fn(unlinkAgyScratchToken)
  const removeRoot = vi.fn(async (scratch: AgyScratch) => {
    scratchRef = scratch
    removeStarted()
    await rootGate
    return removeAgyScratchRoot(scratch)
  })
  const { deps } = fixture((call, child) => {
    root = dirname(call.options.cwd!)
    child.stdout.write(usage([{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.5 }]))
    child.finish(0)
  })
  const probe = createAntigravityProbe(deps({
    unlinkScratchToken: unlink, removeScratchRoot: removeRoot
  }))(account, context({ readCredential: async () => cliToken }))
  await removing
  // The result and its slot are free while the now-empty tree is still being reclaimed.
  expect(await probe).toMatchObject({ kind: 'ok' })
  expect(unlink).toHaveBeenCalledTimes(1)
  expect(scratchRef?.tokenPath).toBeDefined()
  await expect(stat(scratchRef!.tokenPath!)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(stat(root)).resolves.toBeDefined()
  releaseRoot()
  await waitForAntigravityRenewals()
  await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('keeps the full scrub inside the slot when the plaintext token cannot be unlinked', async () => {
  let root = ''
  let releaseRoot!: () => void
  const rootGate = new Promise<void>(resolve => { releaseRoot = resolve })
  // The first unlink fails (locked file); the confirmation after the in-slot scrub succeeds.
  const unlink = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true)
  const removeRoot = vi.fn(async (scratch: AgyScratch) => {
    await rootGate
    return removeAgyScratchRoot(scratch)
  })
  const { deps } = fixture((call, child) => {
    root = dirname(call.options.cwd!)
    child.stdout.write(usage([{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.5 }]))
    child.finish(0)
  })
  const probe = createAntigravityProbe(deps({
    unlinkScratchToken: unlink, removeScratchRoot: removeRoot
  }))(account, context({ readCredential: async () => cliToken }))
  let settled = false
  void probe.then(() => { settled = true })
  await vi.waitFor(() => expect(removeRoot).toHaveBeenCalledTimes(1))
  await new Promise(resolve => setTimeout(resolve, 20))
  // The token is still on disk, so the probe (and its slot) must not report completion.
  expect(settled).toBe(false)
  expect(unlink).toHaveBeenCalledTimes(1)
  releaseRoot()
  expect(await probe).toMatchObject({ kind: 'ok' })
  // Plaintext removal was confirmed only after the in-slot scrub finished.
  expect(unlink).toHaveBeenCalledTimes(2)
  await waitForAntigravityRenewals()
  await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('fails the probe when plaintext removal cannot be confirmed after the bounded scrub', async () => {
  let root = ''
  const unlink = vi.fn(async () => false)
  const removeRoot = vi.fn(async () => false)
  const { deps } = fixture((call, child) => {
    root = dirname(call.options.cwd!)
    child.stdout.write(usage([{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.5 }]))
    child.finish(0)
  })
  try {
    // The CLI reported a valid reading, but the sandbox token could not be removed: fail closed.
    expect(await createAntigravityProbe(deps({ unlinkScratchToken: unlink, removeScratchRoot: removeRoot }))(
      account, context({ readCredential: async () => cliToken })
    )).toEqual({ kind: 'failed' })
    expect(unlink).toHaveBeenCalledTimes(2)
    expect(removeRoot).toHaveBeenCalledTimes(1)
    // Without a scheduler lease (direct probe call) no retry loop is left behind.
    expect(retainedAntigravityScrubs()).toBe(0)
    // The leftover sandbox is real; the probe must not pretend the scrub succeeded.
    await expect(stat(join(root, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'))).resolves.toBeDefined()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('leases the slot for a failed scrub and releases it only when a later retry succeeds', async () => {
  let root = ''
  let releaseRetry!: () => void
  const retryGate = new Promise<boolean>(resolve => { releaseRetry = () => resolve(true) })
  // Initial unlink and its confirmation fail; the first retained retry is held until released.
  const unlink = vi.fn()
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(false)
    .mockImplementation(() => retryGate)
  const removeRoot = vi.fn(async () => false)
  const retentions: Promise<unknown>[] = []
  const { deps } = fixture((call, child) => {
    root = dirname(call.options.cwd!)
    child.stdout.write(usage([{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.5 }]))
    child.finish(0)
  })
  try {
    const probe = createAntigravityProbe(deps({
      unlinkScratchToken: unlink, removeScratchRoot: removeRoot, scrubRetryDelayMs: 1
    }))(account, context({
      readCredential: async () => cliToken,
      retainSlot: cleanup => { retentions.push(cleanup) }
    }))
    // The caller settles failed at once; the retained scrub is what keeps the slot alive.
    expect(await probe).toEqual({ kind: 'failed' })
    expect(retentions).toHaveLength(1)
    expect(retainedAntigravityScrubs()).toBe(1)
    releaseRetry()
    await retentions[0]
    await vi.waitFor(() => expect(retainedAntigravityScrubs()).toBe(0))
    // The retry confirmed the plaintext is gone, so the lease can end.
    expect(unlink).toHaveBeenCalledTimes(3)
  } finally {
    if (root) await rm(root, { recursive: true, force: true })
  }
})

// Must stay last: it aborts the module-wide retry controller, exactly as app quit does.
it('gives up on an unconfirmed scrub at shutdown after one bounded attempt', async () => {
  let root = ''
  const unlink = vi.fn(async () => false)
  const removeRoot = vi.fn(async () => false)
  const retentions: Promise<unknown>[] = []
  const { deps } = fixture((call, child) => {
    root = dirname(call.options.cwd!)
    child.stdout.write(usage([{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.5 }]))
    child.finish(0)
  })
  try {
    const probe = createAntigravityProbe(deps({
      unlinkScratchToken: unlink, removeScratchRoot: removeRoot, scrubRetryDelayMs: 60_000
    }))(account, context({
      readCredential: async () => cliToken,
      retainSlot: cleanup => { retentions.push(cleanup) }
    }))
    expect(await probe).toEqual({ kind: 'failed' })
    expect(retentions).toHaveLength(1)
    expect(retainedAntigravityScrubs()).toBe(1)
    // Shutdown must not wait out the 60s retry cycle: one final bounded attempt, then release.
    await stopAntigravityScrubs()
    expect(retainedAntigravityScrubs()).toBe(0)
    expect(unlink.mock.calls.length).toBeGreaterThanOrEqual(3)
  } finally {
    if (root) await rm(root, { recursive: true, force: true })
  }
})
