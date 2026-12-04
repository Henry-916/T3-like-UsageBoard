import { describe, expect, it } from 'vitest'
import { convertUsdCost, formatAxisCost, formatCost, formatPercent, formatTokens, formatUsd } from '../src/shared/usageFormat'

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

  it('keeps CNY axis labels on whole yuan while tooltips keep two decimals', () => {
    expect(formatAxisCost(0, { currency: 'CNY', usdToCny: 7.25 })).toBe('¥0')
    expect(formatAxisCost(10, { currency: 'CNY', usdToCny: 7.25 })).toBe('¥10')
    expect(formatAxisCost(1200, { currency: 'CNY', usdToCny: 7.25 })).toBe('¥1,200')
    expect(formatCost(10, { currency: 'CNY', usdToCny: 7.25 })).toBe('¥72.50')
    // USD axes keep their previous shape: a bare zero and two decimals.
    expect(formatAxisCost(0, { currency: 'USD', usdToCny: 7.25 })).toBe('0')
    expect(formatAxisCost(50)).toBe('US$50.00')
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
