import { normalizeGrantUrl } from '../../shared/channelTypes'
import type {
  ChannelDefinition,
  ChannelErrorCode,
  ChannelPermissionSummary,
  ChannelRegistryGrant,
  ChannelRequest
} from '../../shared/channelTypes'

/** 网络护栏：超时、响应体与解析数组的硬上限（SPEC 025 §2.2.1）。 */
export const REQUEST_TIMEOUT_MS = 10_000
export const MAX_RESPONSE_BYTES = 1024 * 1024
export const MAX_ARRAY_ITEMS = 500

/** 宿主保留头：规则自定义头一律不得覆盖（大小写不敏感，`x-acs-*` 为前缀）。 */
const RESERVED_HEADERS = new Set(['authorization', 'host', 'cookie', 'content-length'])

export function isReservedHeader(name: string): boolean {
  const normalized = name.toLowerCase()
  return RESERVED_HEADERS.has(normalized) || normalized.startsWith('x-acs-')
}

/**
 * 宿主白名单声明的可自动读取环境变量：绝不从渠道定义 JSON 读取，
 * 避免远程规则指定任意系统变量名。
 */
export interface HostEnvCredentialPolicy {
  /** 账号页与设置页直接显示的实例名称（与环境变量名一致）。 */
  displayName: string
  /** 渠道凭据字段键 -> 宿主允许读取的环境变量名。 */
  fields: Record<string, string>
}

/**
 * 渠道定义里的请求只是一份数据。宿主只按下面这份白名单授权，
 * 未知渠道、越权端点/方法/操作/查询参数、覆盖保留头都判 `policy_denied`。
 */
export interface HostChannelPolicy {
  /** 允许的 HTTPS 端点（按 origin + pathname 精确匹配，URL 本身不得携带查询串）。 */
  urls: string[]
  methods: Array<'GET' | 'POST'>
  authTypes: string[]
  acsAction?: string
  acsVersion?: string
  /** 是否允许声明 `request.query`；URL 中的查询串始终禁止。 */
  allowQuery?: boolean
  /** 声明查询参数的严格白名单：其余键或值一律越权。 */
  allowedQuery?: Record<string, readonly string[]>
  /** 仅当宿主明确授权时，允许自动读取本机指定环境变量作为默认只读实例。 */
  envCredentials?: HostEnvCredentialPolicy
}

export const hostChannelPolicies: Record<string, HostChannelPolicy> = {
  deepseek: {
    urls: ['https://api.deepseek.com/user/balance'],
    methods: ['GET'],
    authTypes: ['bearer'],
    allowQuery: false,
    envCredentials: {
      displayName: 'DEEPSEEK_API_KEY',
      fields: { apiKey: 'DEEPSEEK_API_KEY' }
    }
  },
  'aliyun-coupons': {
    urls: ['https://business.aliyuncs.com/'],
    methods: ['POST'],
    authTypes: ['aliyun-acs3'],
    acsAction: 'QueryCashCoupons',
    acsVersion: '2017-12-14',
    allowQuery: true,
    allowedQuery: { EffectiveOrNot: ['true'] }
  }
}

export function envInstanceIdFor(channelId: string): string {
  return `env:${channelId}`
}

export function isEnvInstanceId(instanceId: string): boolean {
  return instanceId.startsWith('env:')
}

export function getHostEnvCredentialPolicy(channelId: string): HostEnvCredentialPolicy | null {
  if (!Object.prototype.hasOwnProperty.call(hostChannelPolicies, channelId)) return null
  return hostChannelPolicies[channelId]?.envCredentials ?? null
}

/** The summaries of the host's own built-in channels; the table `hostPolicyPermissionSummary` serves. */
const hostPolicyPermissionSummaries: Record<string, ChannelPermissionSummary> = {
  deepseek: {
    url: 'https://api.deepseek.com/user/balance',
    method: 'GET',
    authType: 'bearer',
    credentialKeys: ['apiKey'],
    mappingKind: 'wallet_balance'
  },
  'aliyun-coupons': {
    url: 'https://business.aliyuncs.com/',
    method: 'POST',
    authType: 'aliyun-acs3',
    credentialKeys: ['accessKeyId', 'accessKeySecret'],
    mappingKind: 'aliyun_cash_coupons'
  }
}

