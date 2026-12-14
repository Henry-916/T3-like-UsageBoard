import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChannelDefinition, ChannelInstanceState, ChannelsReport, QuotaMetric } from '../src/shared/channelTypes'
import type { LimitsReport } from '../src/shared/limitsTypes'
import type { UsageProviderKind } from '../src/shared/types'
import { SettingsDialog } from '../src/renderer/components/SettingsDialog'
import { ExternalChannelsPanel } from '../src/renderer/components/ExternalChannelsPanel'
import { LimitsView } from '../src/renderer/components/LimitsView'
import { TopBar } from '../src/renderer/components/TopBar'
import { TrayPanel } from '../src/renderer/components/TrayPanel'
import {
  channelIssueMessage, channelLocalDate, channelTrayDate, formatChannelMoney
} from '../src/renderer/channelPresentation'

/**
 * SPEC 025 §4.4 — renderer UI contract:
 * - provider filter: local four only outside the account view, external channels on it, and an
 *   independent `hiddenChannels` write;
 * - account view: DeepSeek numeric cells without a bar, Aliyun amount + 32px ratio + local date,
 *   first-failure copy, and a partial aggregate that never turns a missing reading into ¥0.00;
 * - settings: 外部渠道 sits directly after 账号 and a dirty form blocks leaving;
 * - tray: pinned instances only, independent of hiddenChannels, and a channel-only tray never
 *   claims there is no quota.
 */

const hookState = vi.hoisted(() => ({
  channels: null as ChannelsReport | null,
  // Models the preload: `false` is a preload that exposes no channel API at all.
  channelsAvailable: true,
  channelRefresh: vi.fn(async () => {}),
  channelSaveHidden: vi.fn(async () => {}),
  limits: null as any,
  cursor: 0,
  store: [] as unknown[]
}))

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  function slot<T>(create: () => T): T {
    const index = hookState.cursor++
    if (!(index in hookState.store)) hookState.store[index] = create()
    return hookState.store[index] as T
  }
  return {
    ...actual,
    useRef: (value: unknown) => slot(() => ({ current: value })),
    useState: (initial: unknown) => {
      const cell = slot<{ value: unknown }>(() => ({
        value: typeof initial === 'function' ? (initial as () => unknown)() : initial
      }))
      return [cell.value, (next: unknown) => {
        cell.value = typeof next === 'function' ? (next as (current: unknown) => unknown)(cell.value) : next
      }]
    },
    useCallback: (callback: unknown) => callback,
    useMemo: (factory: () => unknown) => factory(),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useId: () => `ui-${hookState.cursor++}`
  }
})

vi.mock('../src/renderer/hooks/useChannelsData', () => ({
  // A preload with the channel API: the panels and the settings nav both read this.
  channelsApiAvailable: () => hookState.channelsAvailable,
  useChannelsData: () => ({
    report: hookState.channels,
    available: hookState.channelsAvailable,
    refresh: hookState.channelRefresh,
    saveHidden: hookState.channelSaveHidden
  })
}))

vi.mock('../src/renderer/hooks/useLimitsData', () => ({
  useLimitsData: () => hookState.limits
}))

vi.mock('../src/renderer/components/AutomationSettings', () => ({
  useAutomationSettings: () => ({ pendingCredits: [] }),
  AutomationSettingsPage: () => null
}))

function beginRender() {
  hookState.cursor = 0
}

function elements(node: ReactNode): ReactElement<any>[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!isValidElement(node)) return []
  const element = node as ReactElement<any>
  // Nested function components are invoked here so the assertions can see the real rendered
  // rows; dev-only icons are forwardRef objects and stay as leaves.
  const rendered = typeof element.type === 'function'
    ? elements((element.type as (props: unknown) => ReactNode)(element.props))
    : []
  return [element, ...elements(element.props?.children), ...rendered]
}

/** Like `elements` but never invokes a nested component: safe for pages that use real hooks. */
function shallowElements(node: ReactNode): ReactElement<any>[] {
  if (Array.isArray(node)) return node.flatMap(shallowElements)
  if (!isValidElement(node)) return []
  const element = node as ReactElement<any>
  return [element, ...shallowElements(element.props?.children)]
}

