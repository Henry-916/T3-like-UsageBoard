import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { writeJsonAtomic } from '../src/main/jsonFile'
import { createChannelCredentialsStore } from '../src/main/channels/credentials'
import { createChannelsService } from '../src/main/channels/service'
import type { ChannelsService, ChannelsServiceDeps } from '../src/main/channels/service'
import type { ChannelsReport } from '../src/shared/channelTypes'

const T0 = Date.parse('2026-05-28T08:00:00.000Z')
const INSTANCE_A = 'ch-11111111-1111-1111-1111-111111111111'
const INSTANCE_ORPHAN = 'ch-33333333-3333-3333-3333-333333333333'
const INSTANCE_DAMAGED = 'ch-44444444-4444-4444-4444-444444444444'

const dirs: string[] = []
const services: ChannelsService[] = []

const encrypt = async (plain: string): Promise<Buffer> => Buffer.from(`enc:${plain}`, 'utf8')
const decrypt = async (bytes: Buffer): Promise<string> => {
  const text = bytes.toString('utf8')
  if (!text.startsWith('enc:')) throw new Error('not ciphertext')
  return text.slice(4)
}

function deepseekBalance(balance: string, available = true): Response {
  const total = balance
  return new Response(JSON.stringify({
    balance_infos: [{
      currency: 'CNY',
      total_balance: total,
      topped_up_balance: total,
      granted_balance: '0.00',
      is_available: available
    }]
  }), { status: 200 })
}

function aliyunCoupons(): Response {
  return new Response(JSON.stringify({ Success: true, Code: 'Success', Data: { CashCoupon: [] } }), { status: 200 })
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

interface PendingFetch {
  resolve: (response: Response) => void
  reject: (error: unknown) => void
}

interface SignalFetchHarness {
  fetch: typeof globalThis.fetch
  calls: number
  pending: PendingFetch[]
}

/** Deferred fetch whose requests reject when the caller's signal aborts. */
function createSignalFetchHarness(): SignalFetchHarness {
  const state: SignalFetchHarness = {
    calls: 0,
    pending: [],
    fetch: null as unknown as typeof globalThis.fetch
  }
  state.fetch = (async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    state.calls += 1
    let resolve!: (response: Response) => void
    let reject!: (error: unknown) => void
    const promise = new Promise<Response>((done, fail) => {
      resolve = done
      reject = fail
    })
    const signal = init?.signal
    if (signal) {
      signal.addEventListener('abort', () => {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      }, { once: true })
    }
    state.pending.push({ resolve, reject })
    return await promise
  }) as typeof globalThis.fetch
  return state
}

function instanceConfig(
  id: string,
  channelId: string,
  overrides: { enabled?: boolean; displayName?: string } = {}
): Record<string, unknown> {
  return {
    id,
    channelId,
    displayName: overrides.displayName ?? '主账号',
    enabled: overrides.enabled ?? false,
    pinToTray: false
  }
}

interface FetchHarness {
  fetch: typeof globalThis.fetch
  calls: Array<{ url: string; authorization: string | null; at: number }>
  /** One-shot responses for the next calls; anything else gets a healthy default. */
  queue: Array<() => Promise<Response>>
}

function createFetchHarness(): FetchHarness {
  const calls: FetchHarness['calls'] = []
  const queue: FetchHarness['queue'] = []
  const impl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    calls.push({
      url,
      authorization: new Headers(init?.headers).get('authorization'),
      at: Date.now()
    })
    const next = queue.shift()
    if (next) return await next()
    return url.includes('business.aliyuncs.com') ? aliyunCoupons() : deepseekBalance('48.20')
  }) as typeof globalThis.fetch
  return { fetch: impl, calls, queue }
}

interface Harness {
  userData: string
  service: ChannelsService
  updates: ChannelsReport[]
  fetch: FetchHarness
  control: { failConfigWrites: boolean }
  start: () => Promise<void>
}

async function createHarness(overrides: Partial<ChannelsServiceDeps> = {}): Promise<Harness> {
  const userData = await mkdtemp(join(tmpdir(), 'channel-service-fixture-'))
  dirs.push(userData)
  const fetchHarness = createFetchHarness()
  const updates: ChannelsReport[] = []
  const control = { failConfigWrites: false }
  const service = createChannelsService({
    userData,
    fetch: fetchHarness.fetch,
    encrypt,
    decrypt,
    onUpdated: (report) => { updates.push(report) },
    random: () => 0.5,
    readEnv: () => undefined,
    writeConfig: async (file, value) => {
      if (control.failConfigWrites) throw new Error('EIO')
      await writeJsonAtomic(file, value)
    },
    ...overrides
  })
  services.push(service)
  return {
    userData,
    service,
    updates,
    fetch: fetchHarness,
    control,
    start: async () => { await service.start() }
  }
}

async function seedInstance(
  userData: string,
  instanceId: string,
  channelId: string,
  credentials: Record<string, string>,
  options: { enabled?: boolean; displayName?: string } = {}
): Promise<void> {
  const dir = join(userData, 'channels', instanceId)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'credentials.enc'), `enc:${JSON.stringify(credentials)}`)
  await writeChannelsConfig(userData, {
    version: 1,
    instances: [{
      id: instanceId,
      channelId,
      displayName: options.displayName ?? '主账号',
      enabled: options.enabled ?? false,
      pinToTray: false
    }],
    hiddenChannels: []
  })
}

async function writeChannelsConfig(userData: string, value: unknown): Promise<void> {
  await writeFile(join(userData, 'channels-config.json'), JSON.stringify(value))
}

async function readChannelsConfig(userData: string): Promise<{
  version: number
  instances: Array<Record<string, unknown>>
  hiddenChannels: string[]
}> {
  return JSON.parse(await readFile(join(userData, 'channels-config.json'), 'utf8')) as {
    version: number
    instances: Array<Record<string, unknown>>
    hiddenChannels: string[]
  }
}

async function readCache(userData: string): Promise<{
  entries: Record<string, { metric: { kind: string; totalBalanceCents?: string } }>
}> {
  return JSON.parse(await readFile(join(userData, 'channels-cache.json'), 'utf8')) as {
    entries: Record<string, { metric: { kind: string; totalBalanceCents?: string } }>
  }
}

