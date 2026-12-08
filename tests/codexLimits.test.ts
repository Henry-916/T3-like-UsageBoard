import { EventEmitter } from 'node:events'
import { writeFileSync } from 'node:fs'
import { access } from 'node:fs/promises'
import { PassThrough, Writable } from 'node:stream'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { codexPlanLabel, probeCodex } from '../src/main/limits/probes/codex'
import type { LimitsProbeContext } from '../src/shared/limitsTypes'
import type { DiscoveredAccount } from '../src/shared/types'

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(), realpath: vi.fn(), stat: vi.fn(), resolveCli: vi.fn()
}))
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }))
vi.mock('../src/main/limits/probes/cli', async importActual => ({
  ...await importActual<typeof import('../src/main/limits/probes/cli')>(),
  resolveCli: mocks.resolveCli, resolveProbeCli: mocks.resolveCli
}))
vi.mock('node:fs/promises', async importActual => ({
  ...await importActual<typeof import('node:fs/promises')>(),
  realpath: mocks.realpath, stat: mocks.stat
}))

const APP_SERVER = ['-c', 'features.plugins=false', '-c', 'cli_auth_credentials_store="file"', 'app-server']
const home = join(process.cwd(), 'fake-codex')
const credentialPath = join(home, 'auth.json')
const fakeCredential = { tokens: { access_token: 'fake-codex-token', account_id: 'fake-account' } }

function account(overrides: Partial<DiscoveredAccount> = {}): DiscoveredAccount {
  return { id: 'codex', provider: 'codex', origin: 'native', displayName: 'Codex', enabled: true,
    dataDir: home, credentialPaths: [credentialPath], ...overrides }
}

function requestContext(credential: unknown = fakeCredential) {
  return {
    signal: new AbortController().signal,
    readCredential: vi.fn<LimitsProbeContext['readCredential']>().mockResolvedValue(credential),
    fetch: vi.fn<LimitsProbeContext['fetch']>(),
    updateCredential: vi.fn<NonNullable<LimitsProbeContext['updateCredential']>>().mockResolvedValue(true)
  }
}

type Peer = (request: Record<string, unknown>, send: (reply: object) => void, env: NodeJS.ProcessEnv) => void

function fakePeer(onFrame: Peer) {
  const stdout = new PassThrough()
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stdin: new Writable({
      write(chunk, _encoding, callback) {
        const spawnOptions = mocks.spawn.mock.calls.at(-1)?.[2] as { env?: NodeJS.ProcessEnv } | undefined
        onFrame(JSON.parse(chunk.toString()), reply => queueMicrotask(() => stdout.write(`${JSON.stringify(reply)}\n`)),
          spawnOptions?.env ?? {})
        callback()
      }
    }),
    kill: vi.fn(() => { queueMicrotask(() => child.emit('close')); return true })
  })
  // app-server exits by itself once the probe closes stdin, as the real one does after flushing.
  child.stdin.on('finish', () => queueMicrotask(() => child.emit('close')))
  mocks.spawn.mockReturnValue(child)
  return child
}

const limitsReply = {
  accountId: 'fake-account',
  rateLimitsByLimitId: { codex: {
    planType: 'plus',
    primary: { usedPercent: 32, resetsAt: 1_900_000_000, windowDurationMins: 300 },
    secondary: { usedPercent: 140, windowDurationMins: 10_080 },
    individualLimit: { remainingPercent: 40, resetsAt: 1_900_000_000 }
  } },
  rateLimitResetCredits: { credits: [
    { id: 'later', resetType: 'codexRateLimits', status: 'available', expiresAt: 32_473_353_600 },
    { id: 'expired', resetType: 'codexRateLimits', status: 'available', expiresAt: 1 },
    { id: 'first', resetType: 'codexRateLimits', status: 'available', expiresAt: 1_900_000_000 },
    { id: 'used', resetType: 'codexRateLimits', status: 'redeemed', expiresAt: 32_473_353_600 }
  ] }
}

/** Answers initialize and the rate limit request with the same canned reading. */
function readingPeer(replies: { init?: object; limits?: object } = {}): Peer {
  return (request, send) => {
    if (request.id === 1) send({ id: 1, result: replies.init ?? { userAgent: 'fake' } })
    if (request.id === 2) send({ id: 2, result: replies.limits ?? limitsReply })
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.realpath.mockImplementation(async (path: string) => path)
  mocks.stat.mockResolvedValue({ isDirectory: () => true })
  mocks.resolveCli.mockResolvedValue(join(process.cwd(), 'fixture-codex.exe'))
})

