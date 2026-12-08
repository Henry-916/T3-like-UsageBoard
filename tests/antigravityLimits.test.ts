import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcess, spawn } from 'node:child_process'
import { expect, it, vi } from 'vitest'
import {
  createAntigravityProbe, waitForAntigravityRenewals, type AntigravityProbeDeps
} from '../src/main/limits/probes/antigravity'
import { antigravityTokenKey, createAntigravityTokenCache } from '../src/main/limits/antigravityTokenCache'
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

it('reads the active account through native agy usage without a credential sandbox', async () => {
  const { calls, deps } = fixture((call, child) => {
    expect(call.executable).toBe('C:/fixture/agy.exe')
    expect(call.args).toEqual(['usage', '--json'])
    expect(call.options.cwd).toBeUndefined()
    expect(call.options.shell).toBe(false)
    expect(call.options.windowsHide).toBe(true)
    expect(call.options.stdio).toEqual(['ignore', 'pipe', 'pipe'])
    expect(call.options.env.GEMINI_HOME).toBeUndefined()
    expect(call.options.env.AGY_ACP_FORCE_FILE_STORAGE).toBeUndefined()
    expect(call.options.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('1')
    expect(call.options.env.GEMINI_API_KEY).toBeUndefined()
    expect(call.options.env.GOOGLE_API_KEY).toBeUndefined()
    child.stdout.write(usage([{
      id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly',
      remaining_fraction: 0.5004575252532959, reset_time: '2026-12-13T00:44:22Z'
    }], 'Gemini Models'))
    child.finish(0)
  })
  const reportEmail = vi.fn(async () => undefined)
  const saved = { GEMINI_API_KEY: process.env.GEMINI_API_KEY, GOOGLE_API_KEY: process.env.GOOGLE_API_KEY }
  process.env.GEMINI_API_KEY = 'host-fixture'
  process.env.GOOGLE_API_KEY = 'host-fixture'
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

it('runs an inactive account in an isolated sandbox and persists the rotated token', async () => {
  const tokenCache = createAntigravityTokenCache()
  const key = await antigravityTokenKey(TOKEN_PATH, 'source-refresh')
  let root = ''
  let sandboxToken: Record<string, unknown> | undefined
  const { deps } = fixture(async (call, child) => {
    root = dirname(call.options.cwd!)
    expect(call.args).toEqual(['usage', '--json'])
    expect(call.options.cwd).toBe(join(root, 'cwd'))
    expect(call.options.env.GEMINI_HOME).toBe(root)
    expect(call.options.env.AGY_ACP_FORCE_FILE_STORAGE).toBe('1')
    expect(call.options.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('1')
    expect(call.options.env.SSH_CONNECTION).toBe('127.0.0.1 0 127.0.0.1 0')
    expect(call.options.env.GEMINI_API_KEY).toBeUndefined()
    expect(JSON.parse(await readFile(join(root, 'antigravity-acp', 'settings.json'), 'utf8')))
      .toEqual({ auth: { type: 'oauth-personal' } })
    sandboxToken = JSON.parse(await readFile(join(root, 'antigravity-acp', 'antigravity-oauth-token'), 'utf8'))
    await writeFile(join(root, 'antigravity-acp', 'antigravity-oauth-token'), JSON.stringify({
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
    written = JSON.parse(await readFile(join(root, 'antigravity-acp', 'antigravity-oauth-token'), 'utf8'))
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

it('maps a missing CLI, unsupported credential and expired login to fixed reasons', async () => {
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

  const expired = fixture((_call, child) => {
    child.stderr.write('Please sign in to continue\n')
    child.finish(1)
  })
  expect(await createAntigravityProbe(expired.deps())({ ...account, current: true }, context()))
    .toEqual({ kind: 'failed', reason: 'expired' })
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
    child.stderr.write('sign-in required')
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
  await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('persists a rotation even when the caller aborts, then reports failure and cleans up', async () => {
  const tokenCache = createAntigravityTokenCache()
  const key = await antigravityTokenKey(TOKEN_PATH, 'source-refresh')
  const controller = new AbortController()
  let root = ''
  const { deps } = fixture(async (call, child) => {
    root = dirname(call.options.cwd!)
    await writeFile(join(root, 'antigravity-acp', 'antigravity-oauth-token'), JSON.stringify({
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
