import { describe, expect, it } from 'vitest'
import {
  cnyFractionDigits, convertUsdCost, formatAxisCost, formatCnyPrice, formatCost, formatPercent, formatTokens, formatUsd
} from '../src/shared/usageFormat'

describe('usage formatting', () => {
  it('formats USD with separators and two decimal places', () => {
    expect(formatUsd(0)).toBe('US$0.00')
    expect(formatUsd(1234.567)).toBe('US$1,234.57')
    expect(formatUsd(450.2)).toBe('US$450.20')
    expect(formatCost(49.34)).toBe('US$49.34')
  })

  it('estimates CNY amounts from the USD value at the supplied rate', () => {
    expect(convertUsdCost(49.34, { currency: 'USD', usdToCny: 7.23 })).toBe(49.34)
    expect(convertUsdCost(49.34, { currency: 'CNY', usdToCny: 7.23 })).toBeCloseTo(356.7282, 10)
    expect(convertUsdCost(49.34)).toBe(49.34)
    expect(formatCost(49.34, { currency: 'CNY', usdToCny: 7.23 })).toBe('¥356.73')
    expect(formatCost(49.34, { currency: 'USD', usdToCny: 7.23 })).toBe('US$49.34')
    expect(formatCost(0, { currency: 'CNY', usdToCny: 7.25 })).toBe('¥0.00')
  })

  it('keeps CNY axis labels on whole yuan while tooltips follow the rate precision', () => {
    expect(formatAxisCost(0, { currency: 'CNY', usdToCny: 7.25 })).toBe('¥0')
    expect(formatAxisCost(10, { currency: 'CNY', usdToCny: 7.25 })).toBe('¥10')
    expect(formatAxisCost(1200, { currency: 'CNY', usdToCny: 7.25 })).toBe('¥1,200')
    expect(formatAxisCost(10, { currency: 'CNY', usdToCny: 6.685, usdToCnyFractionDigits: 3 })).toBe('¥10')
    expect(formatCost(10, { currency: 'CNY', usdToCny: 7.25 })).toBe('¥72.50')
    // USD axes keep their previous shape: a bare zero and two decimals.
    expect(formatAxisCost(0, { currency: 'USD', usdToCny: 7.25 })).toBe('0')
    expect(formatAxisCost(50)).toBe('US$50.00')
  })

  it('follows the active rate decimals for CNY amounts', () => {
    expect(formatCost(2, { currency: 'CNY', usdToCny: 7, usdToCnyFractionDigits: 0 })).toBe('¥14')
    expect(formatCost(1, { currency: 'CNY', usdToCny: 6.7, usdToCnyFractionDigits: 1 })).toBe('¥6.7')
    expect(formatCost(1, { currency: 'CNY', usdToCny: 6.685, usdToCnyFractionDigits: 3 })).toBe('¥6.685')
    expect(formatCost(1, { currency: 'CNY', usdToCny: 6.685123, usdToCnyFractionDigits: 6 })).toBe('¥6.685123')
    // Omitting the precision keeps the automatic rate's two decimals.
    expect(formatCost(1, { currency: 'CNY', usdToCny: 6.7 })).toBe('¥6.70')
    // USD is unaffected by the CNY rate precision.
    expect(formatCost(49.34, { currency: 'USD', usdToCny: 6.67, usdToCnyFractionDigits: 0 })).toBe('US$49.34')
    expect(cnyFractionDigits({ currency: 'CNY', usdToCny: 6.67 })).toBe(2)
    expect(cnyFractionDigits({ currency: 'CNY', usdToCny: 6.67, usdToCnyFractionDigits: -2 })).toBe(0)
    expect(cnyFractionDigits({ currency: 'CNY', usdToCny: 6.67, usdToCnyFractionDigits: 9 })).toBe(6)
  })

  it('rounds CNY at the decimal level instead of exposing binary artifacts', () => {
    const display = { currency: 'CNY', usdToCny: 6.67, usdToCnyFractionDigits: 2 } as const
    expect(formatCost(0.5, display)).toBe('¥3.34')
    expect(formatCost(1.5, display)).toBe('¥10.01')
    expect(formatCost(1_234_567.123456, { currency: 'CNY', usdToCny: 1, usdToCnyFractionDigits: 6 }))
      .toBe('¥1,234,567.123456')
    expect(formatCnyPrice(0.25 * 6.67, display)).toBe('1.67')
    expect(formatCnyPrice(6.67, display)).toBe('6.67')
    expect(formatCnyPrice(6.67, { currency: 'CNY', usdToCny: 6.67, usdToCnyFractionDigits: 3 })).toBe('6.670')
  })

  it('keeps tiny non-zero CNY amounts visible at their first significant digit', () => {
    expect(formatCost(0.0001, { currency: 'CNY', usdToCny: 6.67, usdToCnyFractionDigits: 2 })).toBe('¥0.0007')
    expect(formatCnyPrice(0.00001 * 6.685, { currency: 'CNY', usdToCny: 6.685, usdToCnyFractionDigits: 3 })).toBe('0.00007')
    expect(formatCost(0.0001, { currency: 'CNY', usdToCny: 6.67, usdToCnyFractionDigits: 2 })).not.toBe('¥0.00')
  })

  it('keeps Intl sign and grouping behavior for negative amounts', () => {
    expect(formatUsd(-1.5)).toBe('-US$1.50')
    expect(formatCost(-1.5, { currency: 'CNY', usdToCny: 7.25 })).toBe('-¥10.88')
  })

  it('formats whole and compact token counts, promoting units after rounding', () => {
    expect(formatTokens(999)).toBe('999')
    expect(formatTokens(1250)).toBe('1.25K')
    expect(formatTokens(999_999)).toBe('1M')
    expect(formatTokens(2e9)).toBe('2B')
    expect(formatTokens(3e12)).toBe('3T')
  })

  it('formats fractional shares without rounding tiny nonzero shares to zero', () => {
    expect(formatPercent(0)).toBe('0.0%')
    expect(formatPercent(0.0009)).toBe('<0.1%')
    expect(formatPercent(0.001)).toBe('0.1%')
    expect(formatPercent(0.125)).toBe('12.5%')
  })
})
