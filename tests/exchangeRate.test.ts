import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createExchangeRateService,
  DEFAULT_USD_TO_CNY_RATE,
  EXCHANGE_RATE_TTL_MS
} from '../src/main/usage/exchangeRate'

const dirs: string[] = []
async function userDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'usageboard-exchange-'))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

type Reply = { ok: boolean; body?: unknown; error?: Error }
const reply = (body: unknown): Reply => ({ ok: true, body })
const offline = (): Reply => ({ ok: false, error: new Error('offline') })

/** fetch-shaped mock: never touches the network. */
function fetchMock(replies: Record<string, Reply | Reply[]>) {
  const calls: string[] = []
  const fn = vi.fn(async (url: string) => {
    calls.push(url)
    const entry = replies[url]
    const next = Array.isArray(entry) ? entry.shift() : entry
    if (!next) throw new Error(`Unexpected fetch: ${url}`)
    if (next.error) throw next.error
    return { ok: next.ok, json: async () => next.body }
  })
  return { fn, calls }
}

const PRIMARY = 'https://open.er-api.com/v6/latest/USD'
const BACKUP = 'https://api.frankfurter.dev/v1/latest?from=USD&to=CNY'
const rateBody = (cny: unknown) => ({ rates: { CNY: cny } })
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0))
const settle = (check: () => unknown) => vi.waitFor(check, { timeout: 5000 })