async function flush(rounds = 60): Promise<void> {
  // A real fs roundtrip per turn guarantees the event loop polls pending I/O
  // callbacks, while the faked timers stay under the test's control.
  for (let index = 0; index < rounds; index++) {
    await stat(tmpdir())
    await vi.advanceTimersByTimeAsync(0)
  }
}

/** Moves the fake clock and then lets the triggered attempt finish its I/O. */
async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
  await flush()
}

beforeEach(() => {
  // Keep setImmediate real so fs callbacks can settle while timers are faked.
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(T0)
})

afterEach(async () => {
  for (const service of services.splice(0)) service.stop()
  vi.useRealTimers()
  await Promise.all(dirs.splice(0).map((dir) =>
    rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })))
})

test('keeps one damaged instance from hiding the healthy ones and writes it back verbatim', async () => {
  const h = await createHarness()
  await writeFile(join(h.userData, 'config.json'), JSON.stringify({ accounts: [{ id: 'local' }], hiddenAccountIds: ['local'] }))
  const localConfigBefore = await readFile(join(h.userData, 'config.json'), 'utf8')
  const damaged = { id: INSTANCE_DAMAGED, channelId: 'retired-channel', displayName: '旧渠道', enabled: true, pinToTray: true }
  const malformed = { id: 'not-an-instance', channelId: 'deepseek', displayName: '', enabled: true }
  await writeChannelsConfig(h.userData, {
    version: 1,
    instances: [
      { id: INSTANCE_A, channelId: 'deepseek', displayName: '主账号', enabled: false, pinToTray: false },
      damaged,
      malformed
    ],
    hiddenChannels: ['deepseek', 'deepseek', '  ']
  })
  await seedCredentials(h.userData, INSTANCE_A, { apiKey: 'sk-kept' })

  await h.start()

  expect(h.service.getReport().states.map((state) => state.instanceId)).toEqual([INSTANCE_A])
  expect(h.service.getReport().hiddenChannels).toEqual(['deepseek'])

  await h.service.saveHidden([])

  const written = await readChannelsConfig(h.userData)
  expect(written.instances.map((item) => item.id)).toEqual([INSTANCE_A, INSTANCE_DAMAGED, 'not-an-instance'])
  expect(written.instances[1]).toEqual(damaged)
  expect(written.instances[2]).toEqual(malformed)
  expect(written.hiddenChannels).toEqual([])
  expect(await readFile(join(h.userData, 'config.json'), 'utf8')).toBe(localConfigBefore)
})

async function seedCredentials(userData: string, instanceId: string, credentials: Record<string, string>): Promise<void> {
  const dir = join(userData, 'channels', instanceId)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'credentials.enc'), `enc:${JSON.stringify(credentials)}`)
}