/**
 * SPEC 032 §2.2 — the install dialog's permission summary for a channel whose permission is decided
 * by the host policy itself (the built-in ids), so a user-installed `deepseek` or `aliyun-coupons`
 * still shows its exact request address and credential fields after the app stopped shipping it.
 *
 * The values restate `hostChannelPolicies` — the endpoint, the method and the auth type have to
 * match the same table the runtime request gate reads — plus the mapping kind and the credential
 * keys the dialog names. Any other id (a registry-only rule, a local ledger) has no host policy, so
 * it gets no summary: its permissions come from its signed grant or from nothing at all.
 */
export function hostPolicyPermissionSummary(
  channelId: string
): ChannelPermissionSummary | undefined {
  if (!Object.prototype.hasOwnProperty.call(hostChannelPolicies, channelId)) return undefined
  const summary = hostPolicyPermissionSummaries[channelId]
  if (summary === undefined) return undefined
  return { ...summary, credentialKeys: [...summary.credentialKeys] }
}

/* --------------------------------------------------------------------------------------------
 * SPEC 026 §3.2 — signed registry grants
 *
 * A signed directory may ask for exactly one extra permission: a single `GET` + bearer wallet
 * endpoint for a channel that is not built in. Built-in ids always keep their hard-coded policy,
 * so a grant can never widen `deepseek` / `aliyun-coupons`; and a remote rule can never read the
 * host environment, because `envCredentials` only exists in `hostChannelPolicies`.
 * ------------------------------------------------------------------------------------------ */

const GRANT_CHANNEL_ID = /^(?!local-)[a-z0-9-]{1,64}$/
const CREDENTIAL_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/

/** Built-in ids are decided by the host, never by the registry. */
export function isBuiltinChannelId(channelId: string): boolean {
  return Object.prototype.hasOwnProperty.call(hostChannelPolicies, channelId)
}

/**
 * `https://<host><path>` exactly: no userinfo, default-only port, no query/fragment (not even a
 * bare `?`/`#`), no whitespace and no loopback/private-suffix/IP-literal/rooted host. The single
 * implementation lives in the shared schema so the catalog, the install path and this host policy
 * cannot disagree; re-exported here because the host-side guards import it from this module.
 */
export { normalizeGrantUrl }

/**
 * The credential surface a grant commits to: its single required secret key. Shields and
 * fingerprints pin only these names, never a credential value.
 */
export function grantCredentialFields(
  grant: ChannelRegistryGrant
): Array<{ key: string; secret: boolean }> {
  return [{ key: grant.credentialKey, secret: true }]
}

/**
 * Static grant shape plus the host-only rules the shared schema cannot know (a grant may never
 * take over a built-in channel id).
 */
export function isRegistryGrantAllowed(grant: ChannelRegistryGrant): boolean {
  if (typeof grant !== 'object' || grant === null) return false
  if (typeof grant.url !== 'string') return false
  if (!GRANT_CHANNEL_ID.test(grant.channelId)) return false
  if (isBuiltinChannelId(grant.channelId)) return false
  if (!CREDENTIAL_KEY.test(grant.credentialKey)) return false
  if (grant.method !== 'GET' || grant.authType !== 'bearer') return false
  if (grant.mappingKind !== 'wallet_balance') return false
  return normalizeGrantUrl(grant.url) !== null
}

/**
 * Install-time consistency: the rule body must ask for exactly the endpoint, method and
 * credential the reviewed grant declared. No custom header/prefix, no second secret, no
 * query/ACS surface — otherwise a hot-swapped rule could widen its own permission.
 */
export function grantMatchesDefinition(
  definition: ChannelDefinition,
  grant: ChannelRegistryGrant
): boolean {
  if (!isRegistryGrantAllowed(grant)) return false
  if (definition.id !== grant.channelId) return false
  if (definition.auth.type !== 'bearer') return false
  if (definition.auth.credentialKey !== grant.credentialKey) return false
  if ((definition.auth.header ?? 'authorization').toLowerCase() !== 'authorization') return false
  if ((definition.auth.prefix ?? 'Bearer ') !== 'Bearer ') return false
  if (definition.mapping.kind !== 'wallet_balance') return false

  const secrets = definition.credentials.filter((field) => field.secret)
  if (secrets.length !== 1) return false
  if (secrets[0]?.key !== grant.credentialKey) return false
  if (secrets[0]?.required !== true) return false
  // A reviewed permission is exactly one secret credential; a rule body may not widen the set the
  // user confirmed in the install dialog (e.g. by adding another collected account field).
  if (definition.credentials.length !== 1) return false

  const request = definition.requests[0]
  if (!request || request.method !== 'GET') return false
  if (hasQuery(request.query)) return false
  if (request.headers && Object.keys(request.headers).length > 0) return false
  if (request.acsAction !== undefined || request.acsVersion !== undefined) return false
  return normalizeGrantUrl(request.url) === normalizeGrantUrl(grant.url)
}

