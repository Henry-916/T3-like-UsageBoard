import type { DisplayCurrency } from './types'

const USD = new Intl.NumberFormat('zh-CN', {
  style: 'currency',
  currency: 'USD',
  currencyDisplay: 'symbol',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
})
const CNY_AXIS = new Intl.NumberFormat('zh-CN', {
  style: 'currency',
  currency: 'CNY',
  currencyDisplay: 'narrowSymbol',
  minimumFractionDigits: 0,
  maximumFractionDigits: 0
})
// A non-zero amount below the rate's precision keeps one significant digit
// instead of collapsing to ¥0.00.
const CNY_SMALL = new Intl.NumberFormat('zh-CN', {
  style: 'currency',
  currency: 'CNY',
  currencyDisplay: 'narrowSymbol',
  maximumSignificantDigits: 1
})
const INTEGER = new Intl.NumberFormat('en-US')
const TOKEN_SUFFIXES = ['K', 'M', 'B', 'T'] as const

const DEFAULT_CNY_FRACTION_DIGITS = 2
const MAX_CNY_FRACTION_DIGITS = 6

/** The currency a cost view renders in, with the rate used for CNY estimates. */
export interface CostDisplay {
  currency: DisplayCurrency
  usdToCny: number
  /** Decimals the active rate carries: 0..6, default 2 (automatic/fallback rates). */
  usdToCnyFractionDigits?: number
}

/** CNY decimals follow the active rate, clamped to 0..6 and defaulting to 2. */
export function cnyFractionDigits(display?: CostDisplay): number {
  const digits = display?.usdToCnyFractionDigits
  if (typeof digits !== 'number' || !Number.isFinite(digits)) return DEFAULT_CNY_FRACTION_DIGITS
  return Math.min(MAX_CNY_FRACTION_DIGITS, Math.max(0, Math.round(digits)))
}

const cnyFormatters = new Map<number, Intl.NumberFormat>()
const cnyPlainFormatters = new Map<number, Intl.NumberFormat>()
const CNY_PLAIN_SMALL = new Intl.NumberFormat('zh-CN', {
  maximumSignificantDigits: 1,
  useGrouping: false
})

function cnyFormatter(digits: number): Intl.NumberFormat {
  let formatter = cnyFormatters.get(digits)
  if (!formatter) {
    formatter = new Intl.NumberFormat('zh-CN', {
      style: 'currency',
      currency: 'CNY',
      currencyDisplay: 'narrowSymbol',
      minimumFractionDigits: digits,
      maximumFractionDigits: digits
    })
    cnyFormatters.set(digits, formatter)
  }
  return formatter
}

function cnyPlainFormatter(digits: number): Intl.NumberFormat {
  let formatter = cnyPlainFormatters.get(digits)
  if (!formatter) {
    formatter = new Intl.NumberFormat('zh-CN', {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
      useGrouping: false
    })
    cnyPlainFormatters.set(digits, formatter)
  }
  return formatter
}

/**
 * Removes binary multiplication noise before formatting: 1.5 * 6.67 is stored
 * as 10.004999999999999 but must display like the decimal product 10.005.
 * Keep 15 significant digits so high-value totals retain their fractional
 * precision while the binary rounding residue is removed.
 */
function normalizeAmount(value: number): number {
  return Number.isFinite(value) && value !== 0 ? Number(value.toPrecision(15)) : value
}

/** True when a finite non-zero value rounds to zero at this many decimals. */
function roundsToZero(value: number, digits: number): boolean {
  return value !== 0 && Number.isFinite(value) && Math.abs(value) < 0.5 * 10 ** -digits
}

/** Converts a USD amount into the display currency; USD passes through untouched. */
export function convertUsdCost(usd: number, display?: CostDisplay): number {
  return display?.currency === 'CNY' ? usd * display.usdToCny : usd
}

/** Formats an amount already expressed in the display currency, without converting. */
export function formatConvertedCost(value: number, display?: CostDisplay): string {
  if (display?.currency !== 'CNY') return USD.format(value)
  const amount = normalizeAmount(value)
  const digits = cnyFractionDigits(display)
  return roundsToZero(amount, digits) ? CNY_SMALL.format(amount) : cnyFormatter(digits).format(amount)
}

/**
 * Formats a CNY unit price as a bare number (no currency symbol or grouping) at
 * the active rate's precision. Used by the model dialog's price note.
 */
export function formatCnyPrice(value: number, display?: CostDisplay): string {
  const amount = normalizeAmount(value)
  const digits = cnyFractionDigits(display)
  return roundsToZero(amount, digits) ? CNY_PLAIN_SMALL.format(amount) : cnyPlainFormatter(digits).format(amount)
}

/** Formats a USD amount for the active display currency. */
export function formatCost(usd: number, display?: CostDisplay): string {
  return formatConvertedCost(convertUsdCost(usd, display), display)
}

/**
 * Axis labels for a cost chart: CNY ticks are whole yuan (`¥0`, `¥10`) because
 * the scale steps in integers, while USD keeps its two decimals (bare `0`).
 */
export function formatAxisCost(value: number, display?: CostDisplay): string {
  if (display?.currency === 'CNY') return CNY_AXIS.format(value)
  return value === 0 ? '0' : formatConvertedCost(value, display)
}

/** Compatibility export: plain USD formatting, equivalent to `formatCost(value)`. */
export function formatUsd(value: number): string {
  return formatCost(value)
}

export function formatTokens(value: number): string {
  if (Math.abs(Math.round(value)) < 1e3) return INTEGER.format(Math.round(value))
  let scaled = value / 1e3
  let unit = 0
  // Choose the unit after rounding, so 999,999 reads 1M rather than 1000K.
  while (Math.abs(Number(trim(scaled))) >= 1e3 && unit < TOKEN_SUFFIXES.length - 1) {
    scaled /= 1e3
    unit += 1
  }
  return `${trim(scaled)}${TOKEN_SUFFIXES[unit]}`
}

function trim(value: number): string {
  const abs = Math.abs(value)
  const digits = abs >= 100 ? 0 : abs >= 10 ? 1 : 2
  return value.toFixed(digits).replace(/\.0+$/, '')
}

export function formatPercent(fraction: number): string {
  const percent = fraction * 100
  if (percent > 0 && percent < 0.1) return '<0.1%'
  return `${percent.toFixed(1)}%`
}
