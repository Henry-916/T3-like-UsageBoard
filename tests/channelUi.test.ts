import { Puzzle } from 'lucide-react'
import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChannelDefinition, ChannelInstanceState, ChannelsReport, QuotaMetric } from '../src/shared/channelTypes'
import { channelSetupGuideSchema } from '../src/shared/channelTypes'
import { aliyunCouponsFixture, deepseekFixture } from './helpers/channelFixtures'
import { validateExternalUrl } from '../src/main/accounts/externalUrl'
import type { LimitsReport } from '../src/shared/limitsTypes'
import type { UsageProviderKind } from '../src/shared/types'
import { SettingsDialog } from '../src/renderer/components/SettingsDialog'
import { ChannelMark } from '../src/renderer/components/ChannelMark'
import { ChannelPluginsPanel } from '../src/renderer/components/ChannelPluginsPanel'
import { ExternalChannelsPanel } from '../src/renderer/components/ExternalChannelsPanel'
import { ChannelDetails, LimitsView } from '../src/renderer/components/LimitsView'
import { TopBar } from '../src/renderer/components/TopBar'
import { TrayPanel } from '../src/renderer/components/TrayPanel'
import {
  channelAccountName, channelCheckText, channelIssueMessage, channelLocalDate, channelUpdatedText,
  formatChannelMoney, ledgerBalanceCents, ledgerBalanceInput, ledgerStartedAtIso, trayChannelNameTooltip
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
  // SPEC 026 — the registry bridge; `null` models an older preload without it.
  registry: null as any,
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
  // SPEC 031 §2.1 — 插件 needs both bridges; the registry double models the second.
  channelRegistryApiAvailable: () => hookState.channelsAvailable && hookState.registry !== null,
  useChannelsData: () => ({
    report: hookState.channels,
    available: hookState.channelsAvailable,
    registry: hookState.registry,
    refresh: hookState.channelRefresh,
    saveHidden: hookState.channelSaveHidden,
    reload: vi.fn(async () => hookState.channels)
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

/** The element's own children in order, without descending into them. */
function directChildren(node: ReactNode): ReactElement<any>[] {
  const list = Array.isArray(node) ? node : [node]
  return list.filter(isValidElement) as ReactElement<any>[]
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
    title: '如何获取 AccessKey？',
    note: '仅支持阿里云中国站人民币账号。建议使用只读子用户，勿使用主账号 AccessKey。',
    steps: [
      '打开「权限策略」页，点击「创建权限策略」→ 切到「脚本编辑」，粘贴下方权限策略并保存（如命名为 ReadCoupons）。',
      '打开「RAM 用户」页，点击「创建用户」，勾选「使用永久 AccessKey 访问」，创建后保存 AccessKey ID 与 Secret。'
    ],
    links: [
      { label: '打开权限策略页', url: 'https://ram.console.aliyun.com/policies' },
      { label: '打开 RAM 用户页', url: 'https://ram.console.aliyun.com/users' }
    ],
    copyableLabel: '复制权限策略',
    copyableText: '{"Version":"1"}',
    aiPromptLabel: '复制 AI 引导提示词',
    aiPromptText: '请每次只给我 1 步操作指令。'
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

/* ------------------------------------------------------------------------------------------
 * SPEC 030 §2.4 — the icons the host ships as verified `data:` URLs, keyed by channel id.
 * ---------------------------------------------------------------------------------------- */

/** A real 1×1 PNG, the same shape `verifyIcon` accepts. */
const pngIcon = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const svgIcon = `data:image/svg+xml;base64,${btoa(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" fill="#ff6a00"/></svg>'
)}`

function channelIcons(): Record<string, string> {
  return { deepseek: pngIcon, 'aliyun-coupons': svgIcon, 'wallet-demo': svgIcon }
}

function report(overrides: Partial<ChannelsReport> = {}): ChannelsReport {
  return {
    definitions: [deepseek, aliyun],
    installedChannelIds: ['deepseek', 'aliyun-coupons'],
    states: [walletState(), walletState({ instanceId: deepseekSecond, displayName: '备用账号', metric: walletMetric('1200') }), voucherState()],
    hiddenChannels: [],
    checkedAt: '2026-12-14T04:00:00.000Z',
    refreshing: false,
    catalog: [],
    installed: [],
    channelIcons: channelIcons(),
    registry: {
      lastCheckedAt: null, lastSuccessAt: null, status: 'idle',
      updatedCount: 0, lastError: null, failureCount: 0
    },
    ...overrides
  }
}

const emptyLimits: LimitsReport = { accounts: [], issues: [], checkedAt: null, refreshing: false }

/* ------------------------------------------------------------------------------------------
 * SPEC 026 §4 fixtures — a local estimate channel, a registry catalog and the bridge double.
 * ---------------------------------------------------------------------------------------- */

/** Runtime shape of `LocalUsageLedgerDefinition`; the fixture types it as the shared union. */
const localChannel = {
  schemaVersion: 1,
  kind: 'local_usage_ledger',
  id: 'local-opencsg',
  version: '1.0.0',
  name: 'OpenCSG',
  color: '#3ba55c',
  iconKey: 'generic',
  refreshIntervalSec: 300,
  currency: 'CNY',
  ledger: {
    sourceProvider: 'opencode',
    modelPrefix: 'opencsg/',
    rates: { 'deepseek-v3': { inputPerMillion: '1.0000', outputPerMillion: '2.0000' } }
  }
} as unknown as ChannelDefinition

const localInstance = 'ch-33333333-3333-4333-8333-333333333333'

function localState(overrides: Partial<ChannelInstanceState> = {}): ChannelInstanceState {
  return {
    instanceId: localInstance,
    channelId: 'local-opencsg',
    displayName: '本地主账号',
    enabled: true,
    pinToTray: false,
    metric: { kind: 'wallet_balance', balances: [{ currency: 'CNY', totalCents: '8766' }], estimated: true } as QuotaMetric,
    lastSuccessAt: '2026-12-14T04:00:00.000Z',
    lastAttemptAt: '2026-12-14T04:00:00.000Z',
    stale: false,
    refreshing: false,
    issue: null,
    ledgerConfig: { startedAt: '2026-12-01T02:00:00.000Z', initialBalanceCents: '10000' },
    ...overrides
  } as ChannelInstanceState
}

function localReport(overrides: Partial<ChannelsReport> = {}): ChannelsReport {
  return report({
    definitions: [localChannel],
    installedChannelIds: ['local-opencsg'],
    states: [],
    ...overrides
  })
}

const walletDemoGrant = {
  channelId: 'wallet-demo',
  url: 'https://wallet.example.com/balance',
  method: 'GET' as const,
  authType: 'bearer' as const,
  credentialKey: 'apiKey',
  mappingKind: 'wallet_balance' as const
}

function manageReport(overrides: Partial<ChannelsReport> = {}): ChannelsReport {
  return report({
    definitions: [deepseek, aliyun],
    installedChannelIds: ['deepseek', 'aliyun-coupons'],
    states: [walletState()],
    catalog: [
      {
        id: 'deepseek', name: 'DeepSeek', version: '1.0.0', schemaVersion: 1, minAppVersion: '0.8.0',
        size: 1024, source: 'bundled', status: 'available',
        description: '读取官方余额接口里的充值余额与赠金。',
        author: 'Henry-916', category: 'external-channel',
        sha256: 'a'.repeat(64), grantFingerprint: null
      },
      {
        id: 'aliyun-coupons', name: '阿里云代金券', version: '1.0.0', schemaVersion: 1, minAppVersion: '0.8.0',
        size: 1024, source: 'bundled', status: 'available',
        description: '查询中国站现金代金券余额与最早到期时间。',
        author: 'Henry-916', category: 'external-channel',
        sha256: 'b'.repeat(64), grantFingerprint: null
      },
      {
        id: 'wallet-demo', name: '示例钱包', version: '1.2.0', schemaVersion: 1, minAppVersion: '0.8.0',
        size: 2048, source: 'registry', status: 'available',
        description: '示例钱包接口，用来演示安装与权限确认。',
        author: 'wallet-team', category: 'external-channel',
        sha256: 'c'.repeat(64), grantFingerprint: 'f'.repeat(64), grant: walletDemoGrant
      },
      {
        id: 'broken-one', name: '不兼容渠道', version: '2.0.0', schemaVersion: 1, minAppVersion: '9.0.0',
        size: 1024, source: 'registry', status: 'incompatible',
        description: '需要更高版本的客户端。',
        author: 'someone-else',
        sha256: 'd'.repeat(64), grantFingerprint: null
      }
    ],
    installed: [
      {
        id: 'deepseek', name: 'DeepSeek', version: '1.0.0', source: 'bundled',
        sha256: 'a'.repeat(64), grantFingerprint: null, status: 'active'
      },
      {
        id: 'aliyun-coupons', name: '阿里云代金券', version: '1.0.0', source: 'bundled',
        sha256: 'b'.repeat(64), grantFingerprint: null, status: 'active'
      }
    ],
    registry: {
      lastCheckedAt: '2026-12-14T06:30:00.000Z', lastSuccessAt: null, status: 'idle',
      updatedCount: 0, lastError: null, failureCount: 0
    },
    ...overrides
  })
}

/** The one bridge double the panel sees when the preload carries the registry API. */
function registryActions() {
  const current = () => hookState.channels
  return {
    checkUpdates: vi.fn(async () => current()),
    install: vi.fn(async () => current()),
    uninstall: vi.fn(async () => current()),
    reload: vi.fn(async () => current())
  }
}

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

/** Render the settings page itself; calling it again re-renders with the kept hook state. */
function renderPanel() {
  beginRender()
  return elements(ExternalChannelsPanel({}))
}

/** SPEC 031 §2.2 — the 插件 page stands alone; calling it again re-renders its kept state. */
function renderPlugins() {
  beginRender()
  return elements(ChannelPluginsPanel({}))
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

describe('channel money, expiry and update formatting', () => {
  it('formats integer cent strings without float rounding', () => {
    expect(formatChannelMoney('4820', 'CNY')).toBe('¥48.20')
    expect(formatChannelMoney('123456789', 'USD')).toBe('$1,234,567.89')
    expect(formatChannelMoney('-5', 'CNY')).toBe('-¥0.05')
    expect(formatChannelMoney(null, 'CNY')).toBe('—')
  })

  it('renders one local YYYY-MM-DD expiry date for the panel, details and tray', () => {
    const at = '2099-05-28T04:00:00.000Z'
    const local = new Date(at)
    const expected = `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, '0')}-` +
      `${String(local.getDate()).padStart(2, '0')}`
    expect(channelLocalDate(at)).toBe(expected)
    expect(channelLocalDate(at)).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(channelLocalDate('not-a-date')).toBeNull()
  })

  it('writes 更新于 with a clock, a short date or a full date depending on the day', () => {
    const clock = (value: string) => {
      const date = new Date(value)
      return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
    }
    const today = '2026-12-14T04:00:00.000Z'
    expect(channelUpdatedText(today, Date.parse(today))).toBe(`更新于 ${clock(today)}`)
    const now = new Date(2026, 5, 1, 12, 0).getTime()
    const earlier = '2026-01-05T04:00:00.000Z'
    expect(channelUpdatedText(earlier, now)).toBe(`更新于 01-05 ${clock(earlier)}`)
    const lastYear = '2025-01-05T04:00:00.000Z'
    expect(channelUpdatedText(lastYear, now)).toBe(`更新于 2025-01-05 ${clock(lastYear)}`)
    expect(channelUpdatedText(null, now)).toBeNull()
  })

  it('keeps diagnostics local and reads Retry-After', () => {
    expect(channelIssueMessage({ code: 'rate_limited', retryAfterSec: 30 })).toContain('30 秒')
    expect(channelIssueMessage({ code: 'auth_failed' })).toBe('凭据验证失败，请检查或重新填写密钥。')
  })
})

describe('built-in Aliyun setup guide', () => {
  const policy = '{"Version":"1","Statement":[{"Effect":"Allow","Action":["bss:DescribeCoupons"],"Resource":["*"]}]}'

  it('ships the SPEC 027 §3.2 copy with the policy text verbatim', () => {
    // SPEC 032 §2.4 — the rule body is a fixture now that the app preinstalls nothing.
    const guide = aliyunCouponsFixture.setupGuide!
    expect(guide.title).toBe('如何获取 AccessKey？')
    expect(guide.note).toBe('仅支持阿里云中国站人民币账号。建议使用只读子用户，勿使用主账号 AccessKey。')
    expect(guide.steps).toEqual([
      '打开「权限策略」页，点击「创建权限策略」→ 切到「脚本编辑」，粘贴下方权限策略并保存（如命名为 ReadCoupons）。',
      '打开「RAM 用户」页，点击「创建用户」，勾选「使用永久 AccessKey 访问」，创建后保存 AccessKey ID 与 Secret。',
      '在用户列表找到该用户，点击「添加权限」→ 切到「自定义策略」，勾选刚创建的策略并确认。',
      '将 AccessKey ID 与 Secret 填入上方表单。'
    ])
    expect(guide.links).toEqual([
      { label: '打开权限策略页', url: 'https://ram.console.aliyun.com/policies' },
      { label: '打开 RAM 用户页', url: 'https://ram.console.aliyun.com/users' }
    ])
    expect(guide.copyableLabel).toBe('复制权限策略')
    expect(guide.copyableText).toBe(policy)
    expect(guide.aiPromptLabel).toBe('复制 AI 引导提示词')
    expect(guide.aiPromptText).toContain(policy)
    expect(guide.aiPromptText).toContain('https://ram.console.aliyun.com/policies')
    expect(guide.aiPromptText).toContain('https://ram.console.aliyun.com/users')
    expect(guide.aiPromptText).toContain('中国站')
    expect(guide.aiPromptText).toContain('只读')
    expect(guide.aiPromptText).toContain('每次只给我 1 步')
  })

  it('accepts guides that omit the new optional fields', () => {
    expect(channelSetupGuideSchema.safeParse({ title: '如何获取密钥？', steps: ['第一步'] }).success).toBe(true)
    expect(channelSetupGuideSchema.safeParse({
      title: '如何获取密钥？', note: '仅支持中国站。', steps: ['第一步'],
      links: [{ label: '控制台', url: 'https://ram.console.aliyun.com/users' }],
      aiPromptLabel: '复制提示词', aiPromptText: '只给 1 步'
    }).success).toBe(true)
  })

  it('rejects a non-HTTPS guide link', () => {
    expect(channelSetupGuideSchema.safeParse({
      title: '如何获取密钥？', steps: ['第一步'], links: [{ label: '控制台', url: 'http://ram.console.aliyun.com/users' }]
    }).success).toBe(false)
  })

  it('lets the host whitelist open both RAM console links and nothing else on that host', () => {
    const guide = aliyunCouponsFixture.setupGuide!
    for (const link of guide.links!) {
      expect(validateExternalUrl(link.url).hostname).toBe('ram.console.aliyun.com')
    }
    expect(() => validateExternalUrl('https://ram.console.aliyun.com.evil.test/users')).toThrow('不允许打开此链接。')
    expect(() => validateExternalUrl('https://evil.test/policies')).toThrow('不允许打开此链接。')
  })
})

describe('environment variable account names', () => {
  const envState = walletState({ instanceId: 'env:deepseek', displayName: 'DEEPSEEK_API_KEY', source: 'env' })

  it('shows 来自环境变量 for source env and never rewrites a manual account', () => {
    expect(channelAccountName(envState)).toEqual({ text: '来自环境变量', full: 'DEEPSEEK_API_KEY', env: true })
    expect(channelAccountName(walletState({ displayName: 'DEEPSEEK_API_KEY' })))
      .toEqual({ text: 'DEEPSEEK_API_KEY', full: 'DEEPSEEK_API_KEY', env: false })
    expect(channelAccountName(walletState({ displayName: '来自环境变量' })))
      .toEqual({ text: '来自环境变量', full: '来自环境变量', env: false })
  })

  it('always offers the full variable name as the tray tooltip, truncated or not', () => {
    expect(trayChannelNameTooltip(envState)).toEqual({ text: 'DEEPSEEK_API_KEY', onlyIfTruncated: false })
    expect(trayChannelNameTooltip(walletState({ displayName: '主账号' })))
      .toEqual({ text: '主账号', onlyIfTruncated: true })
    expect(trayChannelNameTooltip(envState, '凭据验证失败'))
      .toEqual({ text: 'DEEPSEEK_API_KEY · 凭据验证失败', onlyIfTruncated: false })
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

describe('channel marks come from the shipped icon (SPEC 030 §2.4)', () => {
  const mark = (src?: string, size?: number) => ChannelMark({ src, size }) as ReactElement<any>

  it('renders a verified PNG or SVG data URL as an image with no markup parsing', () => {
    for (const src of [pngIcon, svgIcon]) {
      const node = mark(src, 24)
      expect(node.type).toBe('img')
      expect(node.props.src).toBe(src)
      expect(node.props.width).toBe(24)
      expect(node.props.height).toBe(24)
      expect(node.props.alt).toBe('')
      expect(node.props['aria-hidden']).toBe('true')
      expect(node.props.draggable).toBe(false)
      expect(node.props.style).toEqual({ flex: 'none', objectFit: 'contain' })
      expect(hasClass(node, 'channel-mark')).toBe(true)
      expect(node.props.dangerouslySetInnerHTML).toBeUndefined()
      expect(node.props.children).toBeUndefined()
    }
  })

  it('falls back to the one neutral placeholder for a missing or untrusted value', () => {
    const values = [
      undefined,
      '',
      'https://example.com/icon.png',
      'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
      'data:image/svg+xml;utf8,<svg><script>alert(1)</script></svg>',
      'data:image/svg+xml;base64,<svg onload="alert(1)"/>'
    ]
    for (const value of values) {
      const node = mark(value)
      expect(node.type).toBe('svg')
      expect(node.props['data-icon-fallback']).toBe('true')
      expect(node.props.dangerouslySetInnerHTML).toBeUndefined()
      expect(elements(node.props.children).filter((child) => child.type === 'path')).toHaveLength(2)
    }
  })

  it('keeps no brand drawing: every channel without an icon renders the same placeholder', () => {
    const none = mark(undefined, 18)
    const rejected = mark('not-an-icon', 18)
    expect(JSON.stringify(none.props)).toBe(JSON.stringify(rejected.props))
    expect(none.props.stroke).toBe('#8b93a7')
    expect(none.props.viewBox).toBe('0 0 24 24')
    expect(none.props['data-icon-key']).toBeUndefined()
  })

  it('takes the size the caller asks for', () => {
    expect(mark(undefined, 14).props.width).toBe(14)
    expect(mark(svgIcon, 24).props.height).toBe(24)
    expect(mark(undefined).props.width).toBe(18)
  })
})

describe('account view external channel rows', () => {
  it('renders a single wallet account as one focused balance card', () => {
    const nodes = renderLimits(report({ states: [walletState()] }))
    const cards = byClass(nodes, 'channel-wallet-card')
    expect(cards).toHaveLength(1)
    expect(textOf(cards[0].props.children)).toContain('¥48.20')
    // The amount is shown exactly once: no 合计, no repeat on the right and no bar.
    expect(byClass(nodes, 'channel-wallet-amount')).toHaveLength(1)
    expect(textOf(nodes)).not.toContain('合计')
    expect(byClass(nodes, 'channel-cell')).toHaveLength(0)
    expect(byClass(nodes, 'channel-total')).toHaveLength(0)
    expect(byClass(nodes, 'channel-ratio')).toHaveLength(0)
    expect(byClass(nodes, 'limit-segment-track')).toHaveLength(0)
    expect(cards[0].props['aria-expanded']).toBe(false)
    expect(cards[0].props['aria-controls']).toBeTruthy()
    // The account name and its issue/stale markers stay in the title row.
    expect(textOf(byClass(nodes, 'channel-single-meta')[0].props.children)).toContain('主账号')
  })

  it('keeps ¥0.00 for a real zero balance and 暂无有效余额 only without a reading', () => {
    const zero = renderLimits(report({ states: [walletState({ metric: walletMetric('0') })] }))
    expect(textOf(byClass(zero, 'channel-wallet-card')[0].props.children)).toContain('¥0.00')

    const failed = renderLimits(report({
      states: [walletState({ metric: null, issue: { code: 'auth_failed' } })]
    }))
    const card = byClass(failed, 'channel-wallet-card')[0]
    expect(card.props['data-empty']).toBe('true')
    expect(textOf(card.props.children)).toContain('暂无有效余额')
    // The issue entry is a sibling button in the title row, never nested in the card.
    const alert = byClass(failed, 'channel-single-alert')
    expect(alert).toHaveLength(1)
    expect(alert[0].props['aria-label']).toContain('主账号')
    expect(byClass(elements(card.props.children), 'channel-single-alert')).toHaveLength(0)
  })

  it('keeps the cached amount and an expiry hint without 部分过期', () => {
    const nodes = renderLimits(report({ states: [walletState({ stale: true })] }))
    expect(textOf(byClass(nodes, 'channel-wallet-card')[0].props.children)).toContain('¥48.20')
    expect(textOf(nodes)).toContain('缓存数据')
    expect(textOf(nodes)).not.toContain('部分过期')
    expect(textOf(nodes)).not.toContain('部分异常')
    expect(byClass(nodes, 'channel-status')).toHaveLength(0)
  })

  it('lists each currency on its own line without converting between them', () => {
    const metric: QuotaMetric = {
      kind: 'wallet_balance',
      balances: [{ currency: 'CNY', totalCents: '1504' }, { currency: 'USD', totalCents: '4820' }],
      available: true
    }
    const nodes = renderLimits(report({ states: [walletState({ metric })] }))
    const amounts = byClass(nodes, 'channel-wallet-amount')
    expect(amounts.map((node) => textOf(node.props.children))).toEqual(['¥15.04', '$48.20'])
  })

  it('returns to the multi-account layout once a second wallet account exists', () => {
    const nodes = renderLimits(report({
      states: [
        walletState(),
        walletState({ instanceId: deepseekSecond, displayName: '备用账号', metric: null, issue: { code: 'network_error' } })
      ]
    }))
    expect(byClass(nodes, 'channel-wallet-card')).toHaveLength(0)
    expect(byClass(nodes, 'channel-cell')).toHaveLength(2)
    const total = textOf(byClass(nodes, 'channel-total')[0].props.children)
    expect(total).toContain('¥48.20')
    expect(total).not.toContain('¥0.00')
    expect(textOf(byClass(nodes, 'channel-status')[0].props.children)).toBe('部分异常')
    expect(byClass(nodes, 'channel-status')[0].props.title).toBe('已配置实例合计')
  })

  it('still marks a multi-account cached total as 部分过期', () => {
    const nodes = renderLimits(report({
      states: [walletState({ stale: true }), walletState({ instanceId: deepseekSecond, displayName: '备用账号' })]
    }))
    expect(textOf(byClass(nodes, 'channel-status')[0].props.children)).toBe('部分过期')
  })

  it('shows 来自环境变量 for a host env account and keeps the variable name for the keyboard', () => {
    const nodes = renderLimits(report({
      states: [walletState({ instanceId: 'env:deepseek', displayName: 'DEEPSEEK_API_KEY', source: 'env' })]
    }))
    const meta = byClass(nodes, 'channel-single-meta')[0]
    expect(textOf(meta.props.children)).toContain('来自环境变量')
    expect(textOf(byClass(nodes, 'channel-single-name')[0].props.children)).toContain('DEEPSEEK_API_KEY')
    expect(byClass(nodes, 'channel-single-name')[0].props.title).toBe('DEEPSEEK_API_KEY')
    expect(byClass(nodes, 'channel-wallet-card')[0].props['aria-label']).toContain('DEEPSEEK_API_KEY')
  })

  it('keeps the real name of a manual account that looks like the env label', () => {
    const nodes = renderLimits(report({ states: [walletState({ displayName: 'DEEPSEEK_API_KEY' })] }))
    expect(textOf(byClass(nodes, 'channel-single-name')[0].props.children)).toBe('DEEPSEEK_API_KEY')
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

  it('keeps the multi-account aggregate when only one account failed', () => {
    const nodes = renderLimits(report({
      states: [
        voucherState(),
        voucherState({ instanceId: aliyunSecond, displayName: '备用账号', metric: null, issue: { code: 'network_error' } })
      ]
    }))
    expect(textOf(byClass(nodes, 'channel-total')[0].props.children)).toContain('¥88.00')
    expect(byClass(nodes, 'channel-cell')).toHaveLength(2)
    expect(textOf(byClass(nodes, 'channel-status')[0].props.children)).toBe('部分异常')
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

describe('channel balance details', () => {
  function renderDetails(state: ChannelInstanceState, definition: ChannelDefinition = deepseek) {
    beginRender()
    return elements(ChannelDetails({ id: 'channel-detail', definition, state }))
  }

  const labelsOf = (nodes: ReactElement<any>[]) =>
    nodes.filter((node) => node.type === 'dt').map((node) => textOf(node.props.children))
  const valuesOf = (nodes: ReactElement<any>[]) =>
    nodes.filter((node) => node.type === 'dd').map((node) => textOf(node.props.children))

  it('orders 余额, 充值, 赠金 and omits the normal availability row', () => {
    const nodes = renderDetails(walletState())
    expect(labelsOf(nodes)).toEqual(['余额', '充值', '赠金'])
    expect(valuesOf(nodes)).toEqual(['¥48.20', '¥48.20', '¥0.00'])
    expect(textOf(nodes)).not.toContain('可用状态')
  })

  it('keeps real zero values and only warns when the wallet is explicitly unavailable', () => {
    const metric: QuotaMetric = {
      kind: 'wallet_balance',
      balances: [{ currency: 'CNY', totalCents: '0', cashCents: '0', grantCents: '0' }],
      available: false
    }
    const nodes = renderDetails(walletState({ metric }))
    expect(valuesOf(nodes)).toEqual(['¥0.00', '¥0.00', '¥0.00', '当前不可用于 API 调用'])
  })

  it('marks the currency on each value when a wallet holds more than one', () => {
    const metric: QuotaMetric = {
      kind: 'wallet_balance',
      balances: [{ currency: 'CNY', totalCents: '1504' }, { currency: 'USD', totalCents: '4820' }]
    }
    expect(labelsOf(renderDetails(walletState({ metric })))).toEqual(['余额（CNY）', '余额（USD）'])
  })

  it('leads a voucher with its description and drops the field prefixes', () => {
    const nodes = renderDetails(voucherState(), aliyun)
    const expires = channelLocalDate('2099-05-28T04:00:00.000Z')
    expect(textOf(nodes)).toContain('新用户礼包')
    expect(textOf(nodes)).toContain('¥88.00/¥100.00')
    expect(textOf(nodes)).toContain(`${expires} 到期`)
    // SPEC 027 §4 — the scope line is gone even when the engine still parses it.
    expect(textOf(nodes)).not.toContain('云服务器 ECS')
    expect(textOf(nodes)).not.toContain('适用范围')
    expect(textOf(nodes)).not.toContain('说明')
    expect(textOf(nodes)).not.toContain('面额')
    expect(textOf(nodes)).toContain('更新于')
  })

  it('falls back to 代金券 and separates multiple vouchers with dividers', () => {
    const state = voucherState({
      metric: {
        kind: 'expiring_vouchers', currency: 'CNY',
        totalBalanceCents: '8800', totalNominalCents: '20000',
        items: [
          {
            balanceCents: '8800', nominalCents: '10000',
            effectiveAt: '2026-01-01T00:00:00.000Z', expiresAt: '2099-05-28T04:00:00.000Z'
          },
          {
            balanceCents: '0', nominalCents: '10000',
            effectiveAt: '2026-01-01T00:00:00.000Z', expiresAt: '2099-06-01T04:00:00.000Z'
          }
        ]
      }
    })
    const nodes = renderDetails(state, aliyun)
    expect(nodes.filter((node) => hasClass(node, 'channel-voucher'))).toHaveLength(2)
    expect(nodes.filter((node) => hasClass(node, 'channel-voucher-main'))).toHaveLength(0)
    expect(textOf(nodes)).toContain('代金券')
    expect(textOf(nodes)).toContain('更新于')
    expect(textOf(nodes)).not.toContain('最近更新时间')
  })
})

describe('settings external channels page', () => {
  beforeEach(() => {
    hookState.channels = report()
  })

  it('places 其他账号 and 插件 directly after 账号 in the 通用 group', () => {
    const { render } = mountSettings('channels')
    const nodes = render()
    const nav = nodes.filter((node) => hasClass(node, 'settings-nav-item'))
    const labels = nav.map((node) => textOf(node.props.children).trim())
    expect(labels.slice(0, 5)).toEqual(['账号', '其他账号', '插件', '模型价格', '偏好设置'])
    expect(labels[labels.indexOf('其他账号') - 1]).toBe('账号')
    const groups = nodes.filter((node) => hasClass(node, 'settings-nav-label'))
    expect(groups.map((node) => textOf(node.props.children))).toEqual(['通用', '自动化', '系统'])
    expect(buttonByLabel(nodes, '其他账号')!.props['aria-current']).toBe('page')
    expect(nodes.some((node) => node.type === ExternalChannelsPanel)).toBe(true)
    expect(byClass(nodes, 'settings-subtitle').map((node) => textOf(node.props.children)).join(''))
      .toBe('手动添加的账号凭据仅在本机加密保存。')
  })

  it('gives 插件 its own header with no subtitle, no back arrow and the installed tab first', () => {
    hookState.channels = manageReport()
    const { render } = mountSettings('plugins')
    const nodes = render()
    expect(buttonByLabel(nodes, '插件')!.props['aria-current']).toBe('page')
    // The Puzzle icon from the app's own icon set sits on the nav item.
    const navItem = buttonByLabel(nodes, '插件')!
    expect(directChildren(navItem.props.children)[0].type).toBe(Puzzle)
    expect(textOf(nodes.find((node) => node.type === 'h3')!.props.children)).toBe('插件')
    expect(byClass(nodes, 'settings-subtitle')).toHaveLength(0)
    expect(byClass(nodes, 'settings-heading-back')).toHaveLength(0)
    expect(byClass(nodes, 'channels-manage-title')).toHaveLength(0)
    expect(textOf(nodes)).not.toContain('返回')
    expect(nodes.some((node) => node.type === ChannelPluginsPanel)).toBe(true)
    const tabs = byClass(nodes, 'channel-tab')
    expect(tabs.map((node) => textOf(node.props.children).trim())).toEqual(['已安装 (2)', '插件市场'])
    expect(tabs.map((node) => node.props['aria-selected'])).toEqual([true, false])
  })

  it('keeps the dialog open and the pages put while an install is running', () => {
    hookState.channels = manageReport()
    const { render, onSectionChange, onClose } = mountSettings('plugins')
    const panel = render().find((node) => node.type === ChannelPluginsPanel)!
    panel.props.onLockedChange(true)
    const locked = render()
    expect(buttonByLabel(locked, '模型价格')!.props.disabled).toBe(true)
    expect(buttonByLabel(locked, '关闭弹窗')!.props.disabled).toBe(true)
    buttonByLabel(locked, '模型价格')!.props.onClick()
    buttonByLabel(locked, '关闭弹窗')!.props.onClick()
    // Esc is refused on the same terms: the page stays put while the install runs.
    const dialog = locked.find((node) => node.type === 'dialog')!
    expect(dialog.props.closedby).toBe('none')
    const preventDefault = vi.fn()
    dialog.props.onKeyDown({
      key: 'Escape', currentTarget: dialog, target: { closest: () => dialog },
      defaultPrevented: false, repeat: false, preventDefault
    })
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(onSectionChange).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()

    render().find((node) => node.type === ChannelPluginsPanel)!.props.onLockedChange(false)
    const free = render()
    expect(buttonByLabel(free, '模型价格')!.props.disabled).toBe(false)
    buttonByLabel(free, '模型价格')!.props.onClick()
    expect(onSectionChange).toHaveBeenCalledExactlyOnceWith('prices')
  })

  it('hides 插件 and falls back to 其他账号 — or 账号 — without the registry bridge', () => {
    hookState.registry = null
    const hidden = mountSettings('channels', shallowElements).render()
    const labels = hidden.filter((node) => hasClass(node, 'settings-nav-item'))
      .map((node) => textOf(node.props.children).trim())
    expect(labels).toEqual(['账号', '其他账号', '模型价格', '偏好设置', '自动唤醒', '自动重置', '执行记录', '关于与更新'])
    const fallback = mountSettings('plugins', shallowElements).render()
    expect(textOf(fallback.find((node) => node.type === 'h3')!.props.children)).toBe('其他账号')
    expect(fallback.some((node) => node.type === ChannelPluginsPanel)).toBe(false)

    hookState.channelsAvailable = false
    const accounts = mountSettings('plugins', shallowElements).render()
    expect(textOf(accounts.find((node) => node.type === 'h3')!.props.children)).toBe('账号')
    expect(accounts.some((node) => node.type === ChannelPluginsPanel)).toBe(false)
  })

  it('offers 前往插件安装 on an empty channels page and never a 插件市场 button', () => {
    hookState.channels = report({ installedChannelIds: [], states: [] })
    const { render, onSectionChange } = mountSettings('channels')
    const nodes = render()
    expect(buttonByLabel(nodes, '插件市场')).toBeUndefined()
    expect(textOf(nodes)).not.toContain('插件市场')
    const empty = byClass(nodes, 'channels-empty-state')
    expect(empty).toHaveLength(1)
    expect(textOf(empty[0].props.children)).toContain('尚未安装可用的其他账号插件。')
    buttonByLabel(nodes, '前往插件安装')!.props.onClick()
    expect(onSectionChange).toHaveBeenCalledExactlyOnceWith('plugins')

    hookState.channels = report()
    expect(byClass(render(), 'channels-empty-state')).toHaveLength(0)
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

  it('writes the channel subtitle from the real account count and refresh interval', () => {
    hookState.channels = report({ states: [walletState()] })
    beginRender()
    const nodes = elements(ExternalChannelsPanel({}))
    expect(byClass(nodes, 'channels-group-ident').map((node) => textOf(directChildren(node.props.children)[1].props.children)))
      .toEqual(['1 个账号 · 每 15 分钟刷新', '每 30 分钟刷新'])
  })

  it('opens the add form below the channel heading with the Aliyun guide expanded', () => {
    hookState.channels = report({ states: [walletState(), voucherState()] })
    const nodes = renderPanel()
    // Groups render in installed order: DeepSeek first, then 阿里云代金券.
    byClass(nodes, 'channels-add')[1].props.onClick({ currentTarget: {} })
    const adding = renderPanel()
    const form = adding.find((node) => node.type === 'form')!
    const formText = textOf(form.props.children)
    expect(formText).toContain('添加账号')
    expect(formText).toContain('账号名称')
    expect(formText).not.toContain('留空的凭据字段将保留原值。')
    expect(formText).not.toContain('阿里云代金券')
    expect(formText).not.toContain('每 30 分钟')

    const direct = directChildren(form.props.children)
    const fieldsIndex = direct.findIndex((node) => hasClass(node, 'channel-form-fields'))
    const guideIndex = direct.findIndex((node) => node.type === 'details')
    const actionsIndex = direct.findIndex((node) => hasClass(node, 'channel-form-actions'))
    expect(fieldsIndex).toBeGreaterThanOrEqual(0)
    expect(guideIndex).toBeGreaterThan(fieldsIndex)
    expect(actionsIndex).toBeGreaterThan(guideIndex)

    const details = adding.find((node) => node.type === 'details')!
    expect(details.props.open).toBe(true)
    expect(textOf(adding.find((node) => node.type === 'summary')!.props.children))
      .toBe('如何获取 AccessKey？')
    expect(textOf(details.props.children)).toContain('仅支持阿里云中国站人民币账号。')
    // The add form sits directly after the group header, before the account list.
    const groupChildren = directChildren(byClass(adding, 'channels-group')[1].props.children)
    const headerIndex = groupChildren.findIndex((node) => hasClass(node, 'channels-group-head'))
    const formIndex = groupChildren.findIndex((node) => node.type === 'form')
    const listIndex = groupChildren.findIndex((node) => hasClass(node, 'channel-list'))
    expect(headerIndex).toBeGreaterThanOrEqual(0)
    expect(formIndex).toBeGreaterThan(headerIndex)
    expect(formIndex).toBeLessThan(listIndex)
  })

  it('opens the edit form under its own row with the guide folded, and typing keeps it folded', () => {
    hookState.channels = report({ states: [voucherState({ displayName: 'A账号' })] })
    const nodes = renderPanel()
    byClass(nodes, 'channel-edit')[0].props.onClick({ currentTarget: {} })
    const editing = renderPanel()
    const formSlot = byClass(editing, 'channel-form-slot')
    expect(formSlot).toHaveLength(1)
    const form = editing.find((node) => node.type === 'form')!
    expect(textOf(form.props.children)).toContain('编辑账号')
    expect(textOf(form.props.children)).toContain('留空的凭据字段将保留原值。')
    const secret = editing.find((node) => node.type === 'input' &&
      String(node.props.id).endsWith('-accessKeySecret'))!
    expect(secret.props.placeholder).toBe('')

    const details = editing.find((node) => node.type === 'details')!
    expect(details.props.open).toBe(false)
    details.props.onToggle({ currentTarget: { open: true } })
    const opened = renderPanel()
    expect(opened.find((node) => node.type === 'details')!.props.open).toBe(true)
    const name = opened.find((node) => node.type === 'input' &&
      String(node.props.id).endsWith('-display-name'))!
    name.props.onChange({ currentTarget: { value: 'B账号' } })
    const typed = renderPanel()
    expect(typed.find((node) => node.type === 'details')!.props.open).toBe(true)
  })

  it('re-initialises the guide when the edit target changes', () => {
    hookState.channels = report({
      states: [voucherState({ displayName: 'A账号' }), voucherState({ instanceId: aliyunSecond, displayName: 'B账号' })]
    })
    const nodes = renderPanel()
    byClass(nodes, 'channel-edit')[0].props.onClick({ currentTarget: {} })
    const first = renderPanel()
    first.find((node) => node.type === 'details')!.props.onToggle({ currentTarget: { open: true } })
    expect(renderPanel().find((node) => node.type === 'details')!.props.open).toBe(true)
    byClass(renderPanel(), 'channel-edit')[1].props.onClick({ currentTarget: {} })
    expect(renderPanel().find((node) => node.type === 'details')!.props.open).toBe(false)
  })

  function stubHostBridge() {
    const openExternalUrl = vi.fn(async () => {})
    const copyText = vi.fn(async () => {})
    vi.stubGlobal('window', {
      usageApi: { openExternalUrl, copyText },
      // The copy feedback timer is observed in its first 2.4s window; no real timer is needed.
      setTimeout: () => 1,
      clearTimeout: () => {}
    })
    return { openExternalUrl, copyText }
  }

  function openAliyunAddForm() {
    hookState.channels = report({ states: [walletState()] })
    const nodes = renderPanel()
    byClass(nodes, 'channels-add')[1].props.onClick({ currentTarget: {} })
    return renderPanel()
  }

  const nameInput = (nodes: readonly ReactElement<any>[]) =>
    nodes.find((node) => node.type === 'input' && String(node.props.id).endsWith('-display-name'))!

  it('opens the RAM console links through the host bridge without touching the draft', async () => {
    const bridge = stubHostBridge()
    const adding = openAliyunAddForm()
    expect(byClass(adding, 'channel-guide-link').map((node) => textOf(node.props.children).trim()))
      .toEqual(['打开权限策略页', '打开 RAM 用户页'])

    nameInput(adding).props.onChange({ currentTarget: { value: '未保存的账号' } })
    const typed = renderPanel()
    byClass(typed, 'channel-guide-link')[0].props.onClick()
    await flush()
    expect(bridge.openExternalUrl).toHaveBeenCalledExactlyOnceWith('https://ram.console.aliyun.com/policies')
    const after = renderPanel()
    expect(after.find((node) => node.type === 'details')!.props.open).toBe(true)
    expect(nameInput(after).props.value).toBe('未保存的账号')
    expect(textOf(after)).not.toContain('无法打开该链接')
    expect(bridge.copyText).not.toHaveBeenCalled()
  })

  it('shows a light hint when a console link is refused and keeps the form usable', async () => {
    const bridge = stubHostBridge()
    bridge.openExternalUrl.mockRejectedValueOnce(new Error('不允许打开此链接。'))
    const adding = openAliyunAddForm()
    nameInput(adding).props.onChange({ currentTarget: { value: '未保存的账号' } })
    byClass(renderPanel(), 'channel-guide-link')[1].props.onClick()
    await flush()
    expect(bridge.openExternalUrl).toHaveBeenCalledExactlyOnceWith('https://ram.console.aliyun.com/users')
    const after = renderPanel()
    expect(textOf(after)).toContain('无法打开该链接')
    expect(after.find((node) => node.type === 'details')!.props.open).toBe(true)
    expect(nameInput(after).props.value).toBe('未保存的账号')
    expect(textOf(after)).not.toContain('请填写账号名称。')
  })

  it('places the guide actions in step order on one row and renders the full clickable AI prompt below', async () => {
    const bridge = stubHostBridge()
    const adding = openAliyunAddForm()
    const actionRow = byClass(adding, 'channel-guide-actions')
    expect(actionRow).toHaveLength(1)
    expect(elements(actionRow[0].props.children)
      .filter((node) => node.type === 'button')
      .map((node) => textOf(node.props.children).trim()))
      .toEqual(['打开权限策略页', '复制权限策略', '打开 RAM 用户页'])
    expect(textOf(byClass(adding, 'channel-guide-prompt-tag')[0].props.children)).toBe('推荐')
    expect(textOf(adding)).toContain('也可以直接将下面这段提示词粘贴给你的Agent：')
    const promptBox = byClass(adding, 'channel-guide-prompt')
    expect(promptBox).toHaveLength(1)
    expect(textOf(promptBox[0].props.children)).toBe('请每次只给我 1 步操作指令。')

    byClass(adding, 'channel-guide-button')[0].props.onClick()
    await flush()
    expect(bridge.copyText).toHaveBeenCalledExactlyOnceWith('{"Version":"1"}')
    const copied = renderPanel()
    expect(byClass(copied, 'channel-guide-button').map((node) => textOf(node.props.children).trim()))
      .toEqual(['已复制'])
    expect(byClass(copied, 'channel-guide-prompt-status')).toHaveLength(0)
    expect(copied.find((node) => node.type === 'details')!.props.open).toBe(true)

    byClass(copied, 'channel-guide-prompt')[0].props.onClick()
    await flush()
    expect(bridge.copyText).toHaveBeenLastCalledWith('请每次只给我 1 步操作指令。')
    const promptCopied = renderPanel()
    expect(textOf(byClass(promptCopied, 'channel-guide-prompt-status')[0].props.children).trim())
      .toBe('已复制')
  })

  it('keeps a failed prompt copy inside its own status without touching the policy button', async () => {
    const bridge = stubHostBridge()
    bridge.copyText.mockRejectedValueOnce(new Error('clipboard unavailable'))
    const adding = openAliyunAddForm()
    byClass(adding, 'channel-guide-prompt')[0].props.onClick()
    await flush()
    expect(bridge.copyText).toHaveBeenCalledExactlyOnceWith('请每次只给我 1 步操作指令。')
    const failed = renderPanel()
    expect(byClass(failed, 'channel-guide-button').map((node) => textOf(node.props.children).trim()))
      .toEqual(['复制权限策略'])
    expect(textOf(byClass(failed, 'channel-guide-prompt-status')[0].props.children).trim())
      .toBe('复制失败')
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
    const envName = byClass(envRow, 'channel-name')[0]
    expect(textOf(envName.props.children)).toContain('来自环境变量')
    expect(textOf(envName.props.children)).toContain('DEEPSEEK_API_KEY')
    expect(envName.props.title).toBe('DEEPSEEK_API_KEY')
    expect(byClass(envRow, 'channel-toggle')).toHaveLength(2)
    expect(byClass(envRow, 'channel-edit')).toHaveLength(0)
    expect(byClass(envRow, 'channel-remove')).toHaveLength(0)
    const manualRow = elements(rows[1].props.children)
    expect(textOf(byClass(manualRow, 'channel-name')[0].props.children)).toBe('手动主账号')
    expect(byClass(manualRow, 'channel-edit')).toHaveLength(1)
    expect(byClass(manualRow, 'channel-remove')).toHaveLength(1)
  })
})

describe('local ledger and registry copy (SPEC 026)', () => {
  it('parses and formats the local ledger balance without a float', () => {
    expect(ledgerBalanceCents('100.00')).toBe('10000')
    expect(ledgerBalanceCents('0.5')).toBe('50')
    expect(ledgerBalanceCents('12.345')).toBeNull()
    expect(ledgerBalanceCents('-1')).toBeNull()
    expect(ledgerBalanceCents('abc')).toBeNull()
    expect(ledgerBalanceInput('8766')).toBe('87.66')
    expect(ledgerBalanceInput(null)).toBe('')
    expect(ledgerStartedAtIso('')).toBeNull()
    expect(ledgerStartedAtIso('2026-12-01T10:00')).toBe(new Date('2026-12-01T10:00').toISOString())
  })

  it('writes 尚未检查 or 上次检查 with the local clock and date', () => {
    const at = '2026-12-14T06:30:00.000Z'
    const date = new Date(at)
    const clock = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
    expect(channelCheckText(at, Date.parse(at))).toBe(`上次检查：今天 ${clock}`)
    expect(channelCheckText(null)).toBe('尚未检查')
    expect(channelCheckText('not-a-date')).toBe('尚未检查')
  })
})

describe('插件 page: market and installed records (SPEC 026 §4 / SPEC 030 §2.4 / SPEC 031 §2.2)', () => {
  beforeEach(() => {
    hookState.channels = manageReport()
  })

  /** Open the 插件市场 tab (second segmented tab; default is 已安装). */
  function openMarket() {
    byClass(renderPlugins(), 'channel-tab')[1].props.onClick()
    return renderPlugins()
  }

  const rowNames = (nodes: readonly ReactElement<any>[]) => byClass(nodes, 'channel-catalog-row')
    .map((row) => textOf(byClass(elements(row.props.children), 'channel-catalog-name')[0].props.children))
  const rowMark = (row: ReactElement<any>) => byClass(elements(row.props.children), 'channel-mark')[0]
  const searchInput = (nodes: readonly ReactElement<any>[]) =>
    nodes.find((node) => node.type === 'input' && hasClass(node, 'channels-search-input'))!

  it('opens on 已安装 by default and switches to 插件市场 with every catalog entry, icon and intro', () => {
    const initial = renderPlugins()
    const initialTabs = byClass(initial, 'channel-tab')
    expect(initialTabs.map((node) => textOf(node.props.children).trim())).toEqual(['已安装 (2)', '插件市场'])
    expect(initialTabs.map((node) => node.props['aria-selected'])).toEqual([true, false])
    // The page repeats neither the title nor a back arrow: the settings header owns both.
    expect(byClass(initial, 'channels-manage-title')).toHaveLength(0)
    expect(textOf(initial)).not.toContain('返回')

    const nodes = openMarket()
    const tabs = byClass(nodes, 'channel-tab')
    expect(tabs.map((node) => node.props['aria-selected'])).toEqual([false, true])

    const rows = byClass(nodes, 'channel-catalog-row')
    expect(rowNames(nodes)).toEqual(['DeepSeek', '阿里云代金券', '示例钱包', '不兼容渠道'])
    // The row draws exactly what the host verified: a PNG for one channel, an SVG for another,
    // and the neutral placeholder for an entry the host has no icon for.
    expect(rowMark(rows[0]).type).toBe('img')
    expect(rowMark(rows[0]).props.src).toBe(pngIcon)
    expect(rowMark(rows[2]).props.src).toBe(svgIcon)
    expect(rowMark(rows[3]).type).toBe('svg')
    expect(rowMark(rows[3]).props['data-icon-fallback']).toBe('true')
    // One introduction line per row, straight from the signed entry.
    expect(textOf(rows[2].props.children)).toContain('示例钱包接口，用来演示安装与权限确认。')
    expect(textOf(rows[1].props.children)).toContain('查询中国站现金代金券余额与最早到期时间。')
    // Installed entries stay listed but only say 已安装; 安装 appears once, 卸载 not at all.
    expect(byClass(nodes, 'channel-catalog-installed').map((node) => textOf(node.props.children)))
      .toEqual(['已安装', '已安装'])
    expect(nodes.filter((node) => node.type === 'button' && textOf(node.props.children).trim() === '安装')).toHaveLength(1)
    expect(nodes.filter((node) => node.type === 'button' && textOf(node.props.children).trim() === '卸载')).toHaveLength(0)
    expect(textOf(nodes)).toContain('当前版本不支持该渠道')
    expect(textOf(byClass(nodes, 'channels-manage-status')[0].props.children)).toContain('上次检查')
    // No unrelated explanatory labels are added to the catalog rows.
    expect(textOf(nodes)).not.toContain('可用')
  })

  it('shows the signed 其他账号 type next to the name and the author after the version', () => {
    const installed = renderPlugins()
    expect(byClass(installed, 'channel-catalog-category').map((node) => textOf(node.props.children)))
      .toEqual(['其他账号', '其他账号'])
    expect(byClass(installed, 'channel-catalog-author').map((node) => textOf(node.props.children)))
      .toEqual(['Henry-916', 'Henry-916'])

    const nodes = openMarket()
    // SPEC 032 §2.3 — the title line holds the name and, when the entry declares one, the type.
    const titles = byClass(nodes, 'channel-catalog-title')
    expect(titles).toHaveLength(4)
    expect(elements(titles[0].props.children).map((node) => textOf(node.props.children)))
      .toEqual(['DeepSeek', '其他账号'])
    expect(byClass(nodes, 'channel-catalog-category').map((node) => textOf(node.props.children)))
      .toEqual(['其他账号', '其他账号', '其他账号'])
    // An entry without a type renders the name alone: no empty pill, no guessed label.
    expect(elements(titles[3].props.children).map((node) => textOf(node.props.children)))
      .toEqual(['不兼容渠道'])
    expect(byClass(nodes, 'channel-catalog-author').map((node) => textOf(node.props.children)))
      .toEqual(['Henry-916', 'Henry-916', 'wallet-team', 'someone-else'])
    // The author sits in the metadata line right after the version, without a 作者： prefix.
    const meta = byClass(nodes, 'channel-catalog-meta')
    expect(elements(meta[0].props.children).map((node) => textOf(node.props.children)))
      .toEqual(['v1.0.0', 'Henry-916'])
    expect(textOf(nodes)).not.toContain('作者：')
  })

  it('searches by author and by plugin type as well as by name or introduction', () => {
    const nodes = openMarket()
    searchInput(nodes).props.onChange({ currentTarget: { value: 'henry-916' } })
    expect(rowNames(renderPlugins())).toEqual(['DeepSeek', '阿里云代金券'])

    searchInput(renderPlugins()).props.onChange({ currentTarget: { value: '其他账号' } })
    expect(rowNames(renderPlugins())).toEqual(['DeepSeek', '阿里云代金券', '示例钱包'])

    searchInput(renderPlugins()).props.onChange({ currentTarget: { value: 'wallet-team' } })
    expect(rowNames(renderPlugins())).toEqual(['示例钱包'])

    // The filter still reaches the installed tab through the same author field.
    byClass(renderPlugins(), 'channel-tab')[0].props.onClick()
    searchInput(renderPlugins()).props.onChange({ currentTarget: { value: 'henry-916' } })
    expect(rowNames(renderPlugins())).toEqual(['DeepSeek', '阿里云代金券'])
    searchInput(renderPlugins()).props.onChange({ currentTarget: { value: 'wallet-team' } })
    expect(rowNames(renderPlugins())).toEqual([])
    expect(textOf(renderPlugins())).toContain('没有匹配的插件')
  })

  it('asks for the host policy permission of a user-installed deepseek and names its type and author', () => {
    // SPEC 032 §2.2 — deepseek is no longer preinstalled: it is a marketplace row whose dialog must
    // still show the exact address and credential fields the host policy will enforce.
    hookState.channels = manageReport({
      definitions: [],
      installed: [],
      installedChannelIds: [],
      states: [],
      catalog: [{
        id: deepseekFixture.id,
        name: deepseekFixture.name,
        version: deepseekFixture.version,
        schemaVersion: 1,
        minAppVersion: '0.8.1',
        size: 837,
        source: 'registry',
        status: 'available',
        description: '读取官方余额接口里的充值余额与赠金。',
        author: 'Henry-916',
        category: 'external-channel',
        sha256: 'a'.repeat(64),
        grantFingerprint: null,
        permissions: {
          url: 'https://api.deepseek.com/user/balance',
          method: 'GET',
          authType: 'bearer',
          credentialKeys: ['apiKey'],
          mappingKind: 'wallet_balance'
        }
      }]
    })
    buttonByLabel(openMarket(), '安装')!.props.onClick()
    const text = textOf(renderPlugins().find((node) => node.props?.role === 'dialog')!.props.children)
    expect(text).toContain('类型')
    expect(text).toContain('其他账号')
    expect(text).toContain('作者')
    expect(text).toContain('Henry-916')
    expect(text).toContain('请求地址')
    expect(text).toContain('https://api.deepseek.com/user/balance')
    expect(text).toContain('凭据字段')
    expect(text).toContain('apiKey')
  })

  it('shows 已安装 with the local records, the source pill and 卸载, then switches to 插件市场', () => {
    const nodes = renderPlugins()
    expect(byClass(nodes, 'channel-tab').map((node) => node.props['aria-selected'])).toEqual([true, false])

    const rows = byClass(nodes, 'channel-catalog-row')
    expect(rowNames(nodes)).toEqual(['DeepSeek', '阿里云代金券'])
    expect(byClass(nodes, 'channel-catalog-source').map((node) => textOf(node.props.children)))
      .toEqual(['内置', '内置'])
    expect(byClass(nodes, 'channel-catalog-installed')).toHaveLength(0)
    expect(nodes.filter((node) => node.type === 'button' && textOf(node.props.children).trim() === '卸载')).toHaveLength(2)
    expect(nodes.filter((node) => node.type === 'button' && textOf(node.props.children).trim() === '安装')).toHaveLength(0)
    expect(rowMark(rows[1]).props.src).toBe(svgIcon)
    // The introduction still follows the record through its catalog entry.
    expect(textOf(rows[0].props.children)).toContain('读取官方余额接口里的充值余额与赠金。')

    byClass(nodes, 'channel-tab')[1].props.onClick()
    expect(rowNames(renderPlugins())).toEqual(['DeepSeek', '阿里云代金券', '示例钱包', '不兼容渠道'])
  })

  it('gives every source the one quiet pill and warns that a local rule never self-updates', () => {
    hookState.channels = manageReport({
      installed: [
        ...manageReport().installed,
        {
          id: 'local-opencsg', name: 'OpenCSG 本地估算', version: '1.0.0', source: 'local',
          sha256: 'e'.repeat(64), grantFingerprint: null, status: 'active'
        }
      ]
    })
    const sources = byClass(renderPlugins(), 'channel-catalog-source')
    expect(sources.map((node) => textOf(node.props.children))).toEqual(['内置', '内置', '本地'])
    const local = sources.filter((node) => node.props['data-source'] === 'local')
    expect(local).toHaveLength(1)
    expect(local[0].props.title).toBe('旧版手动导入的本地规则，请卸载后从插件市场安装对应渠道。')
    // Only the local row carries the promise; the others stay silent.
    expect(sources.filter((node) => node.props['data-source'] !== 'local')
      .every((node) => node.props.title === undefined)).toBe(true)
  })

  it('filters by name, id or introduction and says 没有匹配的插件 when nothing is left', () => {
    const nodes = openMarket()
    expect(searchInput(nodes).props.placeholder).toBe('搜索插件名称或简介...')

    searchInput(nodes).props.onChange({ currentTarget: { value: '示例钱包' } })
    expect(rowNames(renderPlugins())).toEqual(['示例钱包'])

    searchInput(renderPlugins()).props.onChange({ currentTarget: { value: 'BROKEN' } })
    expect(rowNames(renderPlugins())).toEqual(['不兼容渠道'])

    searchInput(renderPlugins()).props.onChange({ currentTarget: { value: '代金券余额' } })
    expect(rowNames(renderPlugins())).toEqual(['阿里云代金券'])

    searchInput(renderPlugins()).props.onChange({ currentTarget: { value: '  ' } })
    expect(rowNames(renderPlugins())).toEqual(['DeepSeek', '阿里云代金券', '示例钱包', '不兼容渠道'])

    searchInput(renderPlugins()).props.onChange({ currentTarget: { value: 'zzz' } })
    const empty = renderPlugins()
    expect(rowNames(empty)).toEqual([])
    expect(textOf(empty)).toContain('没有匹配的插件')
  })

  it('never hides an installed row from the search, and keeps the filter across tabs', () => {
    const nodes = openMarket()
    searchInput(nodes).props.onChange({ currentTarget: { value: 'deepseek' } })
    byClass(renderPlugins(), 'channel-tab')[0].props.onClick()
    const installed = renderPlugins()
    expect(rowNames(installed)).toEqual(['DeepSeek'])
    expect(searchInput(installed).props.value).toBe('deepseek')
  })

  it('asks for no network permission when the signed entry is a local estimate ledger', () => {
    hookState.channels = manageReport({
      catalog: [
        ...manageReport().catalog,
        {
          id: 'opencsg', name: 'OpenCSG', version: '1.0.0', schemaVersion: 1, minAppVersion: '0.8.0',
          size: 1024, source: 'registry', status: 'available',
          sha256: 'e'.repeat(64), grantFingerprint: null, kind: 'local_usage_ledger'
        }
      ]
    })
    const nodes = openMarket()
    const row = byClass(nodes, 'channel-catalog-row')
      .find((candidate) => textOf(elements(candidate.props.children)).includes('OpenCSG'))!
    const install = elements(row.props.children)
      .find((node) => node.type === 'button' && textOf(node.props.children).trim() === '安装')!
    install.props.onClick()

    const dialog = dialogOf(renderPlugins())
    const text = textOf(dialog.props.children)
    expect(text).toContain('权限')
    expect(text).toContain('仅读取本机 OpenCode 用量')
    // A network-free ledger carries no request address and no credential field.
    expect(text).not.toContain('请求地址')
    expect(text).not.toContain('凭据字段')
  })

  it('reports 尚未检查 before the first check and the result of a manual check', async () => {
    hookState.channels = manageReport({
      registry: {
        lastCheckedAt: null, lastSuccessAt: null, status: 'idle',
        updatedCount: 0, lastError: null, failureCount: 0
      }
    })
    const nodes = renderPlugins()
    expect(textOf(byClass(nodes, 'channels-manage-status')[0].props.children)).toBe('尚未检查')

    hookState.registry.checkUpdates.mockResolvedValueOnce(manageReport({
      registry: {
        lastCheckedAt: '2026-12-14T07:00:00.000Z', lastSuccessAt: '2026-12-14T07:00:00.000Z',
        status: 'ok', updatedCount: 2, lastError: null, failureCount: 0
      }
    }))
    buttonByLabel(renderPlugins(), '检查更新')!.props.onClick()
    await flush()
    expect(hookState.registry.checkUpdates).toHaveBeenCalledTimes(1)
    expect(textOf(renderPlugins())).toContain('已更新 2 个渠道')

    hookState.registry.checkUpdates.mockResolvedValueOnce(null)
    buttonByLabel(renderPlugins(), '检查更新')!.props.onClick()
    await flush()
    expect(textOf(renderPlugins())).toContain('暂时无法检查更新，仍可使用已安装的渠道')
  })

  it('shows the exact request and credential in the install dialog and re-asks on registry_entry_changed', async () => {
    buttonByLabel(openMarket(), '安装')!.props.onClick()
    const dialog = renderPlugins().find((node) => node.props?.role === 'dialog')!
    const dialogText = textOf(dialog.props.children)
    expect(dialogText).toContain('示例钱包')
    expect(dialogText).toContain('v1.2.0')
    expect(dialogText).toContain('示例钱包接口，用来演示安装与权限确认。')
    expect(dialogText).toContain('https://wallet.example.com/balance')
    expect(dialogText).toContain('apiKey')
    // SPEC 030 §2.4 — the dialog header draws the same shipped icon, never a brand drawing.
    const head = byClass(elements(dialog.props.children), 'channel-dialog-head')[0]
    const headMark = byClass(elements(head.props.children), 'channel-mark')[0]
    expect(headMark.type).toBe('img')
    expect(headMark.props.src).toBe(svgIcon)

    hookState.registry.install.mockRejectedValueOnce(new Error('channels: registry_entry_changed'))
    hookState.registry.reload.mockImplementationOnce(async () => {
      const moved = manageReport({
        catalog: manageReport().catalog.map((entry) => entry.id === 'wallet-demo'
          ? { ...entry, version: '1.3.0', sha256: '9'.repeat(64) }
          : entry)
      })
      hookState.channels = moved
      return moved
    })
    buttonByLabel(renderPlugins(), '确认安装')!.props.onClick()
    await flush()
    expect(hookState.registry.install).toHaveBeenCalledWith({
      channelId: 'wallet-demo',
      expectedSha256: 'c'.repeat(64),
      expectedGrantFingerprint: 'f'.repeat(64)
    })
    expect(hookState.registry.reload).toHaveBeenCalledTimes(1)
    const refreshed = renderPlugins()
    expect(textOf(refreshed)).toContain('渠道版本或权限已更新，请重新确认')
    expect(textOf(refreshed.find((node) => node.props?.role === 'dialog')!.props.children)).toContain('v1.3.0')
  })

  function dialogOf(nodes: readonly ReactElement<any>[]) {
    return nodes.find((node) => node.props?.role === 'dialog')!
  }

  it('submits the version and permission it showed even when the catalog updates behind the dialog', async () => {
    buttonByLabel(openMarket(), '安装')!.props.onClick()
    expect(textOf(dialogOf(renderPlugins()).props.children)).toContain('v1.2.0')

    // A background check accepts a newer directory while the dialog is open.
    hookState.channels = manageReport({
      catalog: manageReport().catalog.map((entry) => entry.id === 'wallet-demo'
        ? {
            ...entry,
            version: '1.3.0',
            sha256: '9'.repeat(64),
            grantFingerprint: '8'.repeat(64),
            grant: { ...walletDemoGrant, url: 'https://moved.example.com/balance' }
          }
        : entry)
    })
    const afterUpdate = renderPlugins()
    const dialogText = textOf(dialogOf(afterUpdate).props.children)
    expect(dialogText).toContain('v1.2.0')
    expect(dialogText).toContain('https://wallet.example.com/balance')
    expect(dialogText).not.toContain('v1.3.0')
    expect(dialogText).not.toContain('moved.example.com')

    buttonByLabel(afterUpdate, '确认安装')!.props.onClick()
    await flush()
    expect(hookState.registry.install).toHaveBeenCalledExactlyOnceWith({
      channelId: 'wallet-demo',
      expectedSha256: 'c'.repeat(64),
      expectedGrantFingerprint: 'f'.repeat(64)
    })
    expect(renderPlugins().some((node) => node.props?.role === 'dialog')).toBe(false)
  })

  it('re-locks the refreshed row after registry_entry_changed and waits for a second click', async () => {
    buttonByLabel(openMarket(), '安装')!.props.onClick()

    const moved = manageReport({
      catalog: manageReport().catalog.map((entry) => entry.id === 'wallet-demo'
        ? { ...entry, version: '1.3.0', sha256: '9'.repeat(64), grantFingerprint: '8'.repeat(64) }
        : entry)
    })
    hookState.registry.install.mockRejectedValueOnce(new Error('channels: registry_entry_changed'))
    hookState.registry.reload.mockImplementationOnce(async () => {
      hookState.channels = moved
      return moved
    })
    buttonByLabel(renderPlugins(), '确认安装')!.props.onClick()
    await flush()
    // The first click submitted only what it showed; nothing is installed silently.
    expect(hookState.registry.install).toHaveBeenCalledTimes(1)
    const refreshed = renderPlugins()
    expect(textOf(refreshed)).toContain('渠道版本或权限已更新，请重新确认')
    expect(textOf(dialogOf(refreshed).props.children)).toContain('v1.3.0')

    buttonByLabel(refreshed, '确认安装')!.props.onClick()
    await flush()
    expect(hookState.registry.install).toHaveBeenCalledTimes(2)
    expect(hookState.registry.install).toHaveBeenLastCalledWith({
      channelId: 'wallet-demo',
      expectedSha256: '9'.repeat(64),
      expectedGrantFingerprint: '8'.repeat(64)
    })
  })

  it('never installs the old snapshot when the entry disappeared after registry_entry_changed', async () => {
    buttonByLabel(openMarket(), '安装')!.props.onClick()

    const withoutEntry = manageReport({
      catalog: manageReport().catalog.filter((entry) => entry.id !== 'wallet-demo')
    })
    hookState.registry.install.mockRejectedValueOnce(new Error('channels: registry_entry_changed'))
    hookState.registry.reload.mockImplementationOnce(async () => {
      hookState.channels = withoutEntry
      return withoutEntry
    })
    buttonByLabel(renderPlugins(), '确认安装')!.props.onClick()
    await flush()
    expect(hookState.registry.install).toHaveBeenCalledTimes(1)
    const nodes = renderPlugins()
    expect(nodes.some((node) => node.props?.role === 'dialog')).toBe(false)
    expect(textOf(nodes)).toContain('该渠道已不在插件市场中，无法安装。')
    expect(buttonByLabel(nodes, '确认安装')).toBeUndefined()
  })

  it('keeps both uninstall guards actionable', async () => {
    // 卸载 lives on the default 已安装 tab, next to the record it removes.
    hookState.registry.uninstall.mockRejectedValueOnce(new Error('channels: has_manual_instances'))
    buttonByLabel(renderPlugins(), '卸载')!.props.onClick()
    await flush()
    expect(hookState.registry.uninstall).toHaveBeenCalledWith({ channelId: 'deepseek' })
    expect(textOf(renderPlugins())).toContain('请先删除该渠道下的账号。')

    hookState.registry.uninstall.mockRejectedValueOnce(new Error('channels: has_env_instance'))
    buttonByLabel(renderPlugins(), '卸载')!.props.onClick()
    await flush()
    expect(textOf(renderPlugins())).toContain('检测到环境变量账号，请先移除对应环境变量并重启应用。')
  })

  it('says 正在读取插件 while the first report is still loading', () => {
    hookState.channels = null
    const nodes = renderPlugins()
    const loading = byClass(nodes, 'channels-loading')
    expect(loading).toHaveLength(1)
    expect(textOf(loading[0].props.children)).toBe('正在读取插件…')
    expect(loading[0].props.role).toBe('status')
  })
})

describe('local estimate form and presentation (SPEC 026 §4 / SPEC 029 §2.4)', () => {
  function renderTrayPanel() {
    beginRender()
    return elements(TrayPanel())
  }

  it('saves a local estimate and disables the second account once one exists', async () => {
    hookState.channels = localReport()
    const saveChannelInstance = vi.fn(async () => {})
    vi.stubGlobal('window', { usageApi: { saveChannelInstance } })

    buttonByLabel(renderPanel(), '添加账号')!.props.onClick({ currentTarget: {} })
    const form = renderPanel().find((node) => node.type === 'form')!
    const formText = textOf(form.props.children)
    expect(formText).toContain('起算时间')
    expect(formText).toContain('起始余额（元）')
    expect(formText).toContain('按起算时间后的本机 OpenCSG 渠道模型的用量，依渠道定价扣减余额。')
    expect(formText).not.toContain('统计本机 OpenCode 中 opencsg/* 的全部用量，不区分账号。')
    expect(formText).not.toContain('保存并验证')

    const input = (id: string) => renderPanel().find((node) =>
      node.type === 'input' && String(node.props.id).endsWith(id))!
    expect(input('-started-at').props).toMatchObject({
      min: '2000-01-01T00:00',
      max: '9999-12-31T23:59'
    })
    input('-display-name').props.onChange({ currentTarget: { value: '本地主账号' } })
    input('-started-at').props.onChange({ currentTarget: { value: '2026-12-01T10:00' } })
    input('-initial-balance').props.onChange({ currentTarget: { value: '100.00' } })
    await renderPanel().find((node) => node.type === 'form')!.props.onSubmit({ preventDefault: () => {} })
    await flush()
    expect(saveChannelInstance).toHaveBeenCalledWith(expect.objectContaining({
      channelId: 'local-opencsg',
      displayName: '本地主账号',
      credentials: {},
      ledgerConfig: {
        startedAt: new Date('2026-12-01T10:00').toISOString(),
        initialBalanceCents: '10000'
      }
    }))

    hookState.channels = localReport({ states: [localState()] })
    const withAccount = renderPanel()
    // SPEC 028 §2.4 — the button disappears entirely instead of sitting there disabled.
    expect(byClass(withAccount, 'channels-add')).toHaveLength(0)
    expect(byClass(withAccount, 'channel-estimated').map((node) => textOf(node.props.children)))
      .toEqual(['估算余额'])
  })

  it('names the balance field in the currency the local rule declares', () => {
    const usdLocal = { ...localChannel, id: 'local-usd', name: 'USD 本地估算', currency: 'USD' } as unknown as ChannelDefinition
    hookState.channels = localReport({ definitions: [usdLocal], installedChannelIds: ['local-usd'] })
    byClass(renderPanel(), 'channels-add')[0].props.onClick({ currentTarget: {} })
    const form = renderPanel().find((node) => node.type === 'form')!
    expect(textOf(form.props.children)).toContain('起始余额（美元）')
  })

  it('marks the estimate and the insufficient local usage in the account view', () => {
    const nodes = renderLimits(localReport({ states: [localState()] }))
    const card = byClass(nodes, 'channel-wallet-card')[0]
    expect(textOf(card.props.children)).toContain('估算余额')
    expect(textOf(card.props.children)).toContain('¥87.66')
    expect(card.props['data-estimated']).toBe('true')

    const insufficient = renderLimits(localReport({
      states: [localState({ metric: null, issue: { code: 'insufficient_usage' } as any })]
    }))
    expect(textOf(insufficient)).toContain('用量不足，暂时无法估算')
    expect(textOf(insufficient)).not.toContain('暂无有效余额')
  })

  it('marks a pinned estimate in the tray without changing the row layout', () => {
    hookState.limits = { report: emptyLimits, loading: false, refreshing: false, failed: false, refresh: vi.fn(async () => {}) }
    hookState.channels = localReport({ states: [localState({ pinToTray: true })] })
    const nodes = renderTrayPanel()
    const row = byClass(nodes, 'tray-channel-row')[0]
    expect(textOf(row.props.children)).toContain('¥87.66')
    expect(row.props['aria-label']).toContain('估算余额')
  })

  it('renders a tutorial link outside the host allowlist as plain text and never opens it', () => {
    const openExternalUrl = vi.fn(async () => {})
    vi.stubGlobal('window', { usageApi: { openExternalUrl, copyText: vi.fn(async () => {}) }, setTimeout: () => 1, clearTimeout: () => {} })
    const guided = {
      ...deepseek,
      setupGuide: {
        title: '如何获取密钥？',
        steps: ['第一步'],
        links: [
          { label: '外部教程', url: 'https://example.com/guide' },
          { label: '允许的控制台', url: 'https://github.com/settings/tokens' }
        ]
      }
    } as ChannelDefinition
    hookState.channels = report({
      definitions: [guided],
      installedChannelIds: ['deepseek'],
      states: [walletState()]
    })
    byClass(renderPanel(), 'channels-add')[0].props.onClick({ currentTarget: {} })
    const adding = renderPanel()
    expect(byClass(adding, 'channel-guide-link').map((node) => textOf(node.props.children).trim()))
      .toEqual(['允许的控制台'])
    expect(byClass(adding, 'channel-guide-url').map((node) => textOf(node.props.children)))
      .toEqual(['https://example.com/guide'])
    expect(openExternalUrl).not.toHaveBeenCalled()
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

  it('renders the Aliyun auxiliary ratio and YYYY-MM-DD expiry', () => {
    hookState.channels = report({ states: [voucherState({ pinToTray: true })] })
    const nodes = renderTray()
    const row = byClass(nodes, 'tray-channel-row')[0]
    expect(textOf(row.props.children)).toContain('¥88.00')
    expect(byClass(elements(row.props.children), 'tray-channel-ratio-fill')[0].props.style).toEqual({ width: '88%' })
    const date = channelLocalDate('2099-05-28T04:00:00.000Z')!
    expect(date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(textOf(row.props.children)).toContain(date)
    expect(textOf(row.props.children)).not.toContain(date.replaceAll('-', '/'))
  })

  it('shows 来自环境变量 for a pinned env account while its row keeps the variable name', () => {
    hookState.channels = report({
      states: [walletState({
        instanceId: 'env:deepseek', displayName: 'DEEPSEEK_API_KEY', source: 'env', pinToTray: true
      })]
    })
    const nodes = renderTray()
    const row = byClass(nodes, 'tray-channel-row')[0]
    const name = byClass(elements(row.props.children), 'tray-channel-name')[0]
    expect(textOf(name.props.children)).toContain('来自环境变量')
    expect(textOf(name.props.children)).toContain('DEEPSEEK_API_KEY')
    expect(row.props['aria-label']).toContain('DEEPSEEK_API_KEY')
    // The hover entry is always wired for env names, even when nothing is truncated.
    expect(typeof name.props.onPointerEnter).toBe('function')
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
  hookState.registry = registryActions()
  hookState.limits = null
  hookState.channelRefresh.mockClear()
  hookState.channelSaveHidden.mockClear()
  vi.unstubAllGlobals()
})
