import { useCallback, useEffect, useRef, useState } from 'react'
import { DEFAULT_USD_TO_CNY_RATE, type AppPreferencesPatch, type AppPreferencesSnapshot, type DisplayCurrency } from '../../shared/types'

export function useAppPreferences() {
  const [snapshot, setSnapshot] = useState<AppPreferencesSnapshot>()
  const [pendingCurrency, setPendingCurrency] = useState<DisplayCurrency>()
  const revision = useRef(0)
  const currencyWrite = useRef(0)

  const apply = useCallback((next: AppPreferencesSnapshot) => {
    revision.current++
    setSnapshot(next)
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
    if (write !== null) setPendingCurrency(patch.currency)
    try {
      const next = await window.usageApi.saveAppPreferences(patch)
      // Main-process broadcasts supersede older invoke replies.
      if (revision.current === startedAt) apply(next)
    } finally {
      if (write !== null && write === currencyWrite.current) setPendingCurrency(undefined)
    }
  }, [apply])

  const showCurrencySwitch = snapshot?.showCurrencySwitch ?? true
  // Hiding the switch overrides display only; it doesn't erase the user's choice.
  const currency = showCurrencySwitch ? (pendingCurrency ?? snapshot?.currency ?? 'USD') : 'USD'
  const usdToCny = snapshot?.customUsdToCnyRate ?? snapshot?.exchangeRate.usdToCny ?? DEFAULT_USD_TO_CNY_RATE
  return {
    preferences: snapshot,
    currency, showCurrencySwitch, usdToCny, save
  }
}
