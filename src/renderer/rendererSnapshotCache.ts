import {
  customUsdToCnyRateSchema, displayCurrencySchema, uiPreferencesSchema,
  type DisplayCurrency, type UsageProviderKind, type UsageSummary, type UsageSummaryInput
} from '../shared/types'
import { ranges, type UsageRange, type UsageView } from './usagePresentation'

const summaryKey = 'usageBoard:summaryCache:v1'
const hintsKey = 'usageBoard:uiHints:v1'

interface CachedUsageEntry {
  query: UsageSummaryInput
  summary: UsageSummary
  savedAt: number
}

type CachedUsageStore = Partial<Record<UsageRange, CachedUsageEntry>>

export interface CachedUiHints {
  window?: UsageRange
  tab?: UsageView
  hiddenProviders?: UsageProviderKind[]
  currency?: DisplayCurrency
  showCurrencySwitch?: boolean
  customUsdToCnyRate?: number | null
  exchangeRateUsdToCny?: number
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readObject(key: string): Record<string, unknown> | undefined {
  try {
    const storage = globalThis.localStorage
    const raw = storage?.getItem(key)
    if (raw == null) return
    try {
      const value: unknown = JSON.parse(raw)
      return isObject(value) ? value : undefined
    } catch {
      storage.removeItem(key)
    }
  } catch {
    // Storage access, including cleanup, may be blocked.
  }
}

function writeObject(key: string, value: object): boolean {
  try {
    const storage = globalThis.localStorage
    if (!storage) return false
    storage.setItem(key, JSON.stringify(value))
    return true
  } catch {
    return false
  }
}

function isUsageEntry(value: unknown): value is CachedUsageEntry {
  if (!isObject(value)) return false
  const { query, summary, savedAt } = value
  // A summary without priced models legitimately has an empty modelPrices map.
  return typeof savedAt === 'number' && Number.isFinite(savedAt) &&
    isObject(query) && typeof query.sinceDay === 'string' &&
    typeof query.untilDay === 'string' && typeof query.timeZone === 'string' &&
    isObject(summary) && typeof summary.readAt === 'string' &&
    typeof summary.sinceDay === 'string' && typeof summary.untilDay === 'string' &&
    typeof summary.timeZone === 'string' && Array.isArray(summary.buckets) &&
    Array.isArray(summary.sources) && isObject(summary.pricing) && isObject(summary.modelPrices)
}

export function readCachedUsageSummary(range: UsageRange): Pick<CachedUsageEntry, 'query' | 'summary'> | null {
  const entry = readObject(summaryKey)?.[range]
  return isUsageEntry(entry) ? { query: entry.query, summary: entry.summary } : null
}

export function writeCachedUsageSummary(range: UsageRange, query: UsageSummaryInput, summary: UsageSummary): void {
  const previous = readObject(summaryKey)
  const store: CachedUsageStore = {}
  for (const { value } of ranges) {
    const entry = previous?.[value]
    if (isUsageEntry(entry)) store[value] = entry
  }
  const entry = { query, summary, savedAt: Date.now() }
  store[range] = entry
  if (!writeObject(summaryKey, store)) writeObject(summaryKey, { [range]: entry })
}

const uiHintFields = uiPreferencesSchema.shape

function validateUiHints(value: Record<string, unknown>): CachedUiHints {
  const hints: CachedUiHints = {}
  const window = uiHintFields.window.safeParse(value.window).data
  const tab = uiHintFields.tab.safeParse(value.tab).data
  const hiddenProviders = uiHintFields.hiddenProviders.safeParse(value.hiddenProviders).data
  const currency = displayCurrencySchema.safeParse(value.currency).data
  const manualRate = customUsdToCnyRateSchema.nullable().safeParse(value.customUsdToCnyRate).data
  const exchangeRate = value.exchangeRateUsdToCny
  if (window !== undefined) hints.window = window
  if (tab !== undefined) hints.tab = tab
  if (hiddenProviders !== undefined) hints.hiddenProviders = hiddenProviders
  if (currency !== undefined) hints.currency = currency
  if (typeof value.showCurrencySwitch === 'boolean') hints.showCurrencySwitch = value.showCurrencySwitch
  if (manualRate !== undefined) hints.customUsdToCnyRate = manualRate
  if (typeof exchangeRate === 'number' && Number.isFinite(exchangeRate) && exchangeRate > 0) {
    hints.exchangeRateUsdToCny = exchangeRate
  }
  return hints
}

export function readCachedUiHints(): CachedUiHints {
  const value = readObject(hintsKey)
  return value ? validateUiHints(value) : {}
}

export function writeCachedUiHints(patch: Partial<CachedUiHints>): void {
  writeObject(hintsKey, validateUiHints({ ...readCachedUiHints(), ...patch }))
}