function textOf(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!isValidElement(node)) return ''
  return textOf((node as ReactElement<any>).props?.children)
}

function hasClass(element: ReactElement<any>, name: string) {
  const className = element.props?.className
  return typeof className === 'string' && className.split(/\s+/).includes(name)
}

function byClass(nodes: readonly ReactElement<any>[], name: string) {
  return nodes.filter((element) => hasClass(element, name))
}

function buttonByLabel(nodes: readonly ReactElement<any>[], label: string) {
  return nodes.find((element) => element.type === 'button' &&
    (element.props['aria-label'] === label || textOf(element.props.children).trim() === label))
}

const deepseek: ChannelDefinition = {
  schemaVersion: 1,
  id: 'deepseek',
  version: '1.0.0',
  name: 'DeepSeek',
  color: '#4d6bfe',
  iconKey: 'deepseek',
  refreshIntervalSec: 900,
  credentials: [{ key: 'apiKey', label: 'API Key', secret: true, required: true }],
  auth: { type: 'bearer', credentialKey: 'apiKey' },
  requests: [{ id: 'balance', method: 'GET', url: 'https://api.deepseek.com/user/balance' }],
  mapping: {
    kind: 'wallet_balance', requestId: 'balance', sourceMode: 'array', itemsPath: 'balance_infos',
    currencyPath: 'currency', totalPath: 'total_balance', unit: 'major'
  }
}

const aliyun: ChannelDefinition = {
  schemaVersion: 1,
  id: 'aliyun-coupons',
  version: '1.0.0',
  name: '阿里云代金券',
  color: '#ff6a00',
  iconKey: 'aliyun',
  refreshIntervalSec: 1800,
  credentials: [
    { key: 'accessKeyId', label: 'AccessKey ID', secret: false, required: true },
    { key: 'accessKeySecret', label: 'AccessKey Secret', secret: true, required: true }
  ],
  setupGuide: {
    title: '最小权限 RAM 策略',
    steps: ['仅支持人民币结算的中国站账号。'],
    copyableLabel: '复制策略',
    copyableText: '{"Version":"1"}'
  },
  auth: { type: 'aliyun-acs3', accessKeyIdKey: 'accessKeyId', accessKeySecretKey: 'accessKeySecret' },
  requests: [{
    id: 'coupons', method: 'POST', url: 'https://business.aliyuncs.com/',
    acsAction: 'QueryCashCoupons', acsVersion: '2017-12-14'
  }],
  mapping: { kind: 'aliyun_cash_coupons', requestId: 'coupons', currency: 'CNY' }
}

const deepseekInstance = 'ch-11111111-1111-4111-8111-111111111111'
const deepseekSecond = 'ch-11111111-1111-4111-8111-111111111112'
const aliyunInstance = 'ch-22222222-2222-4222-8222-222222222222'
const aliyunSecond = 'ch-22222222-2222-4222-8222-222222222223'

const walletMetric = (totalCents: string, cashCents = totalCents, grantCents = '0'): QuotaMetric => ({
  kind: 'wallet_balance',
  balances: [{ currency: 'CNY', totalCents, cashCents, grantCents }],
  available: true
})

const voucherMetric = (balanceCents: string, nominalCents: string): QuotaMetric => ({
  kind: 'expiring_vouchers',
  currency: 'CNY',
  totalBalanceCents: balanceCents,
  totalNominalCents: nominalCents,
  items: [{
    balanceCents,
    nominalCents,
    effectiveAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2099-05-28T04:00:00.000Z',
    applicableProducts: '云服务器 ECS',
    description: '新用户礼包'
  }]
})

function walletState(overrides: Partial<ChannelInstanceState> = {}): ChannelInstanceState {
  return {
    instanceId: deepseekInstance,
    channelId: 'deepseek',
    displayName: '主账号',
    enabled: true,
    pinToTray: false,
    metric: walletMetric('4820'),
    lastSuccessAt: '2026-12-14T04:00:00.000Z',
    lastAttemptAt: '2026-12-14T04:00:00.000Z',
    stale: false,
    refreshing: false,
    issue: null,
    ...overrides
  }
}

