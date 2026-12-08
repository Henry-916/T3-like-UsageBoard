import { homedir } from 'node:os'
import { join } from 'node:path'
import { access, readFile, writeFile } from 'node:fs/promises'
import { beforeEach, expect, it, vi } from 'vitest'
import { createCodexResetCreditConsumer } from '../src/main/limits/codexResetCredit'
import type { ConsumeResetCreditOutcome, LimitsProbeContext } from '../src/shared/limitsTypes'
import type { DiscoveredAccount } from '../src/shared/types'

const mocks = vi.hoisted(() => ({
  exchange: vi.fn(), realpath: vi.fn(), stat: vi.fn(), resolveCli: vi.fn()
}))
vi.mock('node:fs/promises', async importActual => ({
  ...await importActual<typeof import('node:fs/promises')>(),
  realpath: mocks.realpath, stat: mocks.stat
}))
vi.mock('../src/main/limits/probes/cli', async importActual => ({
  ...await importActual<typeof import('../src/main/limits/probes/cli')>(),
  exchangeCli: mocks.exchange, resolveCli: mocks.resolveCli
}))

const APP_SERVER = ['-c', 'features.plugins=false', '-c', 'cli_auth_credentials_store="file"', 'app-server']
const LOGIN = '请在 T3 Code 中重新登录'
const credits = [
  { id: 'later', resetType: 'codexRateLimits', status: 'available', expiresAt: 32_473_353_600 },
  { id: 'first', resetType: 'codexRateLimits', status: 'available', expiresAt: 1_900_000_000 }
]

const account = (id: string, origin: DiscoveredAccount['origin'] = 'native'): DiscoveredAccount => ({
  id, origin, provider: 'codex', enabled: true, displayName: id,
  dataDir: join(process.cwd(), id), credentialPaths: [join(process.cwd(), id, 'auth.json')]
})

const context = (id?: string, token = 'fixture') => ({
  signal: new AbortController().signal,
  fetch: vi.fn<LimitsProbeContext['fetch']>(),
  readCredential: vi.fn<LimitsProbeContext['readCredential']>()
    .mockResolvedValue(token ? { tokens: { access_token: token, chatgpt_account_id: id } } : {}),
  updateCredential: vi.fn<NonNullable<LimitsProbeContext['updateCredential']>>().mockResolvedValue(true)
})

type Frame = Record<string, unknown>
type Receive = (frame: object, send: (frame: object) => void) => unknown

/** Plays the app-server side of one exchange and records what the consumer sent. */
function scriptCli(outcome: string | undefined,
  options: { credits?: object[]; gate?: Promise<void>; rotate?: string } = {}) {
  const frames: Frame[] = []
  let env: NodeJS.ProcessEnv | undefined
  let args: string[] | undefined
  let seeded: unknown
  let resolveStarted!: () => void
  const started = new Promise<void>(resolve => { resolveStarted = resolve })
  mocks.exchange.mockImplementationOnce(async (
    _executable: string, sentArgs: string[], sentEnv: NodeJS.ProcessEnv, _signal: AbortSignal,
    start: object, receive: Receive
  ) => {
    resolveStarted()
    args = sentArgs
    env = sentEnv
    seeded = await readFile(join(String(sentEnv.CODEX_HOME), 'auth.json'), 'utf8')
      .then(raw => JSON.parse(raw) as unknown).catch(() => undefined)
    const send = (frame: object) => { frames.push(frame as Frame) }
    frames.push(start as Frame)
    receive({ id: 1, result: {} }, send)
    if (frames.some(frame => frame.id === 3)) {
      const lookup = receive({ id: 3, result: { rateLimitResetCredits: options.credits ?? credits } }, send)
      if (lookup !== undefined) return lookup
    }
    if (options.gate) await options.gate
    if (options.rotate) await writeFile(join(String(sentEnv.CODEX_HOME), 'auth.json'), options.rotate)
    return outcome === undefined ? undefined : receive({ id: 2, result: { outcome } }, send)
  })
  return { frames, started, env: () => env, args: () => args, seeded: () => seeded }
}

