import { useCallback, useEffect, useRef, useState } from 'react'
import { DEFAULT_USD_TO_CNY_RATE, type AppPreferencesPatch, type AppPreferencesSnapshot, type DisplayCurrency } from '../../shared/types'
import { rateFractionDigits } from '../currencyPresentation'
import { readCachedUiHints, writeCachedUiHints } from '../rendererSnapshotCache'

export function useAppPreferences() {
  const [snapshot, setSnapshot] = useState<AppPreferencesSnapshot>()
  const [pendingCurrency, setPendingCurrency] = useState<DisplayCurrency>()
  const revision = useRef(0)
  const currencyWrite = useRef(0)
  const [initialUiHints] = useState(readCachedUiHints)

  const apply = useCallback((next: AppPreferencesSnapshot) => {
    revision.current++
    setSnapshot(next)
    writeCachedUiHints({
      currency: next.currency, showCurrencySwitch: next.showCurrencySwitch,
      customUsdToCnyRate: next.customUsdToCnyRate, exchangeRateUsdToCny: next.exchangeRate.usdToCny
    })
  }, [])

  useEffect(() => {
    let active = true
    const startedAt = revision.current
    const unsubscribe = window.usageApi.onAppPreferencesUpdated((next) => {
      if (active) apply(next)
    })
    void window.usageApi.getAppPreferences().then((next) => {
      if (active && revision.current === startedAt) apply(next)
    }).catch(() => undefined)
    return () => { active = false; unsubscribe() }
  }, [apply])

  const save = useCallback(async (patch: AppPreferencesPatch) => {
    const startedAt = revision.current
    const write = patch.currency === undefined ? null : ++currencyWrite.current
    if (patch.currency !== undefined) {
      setPendingCurrency(patch.currency)
      writeCachedUiHints({ currency: patch.currency })
    }
    try {
      const next = await window.usageApi.saveAppPreferences(patch)
      // Main-process broadcasts supersede older invoke replies.
      if (revision.current === startedAt) apply(next)
    } finally {
      if (write !== null && write === currencyWrite.current) setPendingCurrency(undefined)
    }
  }, [apply])

  const display = snapshot ?? initialUiHints
  const showCurrencySwitch = display.showCurrencySwitch ?? true
  // Hiding the TopBar switcher keeps whichever display currency is already active.
  const currency = pendingCurrency ?? display.currency ?? 'USD'
  const manualRate = display.customUsdToCnyRate ?? null
  const referenceRate = snapshot ? snapshot.exchangeRate.usdToCny : initialUiHints.exchangeRateUsdToCny
  const usdToCny = manualRate ?? referenceRate ?? DEFAULT_USD_TO_CNY_RATE
  return {
    preferences: snapshot,
    currency, showCurrencySwitch, usdToCny, usdToCnyFractionDigits: rateFractionDigits(manualRate),
    manualExchangeRate: manualRate !== null, save
  }
}
