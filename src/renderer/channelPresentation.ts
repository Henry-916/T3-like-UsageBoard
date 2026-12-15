import type {
  AnyChannelDefinition, ChannelCatalogEntry, ChannelCurrency, ChannelDefinition, ChannelIssue,
  ChannelInstanceState, ChannelPluginCategory, ChannelsReport, LocalLedgerInstanceConfig, QuotaMetric
} from '../shared/channelTypes'
import { isLocalUsageLedgerDefinition } from '../shared/channelTypes'

/**
 * SPEC 025 §2.5 — renderer-side projections for external channels.
 *
 * Amounts stay decimal integer cent strings end to end: every sum runs on `BigInt` and the
 * rendered value is formatted from an integer, never from a float. A missing reading is `—`,
 * never `¥0.00`, so "failed to read" and "genuinely empty" stay distinguishable.
 */

export const channelCurrencySymbols: Record<ChannelCurrency, string> = { CNY: '¥', USD: '$' }

/* --------------------------------------------------------------------------------------------
 * SPEC 026 §3.3 — definition branches
 *
 * `ChannelDefinition` stays the remote (network) branch; the local no-network branch is tagged
 * with `kind: 'local_usage_ledger'`. Nothing here parses a definition: the panels only read it.
 * ------------------------------------------------------------------------------------------ */

/** The local no-network branch of the shared definition union. */
export type LocalLedgerChannelDefinition = Extract<AnyChannelDefinition, { kind: 'local_usage_ledger' }>

export function isLocalChannelDefinition(
  definition: AnyChannelDefinition
): definition is LocalLedgerChannelDefinition {
  return isLocalUsageLedgerDefinition(definition)
}

/* --------------------------------------------------------------------------------------------
 * SPEC 030 §2.4 — channel icons travel as verified `data:` URLs keyed by channel id.
 *
 * A report from an older preload carries no map at all, so every reader goes through this one
 * projection instead of indexing the field directly.
 * ------------------------------------------------------------------------------------------ */

export type ChannelIconMap = Readonly<Record<string, string>>

/** `ChannelsReport.channelIcons`; an older preload that sends none yields an empty map. */
export function channelIconMap(report: ChannelsReport | null | undefined): ChannelIconMap {
  return report?.channelIcons ?? {}
}

/** The one icon URL of a channel; `undefined` until a verified icon is on this machine. */
export function channelIconUrl(
  report: ChannelsReport | null | undefined, channelId: string | null | undefined
): string | undefined {
  if (!channelId) return undefined
  const url = channelIconMap(report)[channelId]
  return typeof url === 'string' && url.length > 0 ? url : undefined
}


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

export function channelKind(definition: AnyChannelDefinition): 'wallet' | 'vouchers' {
  return !isLocalChannelDefinition(definition) && definition.mapping.kind === 'aliyun_cash_coupons'
    ? 'vouchers'
    : 'wallet'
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
  definition: AnyChannelDefinition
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
  /** SPEC 030 §2.4 — the channel's own verified icon; absent when the host has none. */
  iconUrl?: string
}

/** One provider-filter entry per enabled external channel definition. */
export function channelFilterItems(report: ChannelsReport | null): ChannelFilterItem[] {
  const icons = channelIconMap(report)
  return buildChannelGroups(report, state => state.enabled).map(group => {
    const iconUrl = icons[group.channelId]
    return {
      channelId: group.channelId,
      label: group.definition.name,
      ...(iconUrl ? { iconUrl } : {})
    }
  })
}

export interface ChannelAccountRow {
  state: ChannelInstanceState
  kind: 'wallet' | 'vouchers'
  /** False only when no metric has ever been read; an empty voucher list still has a reading. */
  hasReading: boolean
  /** SPEC 026 §3.3 — a local ledger reading is computed on this machine, never read upstream. */
  estimated: boolean
  walletLines: ChannelCurrencyTotal[]
  voucherTotalCents: string | null
  voucherCount: number
  /** `总余额 / 总面额` as a 0–100 number, or null without a positive nominal total. */
  voucherRatioPercent: number | null
  voucherEarliestExpiry: string | null
}