test('a failed connectivity check writes neither credentials nor a config row', async () => {
  const h = await createHarness()
  await h.start()
  h.fetch.queue.push(async () => new Response(JSON.stringify({ error: { message: 'bad key sk-secret' } }), { status: 401 }))

  const failure = await h.service
    .saveInstance({ channelId: 'deepseek', displayName: '新账号', credentials: { apiKey: 'sk-bad' } })
    .then(() => null, (error: unknown) => error as { code?: string; message: string })

  expect(failure?.code).toBe('auth_failed')
  // The upstream message must never reach the caller.
  expect(failure?.message).toBe('auth_failed')
  expect(await readdir(join(h.userData, 'channels'))).toEqual([])
  await expect(readFile(join(h.userData, 'channels-config.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  expect(h.service.getReport().states).toEqual([])
})

test('a failed config write rolls back the credential directory of a new instance', async () => {
  const h = await createHarness()
  await h.start()
  h.control.failConfigWrites = true

  await expect(h.service.saveInstance({
    channelId: 'deepseek',
    displayName: '新账号',
    credentials: { apiKey: 'sk-new' }
  })).rejects.toMatchObject({ code: 'config_write_failed' })

  expect(await readdir(join(h.userData, 'channels'))).toEqual([])
  expect(h.service.getReport().states).toEqual([])
})

test('a failed config write restores the previous ciphertext on edit', async () => {
  const h = await createHarness()
  await seedInstance(h.userData, INSTANCE_A, 'deepseek', { apiKey: 'sk-old' })
  await h.start()
  const credentialFile = join(h.userData, 'channels', INSTANCE_A, 'credentials.enc')
  const before = await readFile(credentialFile)
  h.control.failConfigWrites = true

  await expect(h.service.saveInstance({
    instanceId: INSTANCE_A,
    channelId: 'deepseek',
    displayName: '改名后的账号',
    credentials: { apiKey: 'sk-new' }
  })).rejects.toMatchObject({ code: 'config_write_failed' })

  expect(await readFile(credentialFile)).toEqual(before)
  expect(h.service.getReport().states[0]?.displayName).toBe('主账号')
})

test('editing cannot move an instance to another channel or inherit its credentials', async () => {
  const h = await createHarness()
  await seedInstance(h.userData, INSTANCE_A, 'deepseek', { apiKey: 'sk-old' })
  await h.start()
  const before = await readFile(join(h.userData, 'channels', INSTANCE_A, 'credentials.enc'))

  await expect(h.service.saveInstance({
    instanceId: INSTANCE_A,
    channelId: 'aliyun-coupons',
    displayName: '主账号',
    credentials: { accessKeyId: 'LTAI', accessKeySecret: 'secret' }
  })).rejects.toMatchObject({ code: 'channel_id_immutable' })

  expect(h.fetch.calls).toHaveLength(0)
  expect(await readFile(join(h.userData, 'channels', INSTANCE_A, 'credentials.enc'))).toEqual(before)
  expect((await readChannelsConfig(h.userData)).instances[0]?.channelId).toBe('deepseek')
})

test('startup removes orphan credential directories but keeps ids named by damaged entries', async () => {
  const h = await createHarness()
  await writeChannelsConfig(h.userData, {
    version: 1,
    instances: [
      { id: INSTANCE_A, channelId: 'deepseek', displayName: '主账号', enabled: false, pinToTray: false },
      { id: INSTANCE_DAMAGED, channelId: 'deepseek', displayName: '', enabled: true }
    ],
    hiddenChannels: []
  })
  for (const id of [INSTANCE_A, INSTANCE_ORPHAN, INSTANCE_DAMAGED]) {
    await seedCredentials(h.userData, id, { apiKey: 'sk-fixture' })
  }

  await h.start()

  const remaining = (await readdir(join(h.userData, 'channels'))).sort()
  expect(remaining).toEqual([INSTANCE_A, INSTANCE_DAMAGED].sort())
})

test('a late response for a removed instance never reaches the cache or report', async () => {
  const h = await createHarness()
  await seedInstance(h.userData, INSTANCE_A, 'deepseek', { apiKey: 'sk-old' }, { enabled: true })
  await h.start()

  const pending = deferred<Response>()
  h.fetch.queue.push(async () => await pending.promise)
  const refreshing = h.service.refresh()
  await flush()
  expect(h.fetch.calls).toHaveLength(1)

  await h.service.removeInstance(INSTANCE_A)
  pending.resolve(deepseekBalance('99.00'))
  await refreshing

  expect(h.service.getReport().states).toEqual([])
  expect((await readCache(h.userData)).entries).toEqual({})
})

test('a late 401 for the previous secret cannot poison the new credential state', async () => {
  const h = await createHarness()
  await seedInstance(h.userData, INSTANCE_A, 'deepseek', { apiKey: 'sk-old' }, { enabled: true })
  await h.start()

  const pending = deferred<Response>()
  h.fetch.queue.push(async () => await pending.promise)
  const refreshing = h.service.refresh()
  await flush()
  expect(h.fetch.calls[0]?.authorization).toBe('Bearer sk-old')

  const saved = await h.service.saveInstance({
    instanceId: INSTANCE_A,
    channelId: 'deepseek',
    displayName: '主账号',
    credentials: { apiKey: 'sk-new' }
  })
  expect(saved.states[0]?.issue).toBeNull()
  expect(saved.states[0]?.metric).toMatchObject({ kind: 'wallet_balance' })

  pending.resolve(new Response(JSON.stringify({ error: { message: 'expired' } }), { status: 401 }))
  await refreshing

  const report = h.service.getReport()
  expect(report.states[0]?.issue).toBeNull()
  expect(report.states[0]?.metric).toMatchObject({
    kind: 'wallet_balance',
    balances: [{ currency: 'CNY', totalCents: '4820' }]
  })
  const stored = JSON.parse(decryptSync(await readFile(join(h.userData, 'channels', INSTANCE_A, 'credentials.enc'))))
  expect(stored).toEqual({ apiKey: 'sk-new' })
  expect(h.fetch.calls[1]?.authorization).toBe('Bearer sk-new')
  expect((await readCache(h.userData)).entries[INSTANCE_A]?.metric).toMatchObject({ kind: 'wallet_balance' })
})

function decryptSync(bytes: Buffer): string {
  const text = bytes.toString('utf8')
  if (!text.startsWith('enc:')) throw new Error('not ciphertext')
  return text.slice(4)
}

test('retries back off 60s, 120s and 240s while the service is unavailable', async () => {
  const h = await createHarness()
  await seedInstance(h.userData, INSTANCE_A, 'deepseek', { apiKey: 'sk-old' }, { enabled: true })
  await h.start()
  for (let index = 0; index < 3; index++) h.fetch.queue.push(async () => new Response('{}', { status: 503 }))

  await flush()
  expect(h.fetch.calls).toHaveLength(1)
  await advance(60_000)
  expect(h.fetch.calls).toHaveLength(2)
  await advance(120_000)
  expect(h.fetch.calls).toHaveLength(3)
  await advance(240_000)
  expect(h.fetch.calls).toHaveLength(4)

  const times = h.fetch.calls.map((call) => call.at)
  expect(times[1]! - times[0]!).toBe(60_000)
  expect(times[2]! - times[1]!).toBe(120_000)
  expect(times[3]! - times[2]!).toBe(240_000)
  expect(h.service.getReport().states[0]?.metric).toMatchObject({ kind: 'wallet_balance' })
})

test('auth_failed pauses background polling until a manual refresh succeeds', async () => {
  const h = await createHarness()
  await seedInstance(h.userData, INSTANCE_A, 'deepseek', { apiKey: 'sk-old' }, { enabled: true })
  await h.start()
  h.fetch.queue.push(async () => new Response('{}', { status: 401 }))

  await flush()
  expect(h.fetch.calls).toHaveLength(1)
  expect(h.service.getReport().states[0]?.issue).toEqual({ code: 'auth_failed' })

  await advance(15 * 60_000)
  expect(h.fetch.calls).toHaveLength(1)

  const recovered = await h.service.refresh()
  expect(h.fetch.calls).toHaveLength(2)
  expect(recovered.states[0]?.issue).toBeNull()
  expect(recovered.states[0]?.metric).toMatchObject({ kind: 'wallet_balance' })

  await advance(15 * 60_000)
  expect(h.fetch.calls).toHaveLength(3)
})

test('cached vouchers are pruned on load and by the local expiry timer without a request', async () => {
  const h = await createHarness()
  const expiredAt = new Date(T0 - 1_000).toISOString()
  const expiringAt = new Date(T0 + 3_600_000).toISOString()
  await writeChannelsConfig(h.userData, {
    version: 1,
    instances: [{
      id: INSTANCE_A,
      channelId: 'aliyun-coupons',
      displayName: '阿里云代金券',
      enabled: false,
      pinToTray: false
    }],
    hiddenChannels: []
  })
  await writeFile(join(h.userData, 'channels-cache.json'), JSON.stringify({
    version: 1,
    entries: {
      [INSTANCE_A]: {
        instanceId: INSTANCE_A,
        channelId: 'aliyun-coupons',
        lastSuccessAt: new Date(T0 - 60_000).toISOString(),
        metric: {
          kind: 'expiring_vouchers',
          currency: 'CNY',
          totalBalanceCents: '10000',
          totalNominalCents: '12000',
          items: [
            {
              balanceCents: '1200',
              nominalCents: '2000',
              effectiveAt: new Date(T0 - 86_400_000).toISOString(),
              expiresAt: expiredAt
            },
            {
              balanceCents: '8800',
              nominalCents: '10000',
              effectiveAt: new Date(T0 - 86_400_000).toISOString(),
              expiresAt: expiringAt
            }
          ]
        }
      }
    }
  }))

  await h.start()

  const loaded = h.service.getReport().states[0]?.metric
  expect(loaded).toMatchObject({ kind: 'expiring_vouchers', totalBalanceCents: '8800', totalNominalCents: '10000' })
  expect(loaded?.kind === 'expiring_vouchers' ? loaded.items : []).toHaveLength(1)
  expect(h.fetch.calls).toHaveLength(0)

  await advance(3_600_000)

  const expired = h.service.getReport().states[0]?.metric
  expect(expired).toMatchObject({ kind: 'expiring_vouchers', totalBalanceCents: '0', totalNominalCents: '0' })
  expect(expired?.kind === 'expiring_vouchers' ? expired.items : []).toHaveLength(0)
  expect(h.fetch.calls).toHaveLength(0)
  await flush()
  expect((await readCache(h.userData)).entries[INSTANCE_A]?.metric.totalBalanceCents).toBe('0')
})

test('add, update, pinned refresh and remove keep config and report in step', async () => {
  const h = await createHarness()
  await h.start()

  const added = await h.service.saveInstance({
    channelId: 'deepseek',
    displayName: '工作账号',
    credentials: { apiKey: 'sk-work' }
  })
  expect(added.states).toHaveLength(1)
  const instanceId = added.states[0]!.instanceId
  expect(added.states[0]).toMatchObject({
    channelId: 'deepseek',
    displayName: '工作账号',
    enabled: true,
    pinToTray: false,
    issue: null
  })

  await h.service.updateInstance({ instanceId, pinToTray: true, displayName: '主工作账号' })
  expect((await readChannelsConfig(h.userData)).instances[0]).toMatchObject({
    displayName: '主工作账号',
    pinToTray: true,
    enabled: true
  })

  await h.service.updateInstance({ instanceId, enabled: false })
  const callsBefore = h.fetch.calls.length
  await h.service.refresh({ pinnedOnly: true })
  expect(h.fetch.calls).toHaveLength(callsBefore)
  await h.service.refresh({ instanceId })
  expect(h.fetch.calls).toHaveLength(callsBefore + 1)

  const removed = await h.service.removeInstance(instanceId)
  expect(removed.states).toEqual([])
  expect((await readChannelsConfig(h.userData)).instances).toEqual([])
  expect(await readdir(join(h.userData, 'channels'))).toEqual([])
})

/* --------------------------------------------------------------------------------------------
 * Containment: unreadable config, credential symlinks, cache validation
 * ------------------------------------------------------------------------------------------ */

test('a corrupt or wrong-version config keeps credentials and refuses any write-back', async () => {
  const h = await createHarness()
  await seedCredentials(h.userData, INSTANCE_A, { apiKey: 'sk-kept' })
  const configFile = join(h.userData, 'channels-config.json')
  const corrupt = '{"version":1,"instances":['
  await writeFile(configFile, corrupt)

  await h.start()

  expect(h.service.getReport().states).toEqual([])
  await expect(h.service.saveHidden(['deepseek'])).rejects.toMatchObject({ code: 'config_write_failed' })
  expect(await readFile(configFile, 'utf8')).toBe(corrupt)
  expect(await readdir(join(h.userData, 'channels'))).toEqual([INSTANCE_A])

  const wrongVersion = await createHarness()
  await seedCredentials(wrongVersion.userData, INSTANCE_A, { apiKey: 'sk-kept' })
  await writeChannelsConfig(wrongVersion.userData, {
    version: 2,
    instances: [instanceConfig(INSTANCE_A, 'deepseek')],
    hiddenChannels: []
  })
  const versionFile = join(wrongVersion.userData, 'channels-config.json')
  const versionBefore = await readFile(versionFile, 'utf8')

  await wrongVersion.start()

  expect(wrongVersion.service.getReport().states).toEqual([])
  await expect(wrongVersion.service.saveHidden([])).rejects.toMatchObject({ code: 'config_write_failed' })
  expect(await readFile(versionFile, 'utf8')).toBe(versionBefore)
  expect(await readdir(join(wrongVersion.userData, 'channels'))).toEqual([INSTANCE_A])
})

test('a non-ENOENT config read error is not treated as an empty config', async () => {
  const h = await createHarness({
    readConfig: async () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }) }
  })
  await seedCredentials(h.userData, INSTANCE_A, { apiKey: 'sk-kept' })

  await h.start()

  expect(h.service.getReport().states).toEqual([])
  expect(await readdir(join(h.userData, 'channels'))).toEqual([INSTANCE_A])
  await expect(h.service.saveHidden([])).rejects.toMatchObject({ code: 'config_write_failed' })
  await expect(readFile(join(h.userData, 'channels-config.json'), 'utf8'))
    .rejects.toMatchObject({ code: 'ENOENT' })
})

