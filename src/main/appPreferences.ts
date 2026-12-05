import type { AppPreferencesPatch, AppPreferencesSnapshot, DisplayCurrency } from '../shared/types'
import { readConfig, updateConfig } from './configStore'
import { getLaunchAtLogin, setLaunchAtLogin } from './launchAtLogin'
import type { ExchangeRateService } from './usage/exchangeRate'

interface Options {
  userData: string
  exchangeRate: ExchangeRateService
  getLoginEnabled?: (userData: string) => Promise<boolean>
  setLoginEnabled?: (userData: string, enabled: boolean) => Promise<boolean>
  /** Called inside the serialized queue, so listeners never see an out-of-order snapshot. */
  onChange?: (snapshot: AppPreferencesSnapshot) => void
}

type StoredPreference = {
  startToTray?: boolean
  showCurrencySwitch?: boolean
  currency?: DisplayCurrency
  customUsdToCnyRate?: number | null
}

export interface AppPreferencesService {
  getSnapshot(): Promise<AppPreferencesSnapshot>
  save(patch: AppPreferencesPatch): Promise<AppPreferencesSnapshot>
  refreshRate(): Promise<AppPreferencesSnapshot>
  /** Re-reads and notifies listeners, used when the exchange rate changes in the background. */
  publishLatest(): Promise<AppPreferencesSnapshot>
}

export function createAppPreferencesService(options: Options): AppPreferencesService {
  const {
    userData,
    exchangeRate,
    getLoginEnabled = getLaunchAtLogin,
    setLoginEnabled = setLaunchAtLogin,
    onChange
  } = options

  // One queue for reads and writes: config, login state and rate are read in order,
  // and every notification is emitted with the snapshot it just read.
  let queue: Promise<void> = Promise.resolve()
  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = queue.catch(() => undefined).then(task)
    queue = result.then(() => undefined, () => undefined)
    return result
  }

  async function readSnapshot(): Promise<AppPreferencesSnapshot> {
    const config = await readConfig(userData)
    const launchAtLogin = await getLoginEnabled(userData).catch(() => false)
    // Read the rate last so a live update that landed during the slower reads is included.
    const exchange = await exchangeRate.getSnapshot()
    return {
      launchAtLogin,
      startToTray: config.preferences.startToTray ?? true,
      showCurrencySwitch: config.preferences.showCurrencySwitch ?? true,
      currency: config.preferences.currency ?? 'USD',
      customUsdToCnyRate: config.preferences.customUsdToCnyRate ?? null,
      exchangeRate: exchange
    }
  }

  async function readAndPublish(): Promise<AppPreferencesSnapshot> {
    const snapshot = await readSnapshot()
    try { onChange?.(snapshot) } catch { /* A listener failure must not break saving. */ }
    return snapshot
  }

  function getSnapshot(): Promise<AppPreferencesSnapshot> {
    return enqueue(readSnapshot)
  }

  function save(patch: AppPreferencesPatch): Promise<AppPreferencesSnapshot> {
    return enqueue(async () => {
      if (patch.launchAtLogin !== undefined) await setLoginEnabled(userData, patch.launchAtLogin)
      const changes: StoredPreference = {}
      if (patch.startToTray !== undefined) changes.startToTray = patch.startToTray
      if (patch.showCurrencySwitch !== undefined) changes.showCurrencySwitch = patch.showCurrencySwitch
      if (patch.currency !== undefined) changes.currency = patch.currency
      if ('customUsdToCnyRate' in patch) changes.customUsdToCnyRate = patch.customUsdToCnyRate ?? null
      if (Object.keys(changes).length) {
        await updateConfig(userData, config => ({
          ...config,
          preferences: { ...config.preferences, ...changes }
        }))
      }
      return readAndPublish()
    })
  }

  async function refreshRate(): Promise<AppPreferencesSnapshot> {
    // The network wait stays outside the queue so saves are not blocked behind an 8s timeout.
    await exchangeRate.refresh()
    return enqueue(readAndPublish)
  }

  function publishLatest(): Promise<AppPreferencesSnapshot> {
    return enqueue(readAndPublish)
  }

  return { getSnapshot, save, refreshRate, publishLatest }
}