function voucherState(overrides: Partial<ChannelInstanceState> = {}): ChannelInstanceState {
  return {
    instanceId: aliyunInstance,
    channelId: 'aliyun-coupons',
    displayName: '中国站账号',
    enabled: true,
    pinToTray: false,
    metric: voucherMetric('8800', '10000'),
    lastSuccessAt: '2026-12-14T04:00:00.000Z',
    lastAttemptAt: '2026-12-14T04:00:00.000Z',
    stale: false,
    refreshing: false,
    issue: null,
    ...overrides
  }
}

function report(overrides: Partial<ChannelsReport> = {}): ChannelsReport {
  return {
    definitions: [deepseek, aliyun],
    installedChannelIds: ['deepseek', 'aliyun-coupons'],
    states: [walletState(), walletState({ instanceId: deepseekSecond, displayName: '备用账号', metric: walletMetric('1200') }), voucherState()],
    hiddenChannels: [],
    checkedAt: '2026-12-14T04:00:00.000Z',
    refreshing: false,
    ...overrides
  }
}

const emptyLimits: LimitsReport = { accounts: [], issues: [], checkedAt: null, refreshing: false }

function renderLimits(channels: ChannelsReport | null, hiddenChannels: readonly string[] = []) {
  beginRender()
  return elements(LimitsView({
    report: emptyLimits,
    hiddenProviders: new Set<UsageProviderKind>(),
    loading: false,
    refreshing: false,
    failed: false,
    channels,
    hiddenChannels,
    onRefresh: vi.fn(),
    onReport: vi.fn(),
    onOpenAccounts: vi.fn(),
    onChannelRefresh: vi.fn()
  }))
}

function limitProps(view: 'cost' | 'limits', overrides: Partial<Parameters<typeof TopBar>[0]> = {}): Parameters<typeof TopBar>[0] {
  return {
    hiddenProviders: [] as UsageProviderKind[],
    range: '30d' as const,
    view,
    refreshing: false,
    maximized: false,
    settingsAboutOpen: false,
    updates: {
      state: null, disabled: false, feedback: null,
      dismissFeedback: vi.fn(), run: vi.fn(async () => {})
    },
    channels: report(),
    hiddenChannels: [] as readonly string[],
    onHiddenChannels: vi.fn(),
    onHiddenProviders: vi.fn(),
    onRange: vi.fn(),
    onView: vi.fn(),
    onRefresh: vi.fn(),
    onSettings: vi.fn(),
    onWindow: vi.fn(),
    ...overrides
  }
}

function renderTopBar(props: Parameters<typeof TopBar>[0]) {
  beginRender()
  return elements(TopBar(props))
}

function mountSettings(initial: Parameters<typeof SettingsDialog>[0]['section'],
  walk: (node: ReactNode) => ReactElement<any>[] = elements) {
  type Section = Parameters<typeof SettingsDialog>[0]['section']
  let section: Section = initial
  const onSectionChange = vi.fn((next: Section) => { section = next })
  const onClose = vi.fn()
  const render = () => {
    beginRender()
    return walk(SettingsDialog({
      section,
      onSectionChange,
      onClose,
      onAccountsChanged: vi.fn(),
      models: [],
      reprice: vi.fn(async () => {}),
      updates: {
        state: null, disabled: false, feedback: null,
        dismissFeedback: vi.fn(), run: vi.fn(async () => {})
      }
    }))
  }
  return { render, onSectionChange, onClose }
}

async function flush() {
  for (let index = 0; index < 4; index++) await Promise.resolve()
}