const consumeFrame = (frames: Frame[]) => frames.find(frame => frame.id === 2) as
  { params: { idempotencyKey: string; creditId: string } } | undefined

beforeEach(() => {
  vi.resetAllMocks()
  mocks.realpath.mockImplementation(async (path: string) => path)
  mocks.stat.mockResolvedValue({ isDirectory: () => true })
  mocks.resolveCli.mockResolvedValue(join(process.cwd(), 'fixture-codex.exe'))
})

it('submits the earliest eligible credit through an isolated app server sandbox', async () => {
  const ctx = context('fixture-account')
  const script = scriptCli('reset')
  await expect(createCodexResetCreditConsumer()(account('native'), ctx)).resolves.toBe('reset')
  expect(script.args()).toEqual(APP_SERVER)
  expect(script.env()).toMatchObject({ CODEX_HOME: expect.stringContaining('usage-codex-sandbox-') })
  expect(script.env()!.USERPROFILE).toBe(script.env()!.CODEX_HOME)
  expect(script.seeded()).toEqual({ tokens: { access_token: 'fixture', chatgpt_account_id: 'fixture-account' } })
  expect(script.frames).toEqual([
    { id: 1, method: 'initialize', params: { clientInfo: { name: 't3-like-usageboard', version: expect.any(String) } } },
    { method: 'initialized' },
    { id: 3, method: 'account/rateLimits/read', params: null },
    { id: 2, method: 'account/rateLimitResetCredit/consume',
      params: { idempotencyKey: expect.stringMatching(/^[a-f0-9-]{36}$/), creditId: 'first' } }
  ])
  expect(mocks.exchange).toHaveBeenCalledWith(expect.any(String), APP_SERVER, expect.any(Object),
    expect.any(AbortSignal), expect.any(Object), expect.any(Function),
    expect.objectContaining({ gracefulCloseMs: 1500, cwd: expect.stringContaining('usage-codex-sandbox-') }))
  expect(ctx.fetch).not.toHaveBeenCalled()
  expect(ctx.updateCredential).not.toHaveBeenCalled()
  // The temporary auth copy never survives the call.
  await expect(access(String(script.env()!.CODEX_HOME))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('uses an explicit ticket without asking for the rate limits first', async () => {
  const ctx = context('fixture-account')
  const script = scriptCli('nothing_to_reset')
  await expect(createCodexResetCreditConsumer()(account('native'), ctx, 'first')).resolves
    .toBe('nothingToReset')
  expect(script.frames.map(frame => frame.id)).toEqual([1, undefined, 2])
  expect(consumeFrame(script.frames)?.params.creditId).toBe('first')
})

it('reports noCredit without submitting when the lookup finds no eligible ticket', async () => {
  const script = scriptCli(undefined, { credits: [] })
  await expect(createCodexResetCreditConsumer()(account('native'), context('fixture-account')))
    .resolves.toBe('noCredit')
  expect(script.frames.some(frame => frame.id === 2)).toBe(false)
})

it('rejects an unknown consume outcome', async () => {
  scriptCli('something_new' as ConsumeResetCreditOutcome)
  await expect(createCodexResetCreditConsumer()(account('native'), context('fixture-account'), 'first'))
    .rejects.toThrow('暂时无法确认')
})

it('classifies a request deadline without exposing the abort reason', async () => {
  const controller = new AbortController()
  mocks.exchange.mockImplementationOnce(async () => {
    controller.abort(new DOMException('private details', 'TimeoutError'))
    return undefined
  })
  const ctx = { ...context('fixture-account'), signal: controller.signal }
  await expect(createCodexResetCreditConsumer()(account('native'), ctx, 'first')).rejects.toMatchObject({
    message: '暂时无法确认 Codex 重置券结果，请稍后重试。',
    cause: 'timeout'
  })
})

it('replays an ambiguous submission with the same key and ticket', async () => {
  const consume = createCodexResetCreditConsumer()
  const first = scriptCli(undefined)
  await expect(consume(account('native'), context('fixture-account'), 'first')).rejects.toThrow()
  const key = consumeFrame(first.frames)?.params.idempotencyKey

  const second = scriptCli('already_redeemed')
  await expect(consume(account('native'), context('fixture-account'), 'first', true))
    .resolves.toBe('alreadyRedeemed')
  expect(consumeFrame(second.frames)?.params).toEqual({ idempotencyKey: key, creditId: 'first' })
})

it('refuses to replay an ambiguous submission for another ticket or identity', async () => {
  const consume = createCodexResetCreditConsumer()
  scriptCli(undefined)
  await expect(consume(account('native'), context('fixture-account'), 'first')).rejects.toThrow()

  await expect(consume(account('native'), context('fixture-account'), 'second', true)).rejects.toThrow()
  await expect(consume(account('native'), context('other-account'), 'first', true)).rejects.toThrow()
  expect(mocks.exchange).toHaveBeenCalledTimes(1)
})

it('writes a rotated sandbox credential back and never touches the account file directly', async () => {
  const ctx = context('fixture-account')
  const rotated = JSON.stringify({ tokens: { access_token: 'rotated', chatgpt_account_id: 'fixture-account' } })
  scriptCli('reset', { rotate: rotated })
  await expect(createCodexResetCreditConsumer()(account('native'), ctx)).resolves.toBe('reset')
  expect(ctx.updateCredential).toHaveBeenCalledWith(account('native').credentialPaths![0],
    JSON.stringify({ tokens: { access_token: 'fixture', chatgpt_account_id: 'fixture-account' } }), rotated)
})

it('uses the account home for an OS-keyring login without a sandbox', async () => {
  const ctx = context(undefined, '')
  const script = scriptCli('reset')
  await expect(createCodexResetCreditConsumer()(account('native'), ctx)).resolves.toBe('reset')
  expect(script.args()).toEqual(['-c', 'features.plugins=false', 'app-server'])
  expect(script.env()!.CODEX_HOME).toBe(account('native').dataDir)
  expect(script.env()!.USERPROFILE).not.toBe(script.env()!.CODEX_HOME)
  expect(script.seeded()).toBeUndefined()
  expect(script.frames).toHaveLength(4)
  expect(mocks.exchange).toHaveBeenCalledWith(expect.any(String), ['-c', 'features.plugins=false', 'app-server'],
    expect.any(Object), expect.any(AbortSignal), expect.any(Object), expect.any(Function),
    expect.not.objectContaining({ cwd: expect.anything() }))
})

it('throws a login error when neither a file token nor a safe home exists', async () => {
  mocks.realpath.mockImplementation(async (path: string) => path === account('alias').dataDir
    ? join(homedir(), '.t3', 'userdata', 'codex') : path)
  await expect(createCodexResetCreditConsumer()(account('alias', 'manual'), context(undefined, ''), 'first'))
    .rejects.toThrow(LOGIN)
  expect(mocks.resolveCli).not.toHaveBeenCalled()
  expect(mocks.exchange).not.toHaveBeenCalled()
})

it('reports a missing Codex CLI', async () => {
  mocks.resolveCli.mockResolvedValue(undefined)
  await expect(createCodexResetCreditConsumer()(account('native'), context('fixture-account'), 'first'))
    .rejects.toThrow('未找到 Codex CLI。')
  expect(mocks.exchange).not.toHaveBeenCalled()
})

it('serializes the same canonical directory across origins', async () => {
  mocks.realpath.mockImplementation(async (path: string) => path === account('alias').dataDir
    ? account('native').dataDir : path)
  const consume = createCodexResetCreditConsumer()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const first = scriptCli('reset', { gate })
  const second = scriptCli('reset')
  const running = consume(account('native'), context('fixture-account'), 'first')
  await first.started
  const queued = consume(account('alias', 'manual'), context('fixture-account'), 'second')
  await new Promise(resolve => setImmediate(resolve))
  expect(mocks.exchange).toHaveBeenCalledTimes(1)
  release()
  await expect(Promise.all([running, queued])).resolves.toEqual(['reset', 'reset'])
  expect(consumeFrame(second.frames)?.params.creditId).toBe('second')
})
