export function formatRate(rate: number, manual = false): string {
  return manual ? String(rate) : rate.toFixed(2)
}

/** Count the stored numeric rate's decimals, including numbers expressed with an exponent. */
export function rateFractionDigits(manualRate: number | null): number {
  if (manualRate === null) return 2
  const [mantissa, exponent = '0'] = String(manualRate).split('e')
  const decimals = mantissa.split('.')[1]?.length ?? 0
  return Math.min(6, Math.max(0, decimals - Number(exponent)))
}