describe('channel money and expiry formatting', () => {
  it('formats integer cent strings without float rounding', () => {
    expect(formatChannelMoney('4820', 'CNY')).toBe('¥48.20')
    expect(formatChannelMoney('123456789', 'USD')).toBe('$1,234,567.89')
    expect(formatChannelMoney('-5', 'CNY')).toBe('-¥0.05')
    expect(formatChannelMoney(null, 'CNY')).toBe('—')
  })

  it('renders local-time expiry dates for the main panel and the tray', () => {
    const at = '2099-05-28T04:00:00.000Z'
    expect(channelLocalDate(at)).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(channelTrayDate(at)).toMatch(/^\d{4}\/\d{2}\/\d{2}$/)
    expect(channelLocalDate('not-a-date')).toBeNull()
  })

  it('keeps diagnostics local and reads Retry-After', () => {
    expect(channelIssueMessage({ code: 'rate_limited', retryAfterSec: 30 })).toContain('30 秒')
    expect(channelIssueMessage({ code: 'auth_failed' })).toBe('凭据验证失败，请检查或重新填写密钥。')
  })
})

describe('provider filter and external channels', () => {
  it('keeps the cost view on the local four even when channels exist', () => {
    const hidden = ['codex', 'claude', 'opencode', 'antigravity'] as const
    const props = limitProps('cost', { hiddenProviders: hidden })
    const nodes = renderTopBar(props)
    expect(byClass(nodes, 'provider-channel')).toHaveLength(0)
    expect(nodes.some((node) => textOf(node.props.children).includes('DeepSeek'))).toBe(false)
    expect(textOf(nodes.find((node) => hasClass(node, 'provider-trigger'))!.props.children)).toBe('无提供方')
  })

  it('lists enabled external channels on the account view and counts them in the trigger', () => {
    const hidden = ['codex', 'claude', 'opencode', 'antigravity'] as const
    const props = limitProps('limits', { hiddenProviders: hidden })
    const nodes = renderTopBar(props)
    const channelButtons = byClass(nodes, 'provider-channel')
    expect(channelButtons.map((node) => textOf(node.props.children).trim())).toEqual(['DeepSeek', '阿里云代金券'])
    expect(textOf(nodes.find((node) => hasClass(node, 'provider-trigger'))!.props.children)).toBe('2 个提供方')
  })

  it('writes hiddenChannels without touching hiddenProviders', () => {
    const props = limitProps('limits')
    const nodes = renderTopBar(props)
    const deepseekButton = byClass(nodes, 'provider-channel')
      .find((node) => textOf(node.props.children).includes('DeepSeek'))!
    deepseekButton.props.onClick()
    expect(props.onHiddenChannels).toHaveBeenCalledExactlyOnceWith(['deepseek'])
    expect(props.onHiddenProviders).not.toHaveBeenCalled()

    const hiddenProps = limitProps('limits', { hiddenChannels: ['deepseek'] })
    const hiddenNodes = renderTopBar(hiddenProps)
    const checked = byClass(hiddenNodes, 'provider-channel')
      .find((node) => textOf(node.props.children).includes('DeepSeek'))!
    expect(checked.props['aria-checked']).toBe(false)
    checked.props.onClick()
    expect(hiddenProps.onHiddenChannels).toHaveBeenCalledWith([])
  })

  it('unhides a hidden channel and the all-providers toggle clears both filters', () => {
    const props = limitProps('limits', { hiddenChannels: ['deepseek'] })
    const nodes = renderTopBar(props)
    const checked = byClass(nodes, 'provider-channel')
      .find((node) => textOf(node.props.children).includes('DeepSeek'))!
    checked.props.onClick()
    expect(props.onHiddenChannels).toHaveBeenCalledWith([])

    const all = buttonByLabel(nodes, '所有提供方')!
    all.props.onClick()
    expect(props.onHiddenProviders).toHaveBeenCalledWith([])
    expect(props.onHiddenChannels).toHaveBeenCalledWith([])
  })
})