describe('Codex usage probe', () => {
  it.each([
    ['free', 'Free'], ['go', 'Go'], ['plus', 'Plus'], ['pro', 'Pro 200'], ['prolite', 'Pro 100'],
    ['promax', 'Pro 500'], ['self_serve_business_prolite', 'Business Premium'], ['team', 'Business'],
    ['self_serve_business_usage_based', 'Business'], ['business', 'Business'], ['ent26', 'Enterprise'],
    ['enterprise_cbp_automation', 'Enterprise'], ['enterprise_cbp_usage_based', 'Enterprise'],
    ['enterprise', 'Enterprise'], ['edu', 'Edu'], ['edu_plus', 'Edu'], ['edu_pro', 'Edu']
  ])('maps plan %s', (id, name) => {
    expect(codexPlanLabel(id)).toBe(`ChatGPT ${name} Subscription`)
  })

  it('handles unknown, new and missing plan types', () => {
    expect(codexPlanLabel('unknown')).toBe('ChatGPT Subscription')
    expect(codexPlanLabel('new_plan')).toBe('new_plan')
    expect(codexPlanLabel(undefined)).toBeUndefined()
  })

  it('reads the app-server windows and counts only available unexpired reset credits', async () => {
    const ctx = requestContext()
    const methods: unknown[] = []
    const peer = readingPeer()
    fakePeer((request, send, env) => { methods.push(request.method); peer(request, send, env) })
    expect(await probeCodex(account(), ctx)).toMatchObject({ kind: 'ok', plan: 'ChatGPT Plus Subscription',
      resetCredits: 2, nextResetCreditId: 'first', resetCreditsExpiresAt: '2030-03-17T17:46:40.000Z',
      fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/), windows: [
        { id: 'primary', kind: 'session', label: '5-Hour', windowDurationMins: 300, usedPercent: 32,
          resetsAt: '2030-03-17T17:46:40.000Z' },
        { id: 'secondary', kind: 'weekly', label: 'Weekly', windowDurationMins: 10080, usedPercent: 100 },
        { id: 'individual', kind: 'monthly', label: 'Monthly credit limit', usedPercent: 60,
          resetsAt: '2030-03-17T17:46:40.000Z' }
      ] })
    expect(methods).toEqual(['initialize', 'initialized', 'account/rateLimits/read'])
    expect(ctx.fetch).not.toHaveBeenCalled()
    const [executable, args, options] = mocks.spawn.mock.calls[0]
    expect(executable).toEqual(expect.any(String))
    expect(args).toEqual(APP_SERVER)
    expect(options).toMatchObject({ shell: false,
      env: expect.objectContaining({ CODEX_HOME: expect.stringContaining('usage-codex-sandbox-') }) })
    // The CLI runs inside the sandbox it was seeded from, so a flushed auth.json lands there.
    expect(options.cwd).toBe(options.env.CODEX_HOME)
    expect(ctx.updateCredential).not.toHaveBeenCalled()
  })

  it.each<[string, DiscoveredAccount]>([
    ['a native auth.json', account()],
    ['a profiles path without a data dir', account({ dataDir: undefined,
      credentialPaths: [join(process.cwd(), 'profiles', 'codex', 'auth.json')] })],
    ['a manual directory', account({ id: 'manual-fixture', origin: 'manual' })],
    ['an encrypted snapshot without a data dir', account({ dataDir: undefined, credentialPaths: undefined,
      currentCredential: Buffer.from(JSON.stringify(fakeCredential)) })]
  ])('probes %s inside an isolated CODEX_HOME', async (_shape, target) => {
    const ctx = requestContext()
    let sandbox = ''
    const peer = readingPeer()
    fakePeer((request, send, env) => { sandbox ||= String(env.CODEX_HOME); peer(request, send, env) })
    const result = await probeCodex(target, ctx)
    expect(result.kind).toBe('ok')
    expect(result.kind === 'ok' ? result.windows[0] : undefined)
      .toMatchObject({ id: 'primary', usedPercent: 32, kind: 'session' })
    expect(ctx.readCredential).toHaveBeenCalledTimes(target.credentialPaths?.length ?? 0)
    expect(sandbox).toContain('usage-codex-sandbox-')
    await expect(access(sandbox)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('falls back to the account home for an OS-keyring login', async () => {
    const ctx = requestContext({})
    fakePeer(readingPeer())
    const result = await probeCodex(account(), ctx)
    expect(result.kind).toBe('ok')
    expect(result.kind === 'ok' ? result.windows[0] : undefined)
      .toMatchObject({ id: 'primary', usedPercent: 32 })
    expect(ctx.readCredential).toHaveBeenCalled()
    // A keyring login keeps its own credential store: plugins off, no forced file store.
    expect(mocks.spawn).toHaveBeenCalledWith(expect.any(String), ['-c', 'features.plugins=false', 'app-server'],
      expect.objectContaining({ env: expect.objectContaining({ CODEX_HOME: home }) }))
  })

  it('does not run the CLI for API-key-only accounts or without a usable home', async () => {
    expect(await probeCodex(account(), requestContext({ OPENAI_API_KEY: 'sk-fixture' })))
      .toEqual({ kind: 'unsupported' })
    const manual = { ...requestContext({}), manualApiKey: 'sk-fixture' }
    expect(await probeCodex(account(), manual)).toEqual({ kind: 'unsupported' })
    const keyringOnly = account({ dataDir: undefined, credentialPaths: [] })
    expect(await probeCodex(keyringOnly, requestContext({}))).toEqual({ kind: 'unsupported' })
    expect(mocks.spawn).not.toHaveBeenCalled()
  })

  it('reports missing or unreadable subscriptions distinctly', async () => {
    const ctx = requestContext()
    fakePeer(readingPeer({ limits: {} }))
    expect(await probeCodex(account(), ctx)).toEqual({ kind: 'failed' })

    fakePeer(readingPeer({ limits: { rateLimits: { limitId: 'other', primary: { usedPercent: 3 } } } }))
    expect(await probeCodex(account(), ctx)).toEqual({ kind: 'failed' })

    fakePeer(readingPeer({ limits: { rateLimits: { limitId: 'other', primary: { usedPercent: 3 } } } }))
    expect(await probeCodex(account(), requestContext({}))).toEqual({ kind: 'unsupported' })
  })

  it('needs the Codex CLI but only calls it for an OAuth account', async () => {
    mocks.resolveCli.mockResolvedValue(undefined)
    expect(await probeCodex(account(), requestContext())).toEqual({ kind: 'failed' })
    expect(await probeCodex(account(), requestContext({}))).toEqual({ kind: 'unsupported' })
    expect(mocks.spawn).not.toHaveBeenCalled()
  })

  it('CAS-writes a rotated sandbox credential back through the context', async () => {
    const ctx = requestContext()
    const rotated = JSON.stringify({ ...fakeCredential,
      tokens: { ...fakeCredential.tokens, access_token: 'rotated' } })
    fakePeer((request, send, env) => {
      if (request.id === 1) send({ id: 1, result: {} })
      if (request.id === 2) {
        writeFileSync(join(String(env.CODEX_HOME), 'auth.json'), rotated)
        send({ id: 2, result: limitsReply })
      }
    })
    expect(await probeCodex(account(), ctx)).toMatchObject({ kind: 'ok' })
    expect(ctx.updateCredential).toHaveBeenCalledWith(credentialPath, JSON.stringify(fakeCredential), rotated)
  })

  it('aborts and closes a pending CLI request', async () => {
    const controller = new AbortController()
    const ctx = { ...requestContext(), signal: controller.signal }
    const child = fakePeer(() => queueMicrotask(() => controller.abort()))
    expect(await probeCodex(account(), ctx)).toEqual({ kind: 'failed' })
    expect(child.kill).toHaveBeenCalledOnce()
  })

  it('does not launch the CLI for an account pointing into ~/.t3', async () => {
    const ctx = requestContext()
    mocks.realpath.mockImplementation(async (path: string) => path === home
      ? join(homedir(), '.t3', 'userdata', 'codex') : path)
    expect(await probeCodex(account({ origin: 'manual' }), ctx)).toEqual({ kind: 'unsupported' })
    expect(mocks.spawn).not.toHaveBeenCalled()
  })
})