/** `estimated` only ever arrives on a host-computed local ledger reading. */
export function channelMetricEstimated(metric: QuotaMetric | null | undefined): boolean {
  return metric?.kind === 'wallet_balance' && metric.estimated === true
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

export function channelAccountRow(state: ChannelInstanceState, definition: AnyChannelDefinition): ChannelAccountRow {
  const kind = channelKind(definition)
  const metric = matchingMetric(state, kind)
  if (!metric) {
    return {
      state,
      kind,
      hasReading: false,
      estimated: false,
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
      estimated: channelMetricEstimated(metric),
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
    estimated: false,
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

const issueMessages: Record<string, string> = {
  auth_failed: '凭据验证失败，请检查或重新填写密钥。',
  permission_denied: '凭据没有读取余额的权限，请按说明配置最小权限。',
  rate_limited: '请求过于频繁，请稍后重试。',
  service_unavailable: '服务暂时不可用，请稍后重试。',
  channel_unavailable: '渠道规则暂不可用，账号信息已保留。',
  channel_revoked: '该渠道已停用，账号信息已保留',
  invalid_data: '返回的余额数据无法识别，请稍后重试。',
  network_error: '网络连接失败，请检查网络后重试。',
  decrypt_failed: '无法解密已保存的凭据，请重新填写密钥。',
  policy_denied: '请求被安全策略拦截。',
  /** SPEC 026 §3.3 — a local ledger that cannot be computed is never shown as a balance. */
  insufficient_usage: '用量不足，暂时无法估算',
  unknown: '读取失败，请稍后重试。'
}

/** Safe guidance built from the error code only — upstream messages never reach the UI. */
export function channelIssueMessage(issue: ChannelIssue | null | undefined): string {
  if (!issue) return ''
  if (issue.code === 'rate_limited' && issue.retryAfterSec !== undefined) {
    return `请求过于频繁，请约 ${Math.max(1, Math.round(issue.retryAfterSec))} 秒后重试。`
  }
  return issueMessages[issue.code] ?? issueMessages.unknown
}

/** The one empty-reading line; a local ledger says why nothing can be estimated. */
export function channelEmptyAmountText(state: ChannelInstanceState): string {
  return state.issue?.code === 'insufficient_usage'
    ? '用量不足，暂时无法估算'
    : '暂无有效余额'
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
  if (!row.hasReading) return channelEmptyAmountText(row.state)
  if (row.kind === 'wallet') {
    return row.walletLines.length > 0
      ? row.walletLines.map(line => formatChannelMoney(line.totalCents, line.currency)).join(' · ')
      : channelEmptyAmountText(row.state)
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
  return channelKind(group.definition) === 'wallet' && group.states.length === 1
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

export function channelRowCaption(row: ChannelAccountRow, definition: AnyChannelDefinition): string {
  const parts = [row.state.source === 'env'
    ? `来自环境变量（${row.state.displayName}）`
    : row.state.displayName]
  if (row.kind === 'wallet') {
    parts.push(row.hasReading
      ? `${row.walletLines.map(line => formatChannelMoney(line.totalCents, line.currency)).join('，')}`
      : channelEmptyAmountText(row.state))
  } else if (row.hasReading) {
    parts.push(`可用券 ${formatChannelMoney(row.voucherTotalCents ?? '0', 'CNY')}`)
    const expires = channelLocalDate(row.voucherEarliestExpiry)
    if (expires) parts.push(`最早到期 ${expires}`)
    if (row.voucherCount === 0) parts.push('无可用券')
  } else {
    parts.push(channelEmptyAmountText(row.state))
  }
  if (row.estimated && row.hasReading) parts.push('估算余额')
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

/* --------------------------------------------------------------------------------------------
 * SPEC 026 §4 — the 插件市场 surface: catalog, installed records and the registry status.
 *
 * All copy lives here so the panel only arranges it. Nothing in this section invents a state:
 * an absent field is rendered as absent, never as an optimistic default.
 * ------------------------------------------------------------------------------------------ */

/** The registry section of the report; `null` only while an older preload is in use. */
export type ChannelRegistryInfo = ChannelsReport['registry']

export type ChannelSourceKind = 'bundled' | 'registry' | 'local'

const channelSourceLabels: Record<ChannelSourceKind, string> = {
  bundled: '内置',
  registry: '市场',
  local: '本地'
}

/** `内置` / `市场` / `本地`; an unknown source stays blank rather than guessing. */
export function channelSourceLabel(source: string): string {
  return (channelSourceLabels as Record<string, string>)[source] ?? ''
}

/** `尚未检查` or `上次检查：今天 14:30` / `上次检查：12-13 14:30`. */
export function channelCheckText(lastCheckedAt: string | null | undefined, now = Date.now()): string {
  const date = localParts(lastCheckedAt)
  if (!date) return '尚未检查'
  const current = new Date(now)
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  const sameDay = date.getFullYear() === current.getFullYear() &&
    date.getMonth() === current.getMonth() && date.getDate() === current.getDate()
  const day = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  const stamp = date.getFullYear() === current.getFullYear() ? day : `${date.getFullYear()}-${day}`
  return `上次检查：${sameDay ? '今天' : stamp} ${time}`
}

/** The result line of one manual check; `null` while idle or still checking. */
export function registryResultText(registry: ChannelRegistryInfo | null | undefined): string | null {
  switch (registry?.status) {
    case 'ok':
      return (registry.updatedCount ?? 0) > 0 ? `已更新 ${registry.updatedCount} 个渠道` : '已是最新'
    case 'partial':
      return '部分渠道未更新，已保留原版本'
    case 'error':
      return '暂时无法检查更新，仍可使用已安装的渠道'
    default:
      return null
  }
}

/** A catalog row that cannot be installed says why; an installable one adds nothing. */
export function catalogStatusText(entry: { status?: string } | null | undefined): string | null {
  if (entry?.status === 'incompatible') return '当前版本不支持该渠道'
  if (entry?.status === 'revoked') return '该渠道已停用'
  return null
}

/** An installed row whose rule is revoked or missing keeps its accounts and says so. */
export function installedStatusText(record: { status?: string } | null | undefined): string | null {
  if (record?.status === 'revoked') return '该渠道已停用，账号信息已保留'
  if (record?.status === 'unavailable') return '规则文件暂时不可用，已保留原账号'
  return null
}

/* --------------------------------------------------------------------------------------------
 * SPEC 030 §2.4 — the 插件市场 surface: one row model for both tabs plus the search filter.
 *
 * A row never invents copy: an entry without an introduction simply has none, and a row with
 * nothing to explain carries no status line.
 * ------------------------------------------------------------------------------------------ */

/** The one-line introduction a signed entry ships; `null` when it carries none. */
export function channelDescription(entry: ChannelCatalogEntry | null | undefined): string | null {
  const value = entry?.description
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/** SPEC 032 §2.3 — the plugin author a signed entry names; `null` when it names none. */
export function channelAuthor(entry: ChannelCatalogEntry | null | undefined): string | null {
  const value = entry?.author
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

const channelCategoryLabels: Record<ChannelPluginCategory, string> = {
  'external-channel': '其他账号'
}

/** SPEC 032 §2.3 — the pill next to the plugin name; `null` for an entry that declares no type. */
export function channelCategoryLabel(
  category: ChannelPluginCategory | null | undefined
): string | null {
  if (!category) return null
  return (channelCategoryLabels as Record<string, string>)[category] ?? null
}

export type ChannelMarketTab = 'market' | 'installed'

export interface ChannelMarketRow {
  id: string
  name: string
  version: string
  /** `null` when the entry ships no introduction, so the row stays short. */
  description: string | null
  /** SPEC 032 §2.3 — the signed author, shown in the metadata line; `null` when absent. */
  author: string | null
  /** SPEC 032 §2.3 — `外部渠道` and friends, drawn as a pill next to the name. */
  categoryLabel: string | null
  source: string
  installed: boolean
  /** The reason line under the name; `null` when there is nothing to explain. */
  statusText: string | null
  installable: boolean
  /** The locked catalog row handed to the install dialog; `null` without a directory entry. */
  entry: ChannelCatalogEntry | null
  iconUrl: string | null
}

/** 插件市场: every catalog entry, with the installed ones marked instead of hidden. */
export function channelMarketRows(report: ChannelsReport | null | undefined): ChannelMarketRow[] {
  const icons = channelIconMap(report)
  const installedIds = new Set([
    ...(report?.installed ?? []).map(record => record.id),
    ...(report?.installedChannelIds ?? [])
  ])
  return (report?.catalog ?? []).map(entry => {
    const installed = installedIds.has(entry.id)
    return {
      id: entry.id,
      name: entry.name,
      version: entry.version,
      description: channelDescription(entry),
      author: channelAuthor(entry),
      categoryLabel: channelCategoryLabel(entry.category),
      source: entry.source,
      installed,
      statusText: catalogStatusText(entry),
      installable: !installed && entry.status === 'available',
      entry,
      iconUrl: icons[entry.id] ?? null
    }
  })
}

/** 已安装: the local records, each keeping the source pill the panel shows next to it. */
export function channelInstalledRows(report: ChannelsReport | null | undefined): ChannelMarketRow[] {
  const icons = channelIconMap(report)
  const catalogById = new Map((report?.catalog ?? []).map(entry => [entry.id, entry]))
  return (report?.installed ?? []).map(record => {
    const entry = catalogById.get(record.id) ?? null
    return {
      id: record.id,
      name: record.name,
      version: record.version,
      description: channelDescription(entry),
      author: channelAuthor(entry),
      categoryLabel: channelCategoryLabel(entry?.category),
      source: record.source,
      installed: true,
      statusText: installedStatusText(record),
      installable: false,
      entry,
      iconUrl: icons[record.id] ?? null
    }
  })
}

/** Case-insensitive `name` / `id` / `description` / author / type match; a blank query keeps every row. */
export function filterChannelRows(
  rows: readonly ChannelMarketRow[], query: string
): ChannelMarketRow[] {
  const needle = query.trim().toLocaleLowerCase()
  if (!needle) return [...rows]
  return rows.filter(row => [row.name, row.id, row.description ?? '', row.author ?? '', row.categoryLabel ?? '']
    .some(value => value.toLocaleLowerCase().includes(needle)))
}

export interface ChannelPermissionSummary {
  url: string
  method: string
  authType: string
  credentialKeys: string[]
}

/** The permission fields are read structurally: local copy never needs their exact schema. */
type PermissionView = {
  url?: unknown
  method?: unknown
  authType?: unknown
  credentialKey?: unknown
  credentialKeys?: unknown
}

function permissionCredentialKeys(value: PermissionView): string[] {
  if (Array.isArray(value.credentialKeys)) {
    return value.credentialKeys.filter((key): key is string => typeof key === 'string')
  }
  return typeof value.credentialKey === 'string' ? [value.credentialKey] : []
}

/**
 * The permission summary of the install dialog: the exact request address and the credential
 * fields. The catalog row's own `permissions` is authoritative; a known definition is only a
 * fallback for bundled entries.
 */
export function channelPermissionSummary(
  entry: Pick<ChannelCatalogEntry, 'permissions' | 'grant'> | null | undefined,
  definition?: AnyChannelDefinition | null
): ChannelPermissionSummary | null {
  const permissions = entry?.permissions as PermissionView | undefined
  if (permissions && typeof permissions.url === 'string') {
    return {
      url: permissions.url,
      method: typeof permissions.method === 'string' ? permissions.method : 'GET',
      authType: typeof permissions.authType === 'string' ? permissions.authType : 'bearer',
      credentialKeys: permissionCredentialKeys(permissions)
    }
  }
  if (entry?.grant) {
    return {
      url: entry.grant.url,
      method: entry.grant.method,
      authType: entry.grant.authType,
      credentialKeys: [entry.grant.credentialKey]
    }
  }
  if (definition && !isLocalChannelDefinition(definition)) {
    const request = definition.requests[0]
    const credentialKeys = definition.auth.type === 'bearer'
      ? [definition.auth.credentialKey]
      : [definition.auth.accessKeyIdKey]
    if (request) {
      return { url: request.url, method: request.method, authType: definition.auth.type, credentialKeys }
    }
  }
  return null
}

/** `registry_entry_changed` means the dialog content moved on: refresh it and ask again. */
export function isRegistryEntryChanged(error: unknown): boolean {
  return error instanceof Error && error.message.includes('registry_entry_changed')
}

/** SPEC 026 §4 — the two uninstall guards have their own, actionable copy. */
export function uninstallErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  if (message.includes('has_manual_instances')) return '请先删除该渠道下的账号。'
  if (message.includes('has_env_instance')) return '检测到环境变量账号，请先移除对应环境变量并重启应用。'
  return '卸载失败，请稍后重试。'
}

/* --------------------------------------------------------------------------------------------
 * SPEC 026 §3.3 — local ledger instance form values (integer cents in, integer cents out)
 * ------------------------------------------------------------------------------------------ */

export type ChannelLedgerConfig = LocalLedgerInstanceConfig

/** The stored non-secret ledger config of a local instance, or `null` for a network account. */
export function channelLedgerConfig(state: ChannelInstanceState | null | undefined): ChannelLedgerConfig | null {
  const config = state?.ledgerConfig
  if (!config) return null
  return { startedAt: config.startedAt, initialBalanceCents: config.initialBalanceCents }
}

/** `10000` → `100.00` for the balance input; anything else is left blank. */
export function ledgerBalanceInput(cents: string | null | undefined): string {
  const value = toCents(cents)
  if (value === null || value < 0n) return ''
  return `${value / 100n}.${(value % 100n).toString().padStart(2, '0')}`
}

/** `100.00` → `10000` cents without a float; `null` for a malformed or negative amount. */
export function ledgerBalanceCents(value: string): string | null {
  const match = /^\s*(\d{1,12})(?:\.(\d{0,2}))?\s*$/.exec(value)
  if (!match) return null
  const fraction = (match[2] ?? '').padEnd(2, '0')
  return (BigInt(match[1]) * 100n + BigInt(fraction || '0')).toString()
}

/** ISO → the local `YYYY-MM-DDTHH:mm` a `datetime-local` input expects. */
export function ledgerDateTimeInput(value: string | null | undefined): string {
  const date = localParts(value)
  if (!date) return ''
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** `datetime-local` value → ISO; `null` when the field is empty or not a real time. */
export function ledgerStartedAtIso(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null
  const at = Date.parse(value)
  return Number.isFinite(at) ? new Date(at).toISOString() : null
}

/* --------------------------------------------------------------------------------------------
 * SPEC 026 §3.2 — a guide link outside the host allowlist is plain text, never a button.
 * This mirrors `src/main/accounts/externalUrl.ts`; the bridge still decides what opens.
 * ------------------------------------------------------------------------------------------ */

const channelGuideHosts = new Set([
  'accounts.google.com', 'antigravity.google', 'auth.openai.com', 'chatgpt.com', 'github.com',
  'ram.console.aliyun.com'
])

export function channelGuideLinkOpenable(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password &&
      channelGuideHosts.has(parsed.hostname)
  } catch {
    return false
  }
}