describe('account view external channel rows', () => {
  it('renders DeepSeek as plain numeric cells without a progress track', () => {
    const nodes = renderLimits(report({ states: [walletState()] }))
    const cells = byClass(nodes, 'channel-cell')
    expect(cells).toHaveLength(1)
    expect(cells[0].props['data-channel-kind']).toBe('wallet')
    expect(textOf(cells[0].props.children)).toBe('¥48.20')
    expect(byClass(elements(cells[0].props.children), 'channel-ratio')).toHaveLength(0)
    expect(byClass(nodes, 'limit-segment-track')).toHaveLength(0)
    expect(textOf(byClass(nodes, 'channel-total')[0].props.children)).toBe('¥48.20')
  })

  it('renders Aliyun amounts, the 32px ratio and the local expiry without warning tone', () => {
    const nodes = renderLimits(report({ states: [voucherState()] }))
    const cell = byClass(nodes, 'channel-cell')[0]
    expect(cell.props['data-channel-kind']).toBe('vouchers')
    expect(textOf(elements(cell.props.children).find((node) => hasClass(node, 'channel-cell-amount'))!.props.children)).toBe('¥88.00')
    const fill = byClass(nodes, 'channel-ratio-fill')[0]
    expect(fill.props.style).toEqual({ width: '88%' })
    const dateNode = elements(cell.props.children).find((node) => hasClass(node, 'channel-cell-date'))!
    expect(textOf(dateNode.props.children)).toBe(channelLocalDate('2099-05-28T04:00:00.000Z'))
    expect(textOf(nodes)).not.toContain('↻')
    expect(nodes.some((node) => node.props['data-tone'] === 'warning')).toBe(false)
  })

  it('shows the empty-voucher copy instead of inventing an expiry', () => {
    const state = voucherState({
      metric: { kind: 'expiring_vouchers', currency: 'CNY', totalBalanceCents: '0', totalNominalCents: '0', items: [] }
    })
    const nodes = renderLimits(report({ states: [state] }))
    const cell = byClass(nodes, 'channel-cell')[0]
    expect(textOf(cell.props.children)).toContain('¥0.00')
    expect(textOf(cell.props.children)).toContain('无可用券')
    expect(byClass(nodes, 'channel-ratio')).toHaveLength(0)
  })

  it('shows 暂无有效余额 for a first failure with no cache', () => {
    const nodes = renderLimits(report({
      states: [walletState({ metric: null, issue: { code: 'auth_failed' } })]
    }))
    const cell = byClass(nodes, 'channel-cell')[0]
    expect(cell.props['data-empty']).toBe('true')
    expect(textOf(cell.props.children)).toBe('暂无有效余额')
    expect(textOf(byClass(nodes, 'channel-total')[0].props.children)).toContain('—')
    expect(byClass(nodes, 'limit-account-pill')[0].props['data-issue']).toBe('true')
  })

  it('marks a partial multi-account aggregate as 部分异常 and never as ¥0.00', () => {
    const nodes = renderLimits(report({
      states: [
        walletState(),
        walletState({ instanceId: deepseekSecond, displayName: '备用账号', metric: null, issue: { code: 'network_error' } })
      ]
    }))
    const total = textOf(byClass(nodes, 'channel-total')[0].props.children)
    expect(total).toContain('¥48.20')
    expect(total).not.toContain('¥0.00')
    expect(textOf(byClass(nodes, 'channel-status')[0].props.children)).toBe('部分异常')
    expect(byClass(nodes, 'channel-status')[0].props.title).toBe('已配置实例合计')
  })

  it('labels cached totals as 部分过期', () => {
    const nodes = renderLimits(report({ states: [walletState({ stale: true })] }))
    expect(textOf(byClass(nodes, 'channel-status')[0].props.children)).toBe('部分过期')
  })

  it('only shows the empty state when no local account and no visible channel remain', () => {
    // A null report is still loading; it must never be mistaken for "nothing configured".
    expect(textOf(renderLimits(null))).not.toContain('暂无可用额度')
    expect(textOf(renderLimits(report({ states: [] })))).toContain('暂无可用额度')
    expect(textOf(renderLimits(report({ states: [walletState()] })))).not.toContain('暂无可用额度')
    expect(textOf(renderLimits(report({ states: [walletState()] }), ['deepseek']))).toContain('暂无可用额度')
  })

  it('keeps the local empty state instead of waiting when the preload has no channel API', () => {
    hookState.channelsAvailable = false
    const nodes = renderLimits(null)
    expect(textOf(nodes)).not.toContain('正在读取额度')
    expect(textOf(nodes)).toContain('暂无可用额度')
  })

  it('also hides an external channel supplied by hiddenChannels', () => {
    const hidden = renderLimits(report({ states: [walletState()] }), ['deepseek'])
    expect(byClass(hidden, 'channel-provider')).toHaveLength(0)
    const shown = renderLimits(report({ states: [walletState()] }))
    expect(byClass(shown, 'channel-provider')).toHaveLength(1)
  })
})

