import type {
  ChannelCurrency, ChannelDefinition, ChannelErrorCode, ChannelIssue, ChannelInstanceState,
  ChannelsReport, QuotaMetric
} from '../shared/channelTypes'

/**
 * SPEC 025 §2.5 — renderer-side projections for external channels.
 *
 * Amounts stay decimal integer cent strings end to end: every sum runs on `BigInt` and the
 * rendered value is formatted from an integer, never from a float. A missing reading is `—`,
 * never `¥0.00`, so "failed to read" and "genuinely empty" stay distinguishable.
 */

export const channelCurrencySymbols: Record<ChannelCurrency, string> = { CNY: '¥', USD: '$' }

const integerCents = /^-?\d+$/

function toCents(value: string | null | undefined): bigint | null {
  if (value === null || value === undefined || !integerCents.test(value)) return null
  try {
    return BigInt(value)
  } catch {
    return null
  }
}

function formatIntegerCents(cents: bigint): string {
  const negative = cents < 0n
  const absolute = negative ? -cents : cents
  const whole = (absolute / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  const fraction = (absolute % 100n).toString().padStart(2, '0')
  return `${negative ? '-' : ''}${whole}.${fraction}`
}

/** `¥88.00` / `$48.20`; `—` when the value is absent or not an integer cent string. */
export function formatChannelMoney(value: string | null | undefined, currency: ChannelCurrency): string {
  const cents = toCents(value)
  if (cents === null) return '—'
  const negative = cents < 0n
  return `${negative ? '-' : ''}${channelCurrencySymbols[currency]}${formatIntegerCents(negative ? -cents : cents)}`
}

export interface ChannelCurrencyTotal {
  currency: ChannelCurrency
  totalCents: string
}

/** Wallet totals per currency. Currencies are never converted or summed together. */
export function walletCurrencyTotals(metric: QuotaMetric | null): ChannelCurrencyTotal[] {
  if (!metric || metric.kind !== 'wallet_balance') return []
  const totals = new Map<ChannelCurrency, bigint>()
  for (const balance of metric.balances) {
    const cents = toCents(balance.totalCents)
    if (cents === null) continue
    totals.set(balance.currency, (totals.get(balance.currency) ?? 0n) + cents)
  }
  return (['CNY', 'USD'] as const)
    .filter(currency => totals.has(currency))
    .map(currency => ({ currency, totalCents: totals.get(currency)!.toString() }))
}

export type ChannelAggregateStatus = 'complete' | 'stale' | 'incomplete'

export interface ChannelAggregate {
  kind: 'wallet' | 'vouchers'
  /** Wallet totals across instances that currently hold a valid wallet reading. */
  walletTotals: ChannelCurrencyTotal[]
  /** Voucher balance across instances that currently hold a valid voucher reading. */
  voucherTotalCents: string | null
  /** `incomplete` = a configured instance has no reading; `stale` = every reading is cached. */
  status: ChannelAggregateStatus
}

export function channelKind(definition: ChannelDefinition): 'wallet' | 'vouchers' {
  return definition.mapping.kind === 'aliyun_cash_coupons' ? 'vouchers' : 'wallet'
}

function matchingMetric(state: ChannelInstanceState, kind: 'wallet' | 'vouchers') {
  if (!state.metric) return null
  return kind === 'wallet'
    ? state.metric.kind === 'wallet_balance' ? state.metric : null
    : state.metric.kind === 'expiring_vouchers' ? state.metric : null
}

/**
 * The left-column totals: only enabled instances with a valid metric of the channel's kind
 * contribute. A missing reading is excluded (never treated as zero) and marks the total as
 * partial, so the caller can render `—` or `部分异常` instead of a misleading amount.
 */
export function channelAggregate(group: ChannelGroup): ChannelAggregate {
  const kind = channelKind(group.definition)
  const metrics = group.states
    .map(state => matchingMetric(state, kind))
    .filter((metric): metric is QuotaMetric => metric !== null)
  const missing = metrics.length < group.states.length
  const stale = group.states.some(state => state.stale)

  if (kind === 'wallet') {
    const totals = new Map<ChannelCurrency, bigint>()
    for (const metric of metrics) {
      if (metric.kind !== 'wallet_balance') continue
      for (const balance of metric.balances) {
        const cents = toCents(balance.totalCents)
        if (cents === null) continue
        totals.set(balance.currency, (totals.get(balance.currency) ?? 0n) + cents)
      }
    }
    return {
      kind,
      walletTotals: (['CNY', 'USD'] as const)
        .filter(currency => totals.has(currency))
        .map(currency => ({ currency, totalCents: totals.get(currency)!.toString() })),
      voucherTotalCents: null,
      status: missing ? 'incomplete' : stale ? 'stale' : 'complete'
    }
  }

  let total = 0n
  for (const metric of metrics) {
    if (metric.kind !== 'expiring_vouchers') continue
    const cents = toCents(metric.totalBalanceCents)
    if (cents !== null) total += cents
  }
  return {
    kind,
    walletTotals: [],
    voucherTotalCents: metrics.length > 0 ? total.toString() : null,
    status: missing ? 'incomplete' : stale ? 'stale' : 'complete'
  }
}

export const channelAggregateStatusLabels: Record<Exclude<ChannelAggregateStatus, 'complete'>, string> = {
  stale: '部分过期',
  incomplete: '部分异常'
}

export const channelAggregateScopeHint = '已配置实例合计'

export interface ChannelGroup {
  channelId: string
  definition: ChannelDefinition
  /** Enabled instances in display order; `hiddenChannels` never filters inside a group. */
  states: ChannelInstanceState[]
}

function buildChannelGroups(
  report: ChannelsReport | null, include: (state: ChannelInstanceState) => boolean
): ChannelGroup[] {
  if (!report) return []
  const definitions = new Map(report.definitions.map(definition => [definition.id, definition]))
  const installed = new Set(
    report.installedChannelIds.length > 0 ? report.installedChannelIds : report.definitions.map(definition => definition.id)
  )
  const byChannel = new Map<string, ChannelInstanceState[]>()
  for (const state of report.states) {
    if (!include(state) || !installed.has(state.channelId) || !definitions.has(state.channelId)) continue
    const group = byChannel.get(state.channelId) ?? []
    group.push(state)
    byChannel.set(state.channelId, group)
  }
  return report.definitions
    .filter(definition => installed.has(definition.id) && byChannel.has(definition.id))
    .map(definition => ({
      channelId: definition.id,
      definition,
      states: [...byChannel.get(definition.id)!].sort((a, b) =>
        a.displayName.localeCompare(b.displayName, 'zh-CN') || a.instanceId.localeCompare(b.instanceId))
    }))
}

/** Main panel: enabled channels the provider filter has not hidden (hiddenChannels stores channel ids). */
export function visibleChannelGroups(
  report: ChannelsReport | null, hiddenChannels: ReadonlySet<string>
): ChannelGroup[] {
  return buildChannelGroups(report, state => state.enabled && !hiddenChannels.has(state.channelId))
}

/** Tray: independent of the provider filter; only `enabled && pinToTray` instances. */
export function pinnedChannelGroups(report: ChannelsReport | null): ChannelGroup[] {
  return buildChannelGroups(report, state => state.enabled && state.pinToTray)
}

export interface ChannelFilterItem {
  channelId: string
  label: string
  definition: ChannelDefinition
}

/** One provider-filter entry per enabled external channel definition. */
export function channelFilterItems(report: ChannelsReport | null): ChannelFilterItem[] {
  return buildChannelGroups(report, state => state.enabled).map(group => ({
    channelId: group.channelId,
    label: group.definition.name,
    definition: group.definition
  }))
}

export interface ChannelAccountRow {
  state: ChannelInstanceState
  kind: 'wallet' | 'vouchers'
  /** False only when no metric has ever been read; an empty voucher list still has a reading. */
  hasReading: boolean
  walletLines: ChannelCurrencyTotal[]
  voucherTotalCents: string | null
  voucherCount: number
  /** `总余额 / 总面额` as a 0–100 number, or null without a positive nominal total. */
  voucherRatioPercent: number | null
  voucherEarliestExpiry: string | null
}

export function channelEarliestExpiry(metric: QuotaMetric | null): string | null {
  if (!metric || metric.kind !== 'expiring_vouchers') return null
  let earliest: number | null = null
  let value: string | null = null
  for (const item of metric.items) {
    const at = Date.parse(item.expiresAt)
    if (!Number.isFinite(at)) continue
    if (earliest === null || at < earliest) {
      earliest = at
      value = item.expiresAt
    }
  }
  return value
}

export function channelVoucherRatio(metric: QuotaMetric | null): number | null {
  if (!metric || metric.kind !== 'expiring_vouchers') return null
  const nominal = toCents(metric.totalNominalCents)
  const balance = toCents(metric.totalBalanceCents)
  if (nominal === null || balance === null || nominal <= 0n) return null
  const percent = Number((balance * 10_000n) / nominal) / 100
  return Math.max(0, Math.min(100, percent))
}

export function channelAccountRow(state: ChannelInstanceState, definition: ChannelDefinition): ChannelAccountRow {
  const kind = channelKind(definition)
  const metric = matchingMetric(state, kind)
  if (!metric) {
    return {
      state,
      kind,
      hasReading: false,
      walletLines: [],
      voucherTotalCents: null,
      voucherCount: 0,
      voucherRatioPercent: null,
      voucherEarliestExpiry: null
    }
  }
  if (kind === 'wallet') {
    return {
      state,
      kind,
      hasReading: true,
      walletLines: walletCurrencyTotals(metric),
      voucherTotalCents: null,
      voucherCount: 0,
      voucherRatioPercent: null,
      voucherEarliestExpiry: null
    }
  }
  return {
    state,
    kind,
    hasReading: true,
    walletLines: [],
    voucherTotalCents: metric.kind === 'expiring_vouchers' ? metric.totalBalanceCents : '0',
    voucherCount: metric.kind === 'expiring_vouchers' ? metric.items.length : 0,
    voucherRatioPercent: channelVoucherRatio(metric),
    voucherEarliestExpiry: channelEarliestExpiry(metric)
  }
}

function localParts(value: string | null | undefined): Date | null {
  if (!value) return null
  const at = Date.parse(value)
  return Number.isFinite(at) ? new Date(at) : null
}

const pad = (value: number) => String(value).padStart(2, '0')

/** Local time zone `YYYY-MM-DD`; the one expiry format shared by panel, details and tray. */
export function channelLocalDate(value: string | null | undefined): string | null {
  const date = localParts(value)
  return date ? `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` : null
}

/**
 * SPEC 027 §4 — `更新于 17:43` for today, `更新于 12-13 17:43` in the same year and
 * `更新于 2025-12-13 17:43` across years. Nothing is invented when no read succeeded.
 */
export function channelUpdatedText(value: string | null | undefined, now = Date.now()): string | null {
  const date = localParts(value)
  if (!date) return null
  const current = new Date(now)
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  const sameDay = date.getFullYear() === current.getFullYear() &&
    date.getMonth() === current.getMonth() && date.getDate() === current.getDate()
  if (sameDay) return `更新于 ${time}`
  const day = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  return `更新于 ${date.getFullYear() === current.getFullYear() ? day : `${date.getFullYear()}-${day}`} ${time}`
}

const issueMessages: Record<ChannelErrorCode, string> = {
  auth_failed: '凭据验证失败，请检查或重新填写密钥。',
  permission_denied: '凭据没有读取余额的权限，请按说明配置最小权限。',
  rate_limited: '请求过于频繁，请稍后重试。',
  service_unavailable: '服务暂时不可用，请稍后重试。',
  invalid_data: '返回的余额数据无法识别，请稍后重试。',
  network_error: '网络连接失败，请检查网络后重试。',
  decrypt_failed: '无法解密已保存的凭据，请重新填写密钥。',
  policy_denied: '请求被安全策略拦截。',
  unknown: '读取失败，请稍后重试。'
}

/** Safe guidance built from the error code only — upstream messages never reach the UI. */
export function channelIssueMessage(issue: ChannelIssue | null | undefined): string {
  if (!issue) return ''
  if (issue.code === 'rate_limited' && issue.retryAfterSec !== undefined) {
    return `请求过于频繁，请约 ${Math.max(1, Math.round(issue.retryAfterSec))} 秒后重试。`
  }
  return issueMessages[issue.code]
}

export interface ChannelWalletDetail {
  currency: ChannelCurrency
  totalCents: string
  cashCents?: string
  grantCents?: string
}

export function channelWalletDetails(metric: QuotaMetric | null): ChannelWalletDetail[] {
  if (!metric || metric.kind !== 'wallet_balance') return []
  return (['CNY', 'USD'] as const).flatMap(currency => metric.balances
    .filter(balance => balance.currency === currency)
    .map(balance => ({
      currency,
      totalCents: balance.totalCents,
      ...(balance.cashCents !== undefined ? { cashCents: balance.cashCents } : {}),
      ...(balance.grantCents !== undefined ? { grantCents: balance.grantCents } : {})
    })))
}

export function channelWalletAvailable(metric: QuotaMetric | null): boolean | undefined {
  return metric && metric.kind === 'wallet_balance' ? metric.available : undefined
}

export interface ChannelVoucherDetail {
  balanceCents: string
  nominalCents: string
  expiresAt: string
  expiresOn: string | null
  description?: string
}

/**
 * All currently valid vouchers, soonest expiry first. The engine still parses
 * `ApplicableProducts`; SPEC 027 §4 only drops it from the details popover.
 */
export function channelVoucherDetails(metric: QuotaMetric | null): ChannelVoucherDetail[] {
  if (!metric || metric.kind !== 'expiring_vouchers') return []
  return metric.items
    .map(item => ({ item, at: Date.parse(item.expiresAt) }))
    .sort((a, b) => {
      const aAt = Number.isFinite(a.at) ? a.at : Number.POSITIVE_INFINITY
      const bAt = Number.isFinite(b.at) ? b.at : Number.POSITIVE_INFINITY
      return aAt - bAt
    })
    .map(({ item }) => ({
      balanceCents: item.balanceCents,
      nominalCents: item.nominalCents,
      expiresAt: item.expiresAt,
      expiresOn: channelLocalDate(item.expiresAt),
      ...(item.description ? { description: item.description } : {})
    }))
}

/** The main-panel amount for one account cell; `暂无有效余额` only when no reading exists. */
export function channelRowAmountText(row: ChannelAccountRow): string {
  if (!row.hasReading) return '暂无有效余额'
  if (row.kind === 'wallet') {
    return row.walletLines.length > 0
      ? row.walletLines.map(line => formatChannelMoney(line.totalCents, line.currency)).join(' · ')
      : '暂无有效余额'
  }
  return formatChannelMoney(row.voucherTotalCents ?? '0', 'CNY')
}

/** The tray amount: `—` when the first read failed, so the compact row never invents a balance. */
export function trayChannelAmountText(row: ChannelAccountRow): string {
  if (!row.hasReading) return '—'
  if (row.kind === 'wallet') {
    return row.walletLines.length > 0
      ? row.walletLines.map(line => formatChannelMoney(line.totalCents, line.currency)).join(' · ')
      : '—'
  }
  return formatChannelMoney(row.voucherTotalCents ?? '0', 'CNY')
}

export function trayChannelDateText(row: ChannelAccountRow): string {
  if (row.kind !== 'vouchers' || !row.hasReading) return '—'
  return channelLocalDate(row.voucherEarliestExpiry) ?? '—'
}

/**
 * SPEC 027 §2 — a host-discovered env account shows 「来自环境变量」 everywhere while the
 * variable name stays reachable as the tooltip and the accessible description.
 * Manual accounts are never rewritten, even when they share the same name.
 */
export interface ChannelAccountName {
  text: string
  full: string
  env: boolean
}

export function channelAccountName(state: ChannelInstanceState): ChannelAccountName {
  const env = state.source === 'env'
  return { text: env ? '来自环境变量' : state.displayName, full: state.displayName, env }
}

/** SPEC 027 §1.1 — one enabled wallet account uses the focused balance layout. */
export function isSingleWalletGroup(group: ChannelGroup): boolean {
  return group.definition.mapping.kind === 'wallet_balance' && group.states.length === 1
}

/**
 * SPEC 027 §2 — the tray must show the full variable name on hover even when
 * 「来自环境变量」 is short enough not to be truncated.
 */
export interface ChannelNameTooltip {
  text: string
  onlyIfTruncated: boolean
}

export function trayChannelNameTooltip(state: ChannelInstanceState, issue = ''): ChannelNameTooltip {
  const accountName = channelAccountName(state)
  return {
    text: issue ? `${accountName.full} · ${issue}` : accountName.full,
    onlyIfTruncated: !issue && !accountName.env
  }
}

export function channelAccountLabel(state: ChannelInstanceState, definition: ChannelDefinition): string {
  return `${definition.name} · ${state.displayName}`
}

export function channelRowCaption(row: ChannelAccountRow, definition: ChannelDefinition): string {
  const parts = [row.state.source === 'env'
    ? `来自环境变量（${row.state.displayName}）`
    : row.state.displayName]
  if (row.kind === 'wallet') {
    parts.push(row.hasReading
      ? `${row.walletLines.map(line => formatChannelMoney(line.totalCents, line.currency)).join('，')}`
      : '暂无有效余额')
  } else if (row.hasReading) {
    parts.push(`可用券 ${formatChannelMoney(row.voucherTotalCents ?? '0', 'CNY')}`)
    const expires = channelLocalDate(row.voucherEarliestExpiry)
    if (expires) parts.push(`最早到期 ${expires}`)
    if (row.voucherCount === 0) parts.push('无可用券')
  } else {
    parts.push('暂无有效余额')
  }
  if (row.state.stale) parts.push('缓存数据')
  if (row.state.issue) parts.push(channelIssueMessage(row.state.issue))
  return `${definition.name}，${parts.join('，')}`
}

export function channelGroupCaption(group: ChannelGroup): string {
  const status = channelAggregate(group).status
  return status === 'complete'
    ? group.definition.name
    : `${group.definition.name}，${channelAggregateStatusLabels[status]}`
}
