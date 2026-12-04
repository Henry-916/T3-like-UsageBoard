import type { DisplayCurrency } from './types'

const USD = new Intl.NumberFormat('zh-CN', {
  style: 'currency',
  currency: 'USD',
  currencyDisplay: 'symbol',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
})
const CNY = new Intl.NumberFormat('zh-CN', {
  style: 'currency',
  currency: 'CNY',
  currencyDisplay: 'narrowSymbol',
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
const INTEGER = new Intl.NumberFormat('en-US')
const TOKEN_SUFFIXES = ['K', 'M', 'B', 'T'] as const

/** The currency a cost view renders in, with the rate used for CNY estimates. */
export interface CostDisplay {
  currency: DisplayCurrency
  usdToCny: number
}

/** Converts a USD amount into the display currency; USD passes through untouched. */
export function convertUsdCost(usd: number, display?: CostDisplay): number {
  return display?.currency === 'CNY' ? usd * display.usdToCny : usd
}

/** Formats an amount already expressed in the display currency, without converting. */
export function formatConvertedCost(value: number, display?: CostDisplay): string {
  return display?.currency === 'CNY' ? CNY.format(value) : USD.format(value)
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