describe('settings external channels page', () => {
  beforeEach(() => {
    hookState.channels = report()
  })

  it('places 外部渠道 directly after 账号 in the 通用 group', () => {
    const { render } = mountSettings('channels')
    const nodes = render()
    const nav = nodes.filter((node) => hasClass(node, 'settings-nav-item'))
    const labels = nav.map((node) => textOf(node.props.children).trim())
    expect(labels.slice(0, 4)).toEqual(['账号', '外部渠道', '模型价格', '偏好设置'])
    expect(labels[labels.indexOf('外部渠道') - 1]).toBe('账号')
    const groups = nodes.filter((node) => hasClass(node, 'settings-nav-label'))
    expect(groups.map((node) => textOf(node.props.children))).toEqual(['通用', '自动化', '系统'])
    expect(buttonByLabel(nodes, '外部渠道')!.props['aria-current']).toBe('page')
    expect(nodes.some((node) => node.type === ExternalChannelsPanel)).toBe(true)
    expect(byClass(nodes, 'settings-subtitle').map((node) => textOf(node.props.children)).join(''))
      .toContain('凭据加密保存在本机')
  })

  it('leaves out the page and falls back to 账号 when the preload has no channel API', () => {
    hookState.channelsAvailable = false
    const nodes = mountSettings('accounts', shallowElements).render()
    const labels = nodes.filter((node) => hasClass(node, 'settings-nav-item'))
      .map((node) => textOf(node.props.children).trim())
    expect(labels).toEqual(['账号', '模型价格', '偏好设置', '自动唤醒', '自动重置', '执行记录', '关于与更新'])
    expect(nodes.some((node) => node.type === ExternalChannelsPanel)).toBe(false)
    // An older caller that still asks for the page lands on 账号 instead of an inert page.
    const fallback = mountSettings('channels', shallowElements).render()
    expect(textOf(fallback.find((node) => node.type === 'h3')!.props.children)).toBe('账号')
    expect(fallback.some((node) => node.type === ExternalChannelsPanel)).toBe(false)
  })

  it('blocks navigation and closing while the channel form is dirty', async () => {
    const { render, onSectionChange, onClose } = mountSettings('channels')
    const panel = render().find((node) => node.type === ExternalChannelsPanel)!
    const prepareLeave = vi.fn(async () => false)
    ;(panel.props.guardRef as { current: { prepareLeave: typeof prepareLeave } | null }).current = { prepareLeave }

    buttonByLabel(render(), '模型价格')!.props.onClick()
    await flush()
    buttonByLabel(render(), '关闭弹窗')!.props.onClick()
    await flush()
    expect(prepareLeave).toHaveBeenCalledTimes(2)
    expect(onSectionChange).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()

    prepareLeave.mockResolvedValue(true)
    buttonByLabel(render(), '模型价格')!.props.onClick()
    await flush()
    expect(onSectionChange).toHaveBeenCalledExactlyOnceWith('prices')
  })

  it('hides edit and delete actions on host-discovered env instances while keeping switches', () => {
    hookState.channels = report({
      states: [
        walletState({
          instanceId: 'env:deepseek',
          displayName: 'DEEPSEEK_API_KEY',
          source: 'env'
        }),
        walletState({
          instanceId: 'ch-11111111-1111-1111-1111-111111111111',
          displayName: '手动主账号',
          source: 'manual'
        })
      ]
    })
    beginRender()
    const nodes = elements(ExternalChannelsPanel({}))
    const rows = byClass(nodes, 'channel-row')
    expect(rows).toHaveLength(2)
    const envRow = elements(rows[0].props.children)
    expect(textOf(envRow)).toContain('DEEPSEEK_API_KEY')
    expect(byClass(envRow, 'channel-toggle')).toHaveLength(2)
    expect(byClass(envRow, 'channel-edit')).toHaveLength(0)
    expect(byClass(envRow, 'channel-remove')).toHaveLength(0)
    const manualRow = elements(rows[1].props.children)
    expect(byClass(manualRow, 'channel-edit')).toHaveLength(1)
    expect(byClass(manualRow, 'channel-remove')).toHaveLength(1)
  })
})

