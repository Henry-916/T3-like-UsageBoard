/**
 * One rate format for the title-bar tooltip and the preferences page, so both
 * always agree. Rates people type are usually two decimals, but tiny manual
 * rates keep their significant digits instead of rounding to zero.
 */
export function formatRate(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return '0'
  // Two decimals above 1 (the shape people type); small manual rates keep four
  // significant digits instead of rounding to 0.00.
  const text = rate >= 1 ? rate.toFixed(2) : rate.toPrecision(4)
  if (!text.includes('.')) return text
  return text.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')
}