test('a credentials.enc symlink escaping the instance root is rejected, never read', async () => {
  const userData = await mkdtemp(join(tmpdir(), 'channel-credential-root-'))
  const outside = await mkdtemp(join(tmpdir(), 'channel-credential-outside-'))
  dirs.push(userData, outside)
  const dir = join(userData, 'channels', INSTANCE_A)
  await mkdir(dir, { recursive: true })
  await writeFile(join(outside, 'secret.enc'), `enc:${JSON.stringify({ apiKey: 'sk-outside' })}`)
  try {
    await symlink(join(outside, 'secret.enc'), join(dir, 'credentials.enc'))
  } catch {
    // Symlink creation needs a privilege on some Windows setups; the directory
    // escape is still covered by the realpath checks on hosts that allow it.
    return
  }

  const store = createChannelCredentialsStore({ userData, encrypt, decrypt })
  await expect(store.readBytes(INSTANCE_A)).rejects.toMatchObject({ code: 'policy_denied' })
  await expect(store.read(INSTANCE_A)).rejects.toMatchObject({ code: 'policy_denied' })
})

test('an unreadable credentials.enc surfaces an error instead of looking absent', async () => {
  const userData = await mkdtemp(join(tmpdir(), 'channel-credential-unreadable-'))
  dirs.push(userData)
  await mkdir(join(userData, 'channels', INSTANCE_A, 'credentials.enc'), { recursive: true })

  const store = createChannelCredentialsStore({ userData, encrypt, decrypt })

  await expect(store.readBytes(INSTANCE_A)).rejects.toMatchObject({ code: 'unknown' })
  await expect(store.read(INSTANCE_A)).rejects.toMatchObject({ code: 'unknown' })
})