describe('tray external channels', () => {
  beforeEach(() => {
    hookState.limits = { report: emptyLimits, loading: false, refreshing: false, failed: false, refresh: vi.fn(async () => {}) }
  })

  function renderTray() {
    beginRender()
    return elements(TrayPanel())
  }

  it('does not show enabled channels that are not pinned', () => {
    hookState.channels = report({ states: [walletState(), voucherState()] })
    const nodes = renderTray()
    expect(byClass(nodes, 'tray-channel-row')).toHaveLength(0)
  })

  it('shows a pinned channel even when hiddenChannels hides it, without a trailing dash on wallet rows', () => {
    hookState.channels = report({
      hiddenChannels: ['deepseek'],
      states: [walletState({ pinToTray: true })]
    })
    const nodes = renderTray()
    const rows = byClass(nodes, 'tray-channel-row')
    expect(rows).toHaveLength(1)
    expect(textOf(rows[0].props.children)).toContain('¥48.20')
    expect(textOf(byClass(elements(rows[0].props.children), 'tray-channel-date')[0].props.children)).toBe('')
    expect(textOf(nodes)).not.toContain('暂无可用额度')
  })

  it('renders the Aliyun auxiliary ratio and slash-separated expiry', () => {
    hookState.channels = report({ states: [voucherState({ pinToTray: true })] })
    const nodes = renderTray()
    const row = byClass(nodes, 'tray-channel-row')[0]
    expect(textOf(row.props.children)).toContain('¥88.00')
    expect(byClass(elements(row.props.children), 'tray-channel-ratio-fill')[0].props.style).toEqual({ width: '88%' })
    const date = channelTrayDate('2099-05-28T04:00:00.000Z')!
    expect(textOf(row.props.children)).toContain(date)
  })

  it('shows — and a local diagnostic when the first pinned read failed', () => {
    hookState.channels = report({
      states: [walletState({ pinToTray: true, metric: null, issue: { code: 'auth_failed' } })]
    })
    const nodes = renderTray()
    const row = byClass(nodes, 'tray-channel-row')[0]
    expect(textOf(row.props.children)).toContain('—')
    expect(row.props['aria-label']).toContain('凭据验证失败')
    expect(byClass(elements(row.props.children), 'tray-channel-warning')).toHaveLength(1)
  })

  it('never shows the empty-quota line when only pinned channels exist', () => {
    hookState.channels = report({ states: [walletState({ pinToTray: true })] })
    const nodes = renderTray()
    expect(byClass(nodes, 'tray-empty')).toHaveLength(0)
  })

  it('refreshes local accounts and pinned channels in parallel', async () => {
    hookState.channels = report({ states: [walletState({ pinToTray: true })] })
    const nodes = renderTray()
    buttonByLabel(nodes, '刷新')!.props.onClick()
    await flush()
    expect(hookState.limits.refresh).toHaveBeenCalledExactlyOnceWith({ includeInactiveAntigravity: true })
    expect(hookState.channelRefresh).toHaveBeenCalledExactlyOnceWith({ pinnedOnly: true })
  })
})

beforeEach(() => {
  hookState.store.length = 0
  hookState.cursor = 0
  hookState.channels = null
  hookState.channelsAvailable = true
  hookState.limits = null
  hookState.channelRefresh.mockClear()
  hookState.channelSaveHidden.mockClear()
})
