import type {
  ChannelDefinition,
  ChannelErrorCode,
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
 */
export function validateChannelRequest(
  definition: ChannelDefinition,
  request: ChannelRequest
): ChannelErrorCode | null {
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