test('cache rows with a bad version, key, channel id or metric are ignored', async () => {
  const h = await createHarness()
  const INSTANCE_B = 'ch-22222222-2222-2222-2222-222222222222'
  const INSTANCE_C = 'ch-55555555-5555-5555-5555-555555555555'
  const INSTANCE_D = 'ch-66666666-6666-6666-6666-666666666666'
  await writeChannelsConfig(h.userData, {
    version: 1,
    instances: [
      instanceConfig(INSTANCE_A, 'deepseek'),
      instanceConfig(INSTANCE_B, 'deepseek'),
      instanceConfig(INSTANCE_C, 'aliyun-coupons'),
      instanceConfig(INSTANCE_D, 'deepseek')
    ],
    hiddenChannels: []
  })
  const wallet = {
    kind: 'wallet_balance',
    balances: [{ currency: 'CNY', totalCents: '4820', cashCents: '4820', grantCents: '0' }]
  }
  const row = (instanceId: string, channelId: string, metric: unknown): Record<string, unknown> => ({
    instanceId,
    channelId,
    lastSuccessAt: new Date(T0 - 60_000).toISOString(),
    metric
  })
  await writeFile(join(h.userData, 'channels-cache.json'), JSON.stringify({
    version: 1,
    entries: {
      // Key and instanceId disagree: the map key is the service identity.
      [INSTANCE_A]: row(INSTANCE_B, 'deepseek', wallet),
      // Unknown channel id: not an installed channel any more.
      [INSTANCE_B]: row(INSTANCE_B, 'retired-channel', wallet),
      // The shared metric schema rejects an unsupported currency.
      [INSTANCE_C]: row(INSTANCE_C, 'aliyun-coupons', {
        kind: 'wallet_balance',
        balances: [{ currency: 'EUR', totalCents: '1' }]
      }),
      [INSTANCE_D]: row(INSTANCE_D, 'deepseek', wallet)
    }
  }))

  await h.start()

  const states = new Map(h.service.getReport().states.map((state) => [state.instanceId, state]))
  expect(states.get(INSTANCE_A)?.metric).toBeNull()
  expect(states.get(INSTANCE_B)?.metric).toBeNull()
  expect(states.get(INSTANCE_C)?.metric).toBeNull()
  expect(states.get(INSTANCE_D)?.metric).toMatchObject({ kind: 'wallet_balance' })
  expect(h.fetch.calls).toHaveLength(0)

  const stale = await createHarness()
  await writeChannelsConfig(stale.userData, {
    version: 1,
    instances: [instanceConfig(INSTANCE_A, 'deepseek')],
    hiddenChannels: []
  })
  await writeFile(join(stale.userData, 'channels-cache.json'), JSON.stringify({
    version: 2,
    entries: { [INSTANCE_A]: row(INSTANCE_A, 'deepseek', wallet) }
  }))
  await stale.start()
  expect(stale.service.getReport().states[0]?.metric).toBeNull()
})

test('getReport drops an expired coupon immediately, without waiting for a timer', async () => {
  const h = await createHarness()
  const expiresAt = new Date(T0 + 1_000).toISOString()
  await writeChannelsConfig(h.userData, {
    version: 1,
    instances: [instanceConfig(INSTANCE_A, 'aliyun-coupons', { displayName: '代金券' })],
    hiddenChannels: []
  })
  await writeFile(join(h.userData, 'channels-cache.json'), JSON.stringify({
    version: 1,
    entries: {
      [INSTANCE_A]: {
        instanceId: INSTANCE_A,
        channelId: 'aliyun-coupons',
        lastSuccessAt: new Date(T0 - 60_000).toISOString(),
        metric: {
          kind: 'expiring_vouchers',
          currency: 'CNY',
          totalBalanceCents: '500',
          totalNominalCents: '1000',
          items: [{
            balanceCents: '500',
            nominalCents: '1000',
            effectiveAt: new Date(T0 - 86_400_000).toISOString(),
            expiresAt
          }]
        }
      }
    }
  }))

  await h.start()
  expect(h.service.getReport().states[0]?.metric).toMatchObject({ totalBalanceCents: '500' })

  // Move the clock past expiry without advancing the (faked) timer queue.
  vi.setSystemTime(T0 + 2_000)
  const report = h.service.getReport()

  expect(report.states[0]?.metric).toMatchObject({
    kind: 'expiring_vouchers',
    totalBalanceCents: '0',
    totalNominalCents: '0',
    items: []
  })
  expect(h.fetch.calls).toHaveLength(0)
})

/* --------------------------------------------------------------------------------------------
 * Scheduling: shared rate limit, stop, broadcasting, fencing
 * ------------------------------------------------------------------------------------------ */

