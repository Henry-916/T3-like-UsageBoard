import type {
  ChannelAuth,
  ChannelErrorCode,
  ChannelRequest
} from '../../../shared/channelTypes'
import { isReservedHeader } from '../policy'
import { signAliyunAcs3Request } from './aliyunAcs3'

export interface ExecutableRequest {
  method: 'GET' | 'POST'
  url: string
  headers: Record<string, string>
}

export interface AuthIssue {
  code: ChannelErrorCode
}

export type AuthOutcome =
  | { ok: true; request: ExecutableRequest }
  | { ok: false; issue: AuthIssue }

function readCredential(credentials: Record<string, string>, key: string): string | null {
  const value = credentials[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

function withQuery(url: string, query: ChannelRequest['query']): string {
  if (!query || Object.keys(query).length === 0) return url
  const queryString = Object.keys(query)
    .sort()
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(String(query[key]))}`)
    .join('&')
  return `${url}${url.includes('?') ? '&' : '?'}${queryString}`
}

/**
 * 用当前实例的凭据构造可执行请求。绝不把凭据写进 URL、日志或错误信息。
 * 认证头由宿主写入，规则自定义头不得占用保留头（正常的 Authorization 除外）。
 */
export function authorizeChannelRequest(
  definition: { auth: ChannelAuth },
  request: ChannelRequest,
  credentials: Record<string, string>
): AuthOutcome {
  const auth = definition.auth

  if (auth.type === 'bearer') {
    const token = readCredential(credentials, auth.credentialKey)
    if (!token) return { ok: false, issue: { code: 'auth_failed' } }

    const header = auth.header ?? 'authorization'
    if (/[\r\n]/.test(header)) return { ok: false, issue: { code: 'policy_denied' } }
    if (isReservedHeader(header) && header.toLowerCase() !== 'authorization') {
      return { ok: false, issue: { code: 'policy_denied' } }
    }

    const prefix = auth.prefix ?? 'Bearer '
    return {
      ok: true,
      request: {
        method: request.method,
        url: withQuery(request.url, request.query),
        headers: { ...(request.headers ?? {}), [header]: `${prefix}${token}` }
      }
    }
  }

  const accessKeyId = readCredential(credentials, auth.accessKeyIdKey)
  const accessKeySecret = readCredential(credentials, auth.accessKeySecretKey)
  if (!accessKeyId || !accessKeySecret) {
    return { ok: false, issue: { code: 'auth_failed' } }
  }
  if (!request.acsAction || !request.acsVersion) {
    return { ok: false, issue: { code: 'policy_denied' } }
  }

  let url: URL
  try {
    url = new URL(request.url)
  } catch {
    return { ok: false, issue: { code: 'policy_denied' } }
  }

  const signed = signAliyunAcs3Request({
    accessKeyId,
    accessKeySecret,
    host: url.host,
    action: request.acsAction,
    version: request.acsVersion,
    query: request.query,
    method: request.method,
    path: url.pathname || '/'
  })
  return {
    ok: true,
    request: {
      method: request.method,
      url: signed.url,
      headers: { ...(request.headers ?? {}), ...signed.headers }
    }
  }
}