describe('exchange rate service', () => {
  it('uses the primary source and writes the atomic cache', async () => {
    const userData = await userDataDir()
    const { fn, calls } = fetchMock({ [PRIMARY]: reply(rateBody(7.31)) })
    const onUpdated = vi.fn()
    const service = createExchangeRateService({ userData, fetch: fn, onUpdated })
    const before = await service.getSnapshot()
    expect(before).toMatchObject({ usdToCny: DEFAULT_USD_TO_CNY_RATE, source: 'fallback' })
    await settle(() => expect(onUpdated).toHaveBeenCalledOnce())
    expect(calls).toEqual([PRIMARY])
    const live = onUpdated.mock.calls[0][0]
    expect(live).toMatchObject({ usdToCny: 7.31, source: 'live' })
    expect(JSON.parse(await readFile(join(userData, 'exchange-rate.json'), 'utf8')))
      .toEqual({ usdToCny: 7.31, fetchedAt: live.fetchedAt })
  })

  it('falls back to the backup source when the primary rejects', async () => {
    const userData = await userDataDir()
    const { fn, calls } = fetchMock({ [PRIMARY]: offline(), [BACKUP]: reply(rateBody(7.28)) })
    const onUpdated = vi.fn()
    const service = createExchangeRateService({ userData, fetch: fn, onUpdated })
    await service.getSnapshot()
    await settle(() => expect(onUpdated).toHaveBeenCalledOnce())
    expect(calls).toEqual([PRIMARY, BACKUP])
    expect(onUpdated.mock.calls[0][0]).toMatchObject({ usdToCny: 7.28, source: 'live' })
  })

  it('rejects out-of-range and malformed rates, keeping the offline fallback', async () => {
    const userData = await userDataDir()
    const { fn, calls } = fetchMock({
      [PRIMARY]: reply(rateBody(0.4)),
      [BACKUP]: reply(rateBody('7.25'))
    })
    const onUpdated = vi.fn()
    const service = createExchangeRateService({ userData, fetch: fn, onUpdated })
    const snapshot = await service.getSnapshot()
    expect(snapshot).toEqual({ usdToCny: DEFAULT_USD_TO_CNY_RATE, source: 'fallback', fetchedAt: null })
    await settle(() => expect(calls).toEqual([PRIMARY, BACKUP]))
    expect(onUpdated).not.toHaveBeenCalled()
  })

  it('trusts a fresh cache without any network request', async () => {
    const userData = await userDataDir()
    const fetchedAt = new Date('2026-06-01T00:00:00.000Z').toISOString()
    await writeFile(join(userData, 'exchange-rate.json'), JSON.stringify({ usdToCny: 7.4, fetchedAt }))
    const { fn } = fetchMock({})
    const service = createExchangeRateService({
      userData, fetch: fn, now: () => Date.parse(fetchedAt) + 60_000
    })
    expect(await service.getSnapshot()).toEqual({ usdToCny: 7.4, source: 'cached', fetchedAt })
    await flush()
    expect(fn).not.toHaveBeenCalled()
  })

  it('returns an expired cache immediately and refreshes it in the background', async () => {
    const userData = await userDataDir()
    const fetchedAt = new Date('2026-06-01T00:00:00.000Z').toISOString()
    await writeFile(join(userData, 'exchange-rate.json'), JSON.stringify({ usdToCny: 7.1, fetchedAt }))
    const { fn } = fetchMock({ [PRIMARY]: reply(rateBody(7.5)) })
    const service = createExchangeRateService({
      userData, fetch: fn, now: () => Date.parse(fetchedAt) + EXCHANGE_RATE_TTL_MS + 1
    })
    expect(await service.getSnapshot()).toMatchObject({ usdToCny: 7.1, source: 'cached' })
    await flush()
    // Await the atomic write so teardown never races a pending cache file.
    await settle(async () => {
      expect(JSON.parse(await readFile(join(userData, 'exchange-rate.json'), 'utf8')).usdToCny).toBe(7.5)
    })
  })

  it('keeps revalidating in a long-running process once the TTL elapses', async () => {
    const userData = await userDataDir()
    let now = Date.parse('2026-06-01T00:00:00.000Z')
    const { fn } = fetchMock({
      [PRIMARY]: [reply(rateBody(7.2)), reply(rateBody(7.3))]
    })
    const onUpdated = vi.fn()
    const service = createExchangeRateService({ userData, fetch: fn, now: () => now, onUpdated })
    await service.getSnapshot()
    await settle(() => expect(onUpdated).toHaveBeenCalledOnce())
    now += EXCHANGE_RATE_TTL_MS + 1
    await service.getSnapshot()
    await settle(() => expect(onUpdated).toHaveBeenCalledTimes(2))
    expect(onUpdated.mock.calls[1][0]).toMatchObject({ usdToCny: 7.3, source: 'live' })
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('deduplicates concurrent refreshes into one request per source', async () => {
    const userData = await userDataDir()
    const { fn } = fetchMock({ [PRIMARY]: reply(rateBody(7.26)) })
    const onUpdated = vi.fn()
    const service = createExchangeRateService({ userData, fetch: fn, onUpdated })
    const snapshots = await Promise.all(Array.from({ length: 10 }, () => service.getSnapshot()))
    expect(snapshots.every(snapshot => snapshot.source === 'fallback')).toBe(true)
    // Waiting for onUpdated also guarantees the cache atomic write has settled before teardown.
    await settle(() => expect(onUpdated).toHaveBeenCalledOnce())
    expect(fn).toHaveBeenCalledOnce()
  })

  it('deduplicates a manual refresh that overlaps a snapshot read', async () => {
    const userData = await userDataDir()
    const { fn } = fetchMock({ [PRIMARY]: reply(rateBody(7.27)) })
    const onUpdated = vi.fn()
    const service = createExchangeRateService({ userData, fetch: fn, onUpdated })
    const [, live] = await Promise.all([service.getSnapshot(), service.refresh()])
    expect(live).toMatchObject({ usdToCny: 7.27, source: 'live' })
    await settle(() => expect(onUpdated).toHaveBeenCalledOnce())
    expect(fn).toHaveBeenCalledOnce()
  })

  it('never throws when every source is offline and does not retry right after a manual failure', async () => {
    const userData = await userDataDir()
    const { fn } = fetchMock({ [PRIMARY]: offline(), [BACKUP]: offline() })
    let now = Date.parse('2026-06-01T00:00:00.000Z')
    const service = createExchangeRateService({ userData, fetch: fn, now: () => now })
    expect(await service.refresh()).toEqual({
      usdToCny: DEFAULT_USD_TO_CNY_RATE, source: 'fallback', fetchedAt: null
    })
    expect(fn).toHaveBeenCalledTimes(2)
    // `refreshRate` reads a snapshot right after the failed refresh; no immediate second attempt.
    expect((await service.getSnapshot()).source).toBe('fallback')
    await flush()
    expect(fn).toHaveBeenCalledTimes(2)
    now += 5 * 60 * 1000
    await service.getSnapshot()
    await settle(() => expect(fn).toHaveBeenCalledTimes(4))
  })
})