test('save-instance validation waits for a free channel slot instead of bypassing the limit', async () => {
  const fetchState = createSignalFetchHarness()
  const h = await createHarness({ fetch: fetchState.fetch })
  const INSTANCE_B = 'ch-22222222-2222-2222-2222-222222222222'
  await writeChannelsConfig(h.userData, {
    version: 1,
    instances: [
      instanceConfig(INSTANCE_A, 'deepseek', { enabled: true }),
      instanceConfig(INSTANCE_B, 'deepseek', { enabled: true })
    ],
    hiddenChannels: []
  })
  await seedCredentials(h.userData, INSTANCE_A, { apiKey: 'sk-a' })
  await seedCredentials(h.userData, INSTANCE_B, { apiKey: 'sk-b' })

  await h.start()
  await flush()
  expect(fetchState.calls).toBe(2)

  const saving = h.service.saveInstance({
    channelId: 'deepseek',
    displayName: '并发验证',
    credentials: { apiKey: 'sk-new' }
  })
  await flush()
  // Both channel slots still belong to scheduled refreshes: validation waits.
  expect(fetchState.calls).toBe(2)

  fetchState.pending[0]!.resolve(deepseekBalance('10.00'))
  await flush()
  expect(fetchState.calls).toBe(3)

  fetchState.pending[2]!.resolve(deepseekBalance('20.00'))
  const report = await saving
  expect(report.states).toHaveLength(3)

  fetchState.pending[1]!.resolve(deepseekBalance('30.00'))
  await flush()
})

test('a manual refresh waits for the slot queue instead of returning before its request', async () => {
  const fetchState = createSignalFetchHarness()
  const h = await createHarness({ fetch: fetchState.fetch })
  const INSTANCE_B = 'ch-22222222-2222-2222-2222-222222222222'
  const INSTANCE_C = 'ch-55555555-5555-5555-5555-555555555555'
  await writeChannelsConfig(h.userData, {
    version: 1,
    instances: [
      instanceConfig(INSTANCE_A, 'deepseek', { enabled: true }),
      instanceConfig(INSTANCE_B, 'deepseek', { enabled: true }),
      instanceConfig(INSTANCE_C, 'deepseek', { enabled: true })
    ],
    hiddenChannels: []
  })
  for (const id of [INSTANCE_A, INSTANCE_B, INSTANCE_C]) {
    await seedCredentials(h.userData, id, { apiKey: 'sk-fixture' })
  }

  await h.start()
  await flush()
  expect(fetchState.calls).toBe(2)

  let settled = false
  const manual = h.service.refresh().then((report) => {
    settled = true
    return report
  })
  await flush()
  // The third instance is queued behind the two running requests; the manual
  // refresh must not resolve while that queued attempt is still waiting.
  expect(settled).toBe(false)

  fetchState.pending[0]!.resolve(deepseekBalance('10.00'))
  await flush()
  expect(fetchState.calls).toBe(3)
  expect(settled).toBe(false)

  fetchState.pending[2]!.resolve(deepseekBalance('11.00'))
  fetchState.pending[1]!.resolve(deepseekBalance('12.00'))
  const report = await manual
  expect(settled).toBe(true)
  expect(report.refreshing).toBe(false)
  await flush()
})

test('stop aborts a validation already waiting for a slot and leaves no files', async () => {
  const fetchState = createSignalFetchHarness()
  const h = await createHarness({ fetch: fetchState.fetch })
  const INSTANCE_B = 'ch-22222222-2222-2222-2222-222222222222'
  await writeChannelsConfig(h.userData, {
    version: 1,
    instances: [
      instanceConfig(INSTANCE_A, 'deepseek', { enabled: true }),
      instanceConfig(INSTANCE_B, 'deepseek', { enabled: true })
    ],
    hiddenChannels: []
  })
  await seedCredentials(h.userData, INSTANCE_A, { apiKey: 'sk-a' })
  await seedCredentials(h.userData, INSTANCE_B, { apiKey: 'sk-b' })

  await h.start()
  await flush()
  expect(fetchState.calls).toBe(2)

  const saving = h.service.saveInstance({
    channelId: 'deepseek',
    displayName: '停启验证',
    credentials: { apiKey: 'sk-new' }
  })
  await flush()
  expect(fetchState.calls).toBe(2)

  h.service.stop()
  await expect(saving).rejects.toMatchObject({ code: 'unknown' })
  await flush()

  expect(fetchState.calls).toBe(2)
  expect(await readdir(join(h.userData, 'channels'))).toEqual([INSTANCE_A, INSTANCE_B].sort())
  await expect(readFile(join(h.userData, 'channels-config.json'), 'utf8'))
    .resolves.toContain(INSTANCE_A)
})

test('disabling fences before the write, aborts the request and broadcasts the end', async () => {
  const fetchState = createSignalFetchHarness()
  const h = await createHarness({ fetch: fetchState.fetch })
  await writeChannelsConfig(h.userData, {
    version: 1,
    instances: [instanceConfig(INSTANCE_A, 'deepseek', { enabled: true })],
    hiddenChannels: []
  })
  await seedCredentials(h.userData, INSTANCE_A, { apiKey: 'sk-old' })

  await h.start()
  await flush()
  expect(fetchState.calls).toBe(1)
  expect(h.updates.some((report) => report.states[0]?.refreshing === true)).toBe(true)

  await h.service.updateInstance({ instanceId: INSTANCE_A, enabled: false })
  await flush()

  const state = h.service.getReport().states[0]
  expect(state).toMatchObject({ enabled: false, refreshing: false, metric: null, issue: null })
  expect(h.updates.at(-1)?.states[0]?.refreshing).toBe(false)
  const written = JSON.parse(await readFile(join(h.userData, 'channels-config.json'), 'utf8')) as {
    instances: Array<{ enabled: boolean }>
  }
  expect(written.instances[0]?.enabled).toBe(false)
})

test('a stale attempt cannot clear the refreshing state of a newer attempt', async () => {
  const fetchState = createSignalFetchHarness()
  const h = await createHarness({ fetch: fetchState.fetch })
  await writeChannelsConfig(h.userData, {
    version: 1,
    instances: [instanceConfig(INSTANCE_A, 'deepseek', { enabled: true })],
    hiddenChannels: []
  })
  await seedCredentials(h.userData, INSTANCE_A, { apiKey: 'sk-old' })

  await h.start()
  await flush()
  expect(fetchState.calls).toBe(1)

  await h.service.updateInstance({ instanceId: INSTANCE_A, enabled: false })
  await h.service.updateInstance({ instanceId: INSTANCE_A, enabled: true })
  await flush()

  // The old attempt was aborted; the quick re-enable started a fresh one that
  // must still own the spinner even after the old finally block runs.
  expect(fetchState.calls).toBe(2)
  expect(h.service.getReport().states[0]?.refreshing).toBe(true)

  fetchState.pending[1]!.resolve(deepseekBalance('5.00'))
  await flush()
  const state = h.service.getReport().states[0]
  expect(state?.refreshing).toBe(false)
  expect(state?.metric).toMatchObject({
    kind: 'wallet_balance',
    balances: [{ currency: 'CNY', totalCents: '500' }]
  })
})