function hasQuery(query: ChannelRequest['query']): boolean {
  return !!query && Object.keys(query).length > 0
}

function queryIsAllowed(
  policy: HostChannelPolicy,
  query: ChannelRequest['query']
): boolean {
  if (!hasQuery(query)) return true
  if (policy.allowQuery !== true) return false

  const allowed = policy.allowedQuery ?? {}
  for (const [key, value] of Object.entries(query ?? {})) {
    const values = allowed[key]
    if (!values || !values.includes(value)) return false
  }
  return true
}

/**
 * 发送请求前对照宿主策略校验。返回 null 表示放行，否则返回脱敏错误码。
 * 未知渠道（包括 `constructor` / `__proto__` 这类原型键）必须安全拒绝，不得抛错。
 *
 * 传入 `grant` 时走签名目录授权分支（SPEC 026 §3.2）：只有与授权完全一致的端点、方法与
 * 认证方式才放行；内置渠道永不接受 grant，未携带 grant 的 registry 渠道也不会因目录声明
 * 而获得任何额外权限。
 */
export function validateChannelRequest(
  definition: ChannelDefinition,
  request: ChannelRequest,
  grant?: ChannelRegistryGrant
): ChannelErrorCode | null {
  if (grant !== undefined) {
    if (!grantMatchesDefinition(definition, grant)) return 'policy_denied'
    if (request.method !== 'GET') return 'policy_denied'
    if (hasQuery(request.query)) return 'policy_denied'
    if (request.headers && Object.keys(request.headers).length > 0) return 'policy_denied'
    if (request.acsAction !== undefined || request.acsVersion !== undefined) return 'policy_denied'
    if (normalizeGrantUrl(request.url) !== normalizeGrantUrl(grant.url)) return 'policy_denied'
    return null
  }

  if (!Object.prototype.hasOwnProperty.call(hostChannelPolicies, definition.id)) {
    return 'policy_denied'
  }
  const policy = hostChannelPolicies[definition.id]
  if (!policy) return 'policy_denied'

  if (!policy.authTypes.includes(definition.auth.type)) return 'policy_denied'
  if (!policy.methods.includes(request.method)) return 'policy_denied'

  if (policy.acsAction !== undefined && request.acsAction !== policy.acsAction) {
    return 'policy_denied'
  }
  if (policy.acsVersion !== undefined && request.acsVersion !== policy.acsVersion) {
    return 'policy_denied'
  }

  let url: URL
  try {
    url = new URL(request.url)
  } catch {
    return 'policy_denied'
  }

  if (url.protocol !== 'https:') return 'policy_denied'
  if (url.username !== '' || url.password !== '') return 'policy_denied'
  // `https://host:443/` 会被 URL 归一化为空端口，因此非空端口即自定义端口。
  if (url.port !== '') return 'policy_denied'
  if (url.hash !== '') return 'policy_denied'
  // 查询参数必须走声明的 `request.query` 白名单，不能藏在 URL 里绕过操作校验。
  if (url.search !== '') return 'policy_denied'
  if (!queryIsAllowed(policy, request.query)) return 'policy_denied'

  const allowed = policy.urls.some((candidate) => {
    const parsed = new URL(candidate)
    return parsed.origin === url.origin && parsed.pathname === url.pathname
  })
  if (!allowed) return 'policy_denied'

  for (const [name, value] of Object.entries(request.headers ?? {})) {
    if (isReservedHeader(name)) return 'policy_denied'
    if (/[\r\n]/.test(name) || /[\r\n]/.test(String(value))) return 'policy_denied'
  }

  return null
}
