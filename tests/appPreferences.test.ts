import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { appPreferencesPatchSchema, DEFAULT_USD_TO_CNY_RATE } from '../src/shared/types'
import type { ExchangeRateSnapshot } from '../src/shared/types'

vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => '', getLoginItemSettings: () => ({ openAtLogin: false }) }
}))

const { createAppPreferencesService } = await import('../src/main/appPreferences')
const { readConfig, readWhatsNewStatus } = await import('../src/main/configStore')
const { APP_VERSION } = await import('../src/shared/version')

const dirs: string[] = []
async function userDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'usageboard-prefs-'))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

const fallbackRate: ExchangeRateSnapshot = {
  usdToCny: DEFAULT_USD_TO_CNY_RATE, source: 'fallback', fetchedAt: null
}

function exchange(rate: ExchangeRateSnapshot = fallbackRate) {
  return { getSnapshot: vi.fn(async () => rate), refresh: vi.fn(async () => rate) }
}

describe('app preferences persistence', () => {
  it('reports runtime defaults without writing optional fields on a fresh install', async () => {
    const userData = await userDataDir()
    const service = createAppPreferencesService({
      userData, exchangeRate: exchange(), getLoginEnabled: async () => false
    })
    expect(await service.getSnapshot()).toEqual({
      launchAtLogin: false,
      startToTray: true,
      showCurrencySwitch: true,
      currency: 'USD',
      customUsdToCnyRate: null,
      exchangeRate: fallbackRate
    })
    await readWhatsNewStatus(userData)
    const raw = JSON.parse(await readFile(join(userData, 'config.json'), 'utf8'))
    expect(raw.preferences.lastSeenVersion).toBe(APP_VERSION)
    expect(raw.preferences).not.toHaveProperty('currency')
    expect(raw.preferences).not.toHaveProperty('startToTray')
    expect(raw.preferences).not.toHaveProperty('showCurrencySwitch')
    expect(raw.preferences).not.toHaveProperty('customUsdToCnyRate')
    expect(await readWhatsNewStatus(userData)).toEqual({ version: APP_VERSION, shouldShow: false })
  })

  it('round-trips manual rate, currency and tray startup with auto rate returning via null', async () => {
    const userData = await userDataDir()
    const getLoginEnabled = vi.fn(async () => false)
    const setLoginEnabled = vi.fn(async () => true)
    const service = createAppPreferencesService({
      userData, exchangeRate: exchange(), getLoginEnabled, setLoginEnabled
    })
    expect(await service.save({ currency: 'CNY', customUsdToCnyRate: 7.9, startToTray: false, showCurrencySwitch: false }))
      .toMatchObject({ currency: 'CNY', customUsdToCnyRate: 7.9, startToTray: false, showCurrencySwitch: false })
    expect((await readConfig(userData)).preferences).toMatchObject({
      currency: 'CNY', customUsdToCnyRate: 7.9, startToTray: false, showCurrencySwitch: false
    })
    expect(await service.save({ customUsdToCnyRate: null })).toMatchObject({
      customUsdToCnyRate: null, exchangeRate: fallbackRate, showCurrencySwitch: false
    })
    expect(await readConfig(userData)).toMatchObject({ preferences: { customUsdToCnyRate: null } })
    expect(await service.save({ showCurrencySwitch: true })).toMatchObject({ showCurrencySwitch: true, currency: 'CNY' })
    expect(setLoginEnabled).not.toHaveBeenCalled()
  })

  it('persists the real system login state and reuses it in the snapshot', async () => {
    const userData = await userDataDir()
    let enabled = false
    const getLoginEnabled = vi.fn(async () => enabled)
    let setCalls = 0
    const service = createAppPreferencesService({
      userData,
      exchangeRate: exchange(),
      getLoginEnabled,
      setLoginEnabled: async (_userData, value) => { setCalls++; enabled = value; return enabled }
    })
    expect(await service.save({ launchAtLogin: true })).toMatchObject({ launchAtLogin: true })
    expect(setCalls).toBe(1)
    expect(getLoginEnabled).toHaveBeenCalled()
    expect(await service.getSnapshot()).toMatchObject({ launchAtLogin: true })
  })

  it('serializes concurrent saves so neither loses a field', async () => {
    const userData = await userDataDir()
    const service = createAppPreferencesService({
      userData, exchangeRate: exchange(), getLoginEnabled: async () => false
    })
    await Promise.all([
      service.save({ currency: 'CNY' }),
      service.save({ startToTray: false }),
      service.save({ customUsdToCnyRate: 7.6 })
    ])
    expect((await readConfig(userData)).preferences).toMatchObject({
      currency: 'CNY', startToTray: false, customUsdToCnyRate: 7.6
    })
  })

  it('notifies subscribers in write order with the rate read last, without notifying reads', async () => {
    const userData = await userDataDir()
    let rate: ExchangeRateSnapshot = fallbackRate
    const exchangeRate = {
      getSnapshot: vi.fn(async () => rate),
      refresh: vi.fn(async () => {
        rate = { usdToCny: 7.52, source: 'live', fetchedAt: '2026-06-01T00:00:00.000Z' }
        return rate
      })
    }
    const received: { currency: string; startToTray: boolean; rate: number }[] = []
    const service = createAppPreferencesService({
      userData,
      exchangeRate,
      getLoginEnabled: async () => false,
      onChange: snapshot => received.push({
        currency: snapshot.currency,
        startToTray: snapshot.startToTray,
        rate: snapshot.exchangeRate.usdToCny
      })
    })
    await service.getSnapshot()
    expect(received).toEqual([])
    await service.save({ currency: 'CNY' })
    await Promise.all([
      service.refreshRate(),
      service.save({ startToTray: false })
    ])
    expect(received.at(-1)).toEqual({ currency: 'CNY', startToTray: false, rate: 7.52 })
    expect(received).toHaveLength(3)
  })

  it('keeps legacy config readable and treats new non-default fields as prior history', async () => {
    const userData = await userDataDir()
    await writeFile(join(userData, 'config.json'), JSON.stringify({ preferences: { window: '7d' } }))
    expect(await readWhatsNewStatus(userData)).toEqual({ version: APP_VERSION, shouldShow: true })
    await writeFile(join(userData, 'config.json'), JSON.stringify({
      preferences: { lastSeenVersion: '0.6.1', currency: 'CNY' }
    }))
    expect(await readWhatsNewStatus(userData)).toEqual({ version: APP_VERSION, shouldShow: true })
  })

  it('validates the strict preference patch', () => {
    expect(appPreferencesPatchSchema.safeParse({}).success).toBe(true)
    expect(appPreferencesPatchSchema.safeParse({ currency: 'CNY', startToTray: false }).success).toBe(true)
    expect(appPreferencesPatchSchema.safeParse({ customUsdToCnyRate: 1000 }).success).toBe(true)
    expect(appPreferencesPatchSchema.safeParse({ customUsdToCnyRate: null }).success).toBe(true)
    for (const input of [
      { currency: 'EUR' },
      { customUsdToCnyRate: 0 },
      { customUsdToCnyRate: 1000.01 },
      { customUsdToCnyRate: Number.NaN },
      { customUsdToCnyRate: '7.25' },
      { launchAtLogin: 'yes' },
      { showCurrencySwitch: 'false' },
      { currency: 'CNY', extra: true }
    ]) {
      expect(appPreferencesPatchSchema.safeParse(input).success).toBe(false)
    }
  })
})