test('a failed save validation keeps polling a paused instance with its existing secret', async () => {
  const h = await createHarness()
  await seedInstance(h.userData, INSTANCE_A, 'deepseek', { apiKey: 'sk-old' }, { enabled: true })
  await h.start()
  // The first background attempt fails with auth_failed, pausing polling.
  h.fetch.queue.push(async () => new Response('{}', { status: 401 }))
  await flush()
  expect(h.fetch.calls).toHaveLength(1)
  expect(h.service.getReport().states[0]?.issue).toMatchObject({ code: 'auth_failed' })

  // The edit's own validation also fails; the instance must not stay fenced.
  h.fetch.queue.push(async () => new Response('{}', { status: 401 }))
  await expect(h.service.saveInstance({
    instanceId: INSTANCE_A,
    channelId: 'deepseek',
    displayName: '主账号',
    credentials: { apiKey: 'sk-new' }
  })).rejects.toMatchObject({ code: 'auth_failed' })

  expect(h.fetch.calls).toHaveLength(2)
  expect(decryptSync(await readFile(join(h.userData, 'channels', INSTANCE_A, 'credentials.enc'))))
    .toBe(JSON.stringify({ apiKey: 'sk-old' }))

  await advance(15 * 60_000)
  expect(h.fetch.calls).toHaveLength(3)
})

test('a failed ciphertext backup leaves the existing credential file untouched', async () => {
  const h = await createHarness()
  const credentialFile = join(h.userData, 'channels', INSTANCE_A, 'credentials.enc')
  // A directory reads as a non-ENOENT failure, forcing the backup path to fail.
  await mkdir(credentialFile, { recursive: true })
  await writeChannelsConfig(h.userData, {
    version: 1,
    instances: [instanceConfig(INSTANCE_A, 'deepseek')],
    hiddenChannels: []
  })

  await h.start()
  await expect(h.service.saveInstance({
    instanceId: INSTANCE_A,
    channelId: 'deepseek',
    displayName: '新备注',
    credentials: { apiKey: 'sk-new' }
  })).rejects.toMatchObject({ code: 'unknown' })

  expect((await stat(credentialFile)).isDirectory()).toBe(true)
  expect((await readChannelsConfig(h.userData)).instances[0]?.displayName).toBe('主账号')
})

test('auto-discovers DEEPSEEK_API_KEY env instance first without writing credentials or scanning Aliyun env', async () => {
  const env: Record<string, string | undefined> = {
    DEEPSEEK_API_KEY: 'sk-env-live-1',
    ALIBABA_CLOUD_ACCESS_KEY_ID: 'LTAI-should-not-scan',
    ALIBABA_CLOUD_ACCESS_KEY_SECRET: 'secret-should-not-scan',
    DASHSCOPE_API_KEY: 'sk-dashscope-should-not-scan'
  }
  const h = await createHarness({ readEnv: (name) => env[name] })
  await seedInstance(h.userData, INSTANCE_A, 'deepseek', { apiKey: 'sk-manual-1' }, { enabled: true })

  await h.start()
  await flush()

  const states = h.service.getReport().states
  expect(states).toHaveLength(2)
  expect(states[0]).toMatchObject({
    instanceId: 'env:deepseek',
    channelId: 'deepseek',
    displayName: 'DEEPSEEK_API_KEY',
    source: 'env',
    enabled: true,
    pinToTray: false,
    metric: { kind: 'wallet_balance', balances: [{ currency: 'CNY', totalCents: '4820' }] }
  })
  expect(states[1]).toMatchObject({
    instanceId: INSTANCE_A,
    source: 'manual'
  })
  expect(h.fetch.calls.some((call) => call.authorization === 'Bearer sk-env-live-1')).toBe(true)
  expect(h.fetch.calls.some((call) => call.url.includes('business.aliyuncs.com'))).toBe(false)
  const credDirs = await readdir(join(h.userData, 'channels'))
  expect(credDirs).toEqual([INSTANCE_A])
})

test('persists env instance toggles across restarts and drops vanished env vars on refresh', async () => {
  const env: Record<string, string | undefined> = { DEEPSEEK_API_KEY: 'sk-env-live-2' }
  const h1 = await createHarness({ readEnv: (name) => env[name] })
  await h1.start()
  await flush()

  await h1.service.updateInstance({ instanceId: 'env:deepseek', enabled: false, pinToTray: true })
  await expect(h1.service.updateInstance({ instanceId: 'env:deepseek', displayName: '改名' }))
    .rejects.toMatchObject({ code: 'invalid_input' })
  await expect(h1.service.removeInstance('env:deepseek'))
    .rejects.toMatchObject({ code: 'invalid_input' })
  h1.service.stop()

  // Restart against the same userData: disabled and pinned preferences survive.
  const fetch2 = createFetchHarness()
  const service2 = createChannelsService({
    userData: h1.userData,
    fetch: fetch2.fetch,
    encrypt,
    decrypt,
    onUpdated: () => {},
    random: () => 0.5,
    readEnv: (name) => env[name]
  })
  services.push(service2)
  await service2.start()
  await flush()
  expect(fetch2.calls).toHaveLength(0)
  expect(service2.getReport().states[0]).toMatchObject({
    instanceId: 'env:deepseek',
    source: 'env',
    enabled: false,
    pinToTray: true
  })

  // Unsetting the env var removes the auto-discovered instance cleanly on manual refresh.
  delete env.DEEPSEEK_API_KEY
  const afterDrop = await service2.refresh()
  expect(afterDrop.states).toHaveLength(0)
})

test('switching DEEPSEEK_API_KEY clears old balance reading and cache across runtime and restarts', async () => {
  const env: Record<string, string | undefined> = { DEEPSEEK_API_KEY: 'sk-env-account-a' }
  const h1 = await createHarness({ readEnv: (name) => env[name] })
  await h1.start()
  await flush()

  expect(h1.service.getReport().states[0]).toMatchObject({
    instanceId: 'env:deepseek',
    metric: { kind: 'wallet_balance', balances: [{ currency: 'CNY', totalCents: '4820' }] },
    issue: null,
    stale: false
  })
  expect((await readCache(h1.userData)).entries['env:deepseek']?.metric).toMatchObject({ kind: 'wallet_balance' })

  // Switch to Key B which fails with 401: Key A's ¥48.20 must never remain visible or cached.
  env.DEEPSEEK_API_KEY = 'sk-env-account-b'
  h1.fetch.queue.push(async () => new Response('{}', { status: 401 }))
  const afterSwitch = await h1.service.refresh()
  expect(afterSwitch.states[0]).toMatchObject({
    instanceId: 'env:deepseek',
    metric: null,
    lastSuccessAt: null,
    stale: false,
    issue: { code: 'auth_failed' }
  })
  expect(h1.fetch.calls.at(-1)?.authorization).toBe('Bearer sk-env-account-b')
  expect((await readCache(h1.userData)).entries['env:deepseek']).toBeUndefined()

  // Recover with Key A so cache holds Key A's fingerprinted balance, then restart.
  env.DEEPSEEK_API_KEY = 'sk-env-account-a'
  await h1.service.refresh()
  expect((await readCache(h1.userData)).entries['env:deepseek']?.metric).toMatchObject({ kind: 'wallet_balance' })
  h1.service.stop()

  // Restarting with the SAME Key A reuses the cached balance before the first fetch resolves.
  const sameKeyFetch = createSignalFetchHarness()
  const serviceSameKey = createChannelsService({
    userData: h1.userData,
    fetch: sameKeyFetch.fetch,
    encrypt,
    decrypt,
    onUpdated: () => {},
    random: () => 0.5,
    readEnv: (name) => env[name]
  })
  services.push(serviceSameKey)
  await serviceSameKey.start()
  expect(serviceSameKey.getReport().states[0]?.metric).toMatchObject({
    kind: 'wallet_balance',
    balances: [{ currency: 'CNY', totalCents: '4820' }]
  })
  serviceSameKey.stop()

  // Restarting with Key B discards Key A's cached balance even if Key B fails with 401.
  env.DEEPSEEK_API_KEY = 'sk-env-account-b'
  const changedKeyFetch = createFetchHarness()
  changedKeyFetch.queue.push(async () => new Response('{}', { status: 401 }))
  const serviceChangedKey = createChannelsService({
    userData: h1.userData,
    fetch: changedKeyFetch.fetch,
    encrypt,
    decrypt,
    onUpdated: () => {},
    random: () => 0.5,
    readEnv: (name) => env[name]
  })
  services.push(serviceChangedKey)
  await serviceChangedKey.start()
  expect(serviceChangedKey.getReport().states[0]?.metric).toBeNull()
  await flush()
  expect(serviceChangedKey.getReport().states[0]).toMatchObject({
    metric: null,
    lastSuccessAt: null,
    stale: false,
    issue: { code: 'auth_failed' }
  })
})

test('a late in-flight response for the previous env key cannot poison the new env key state', async () => {
  const env: Record<string, string | undefined> = { DEEPSEEK_API_KEY: 'sk-env-old' }
  const h = await createHarness({ readEnv: (name) => env[name] })
  await h.start()
  await flush()

  const oldRequest = deferred<Response>()
  h.fetch.queue.push(async () => await oldRequest.promise)
  const oldRefresh = h.service.refresh({ instanceId: 'env:deepseek' })
  await flush()
  expect(h.fetch.calls.at(-1)?.authorization).toBe('Bearer sk-env-old')

  // Switch env key while the old request is still in-flight, and refresh the env instance.
  env.DEEPSEEK_API_KEY = 'sk-env-new'
  h.fetch.queue.push(async () => new Response('{}', { status: 401 }))
  const newReport = await h.service.refresh({ instanceId: 'env:deepseek' })
  expect(newReport.states[0]).toMatchObject({
    instanceId: 'env:deepseek',
    metric: null,
    lastSuccessAt: null,
    stale: false,
    issue: { code: 'auth_failed' }
  })
  expect(h.fetch.calls.at(-1)?.authorization).toBe('Bearer sk-env-new')

  // Key A's stale response arrives late: it must be dropped completely.
  oldRequest.resolve(deepseekBalance('99.99'))
  await oldRefresh
  await flush()

  expect(h.service.getReport().states[0]).toMatchObject({
    instanceId: 'env:deepseek',
    metric: null,
    lastSuccessAt: null,
    stale: false,
    issue: { code: 'auth_failed' }
  })
  expect((await readCache(h.userData)).entries['env:deepseek']).toBeUndefined()
})

test('tray pinnedOnly refresh starts automatic polling for newly discovered unpinned env accounts', async () => {
  const env: Record<string, string | undefined> = {}
  const h = await createHarness({ readEnv: (name) => env[name] })
  await h.start()
  await flush()
  expect(h.service.getReport().states).toEqual([])
  expect(h.fetch.calls).toHaveLength(0)

  // Add DEEPSEEK_API_KEY after startup and trigger tray refresh (pinnedOnly: true).
  env.DEEPSEEK_API_KEY = 'sk-env-late-discovered'
  const discovered = await h.service.refresh({ pinnedOnly: true })
  expect(discovered.states).toHaveLength(1)
  expect(discovered.states[0]).toMatchObject({
    instanceId: 'env:deepseek',
    source: 'env',
    enabled: true,
    pinToTray: false
  })

  // The newly discovered env account runs its own scheduled initial poll and keeps polling.
  await flush()
  expect(h.fetch.calls).toHaveLength(1)
  expect(h.fetch.calls[0]?.authorization).toBe('Bearer sk-env-late-discovered')
  expect(h.service.getReport().states[0]?.metric).toMatchObject({
    kind: 'wallet_balance',
    balances: [{ currency: 'CNY', totalCents: '4820' }]
  })

  await advance(15 * 60_000)
  expect(h.fetch.calls).toHaveLength(2)
})
