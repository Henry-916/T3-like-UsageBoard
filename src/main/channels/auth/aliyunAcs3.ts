import { createHash, createHmac, randomUUID } from 'node:crypto'

/**
 * 阿里云 ACS3-HMAC-SHA256 签名器，复刻官方固定测试向量算法：
 * RFC3986 排序编码查询参数 + `x-acs-*` 规范头 + HMAC-SHA256。
 */
export interface Acs3SignInput {
  accessKeyId: string
  accessKeySecret: string
  host: string
  action: string
  version: string
  query?: Record<string, string | number | boolean>
  method?: string
  /** ISO8601 UTC，可注入固定值用于测试。 */
  date?: string
  /** 每次请求应唯一；可注入固定值用于测试。 */
  nonce?: string
  path?: string
}

export interface Acs3SignedRequest {
  url: string
  method: string
  headers: Record<string, string>
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** RFC3986 编码：`encodeURIComponent` 不编码的 `!'()*` 需补编码为大写十六进制。 */
export function rfc3986Encode(value: string): string {
  return encodeURIComponent(String(value)).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  )
}

export function createAcs3Nonce(): string {
  return randomUUID()
}

export function buildCanonicalQuery(query: Acs3SignInput['query'] = {}): string {
  return Object.keys(query)
    .sort()
    .map((key) => `${rfc3986Encode(key)}=${rfc3986Encode(String(query[key]))}`)
    .join('&')
}

export function signAliyunAcs3Request(input: Acs3SignInput): Acs3SignedRequest {
  const method = input.method ?? 'POST'
  const path = input.path ?? '/'
  const date = input.date ?? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  const nonce = input.nonce ?? createAcs3Nonce()
  const payloadHash = sha256Hex('')
  const queryString = buildCanonicalQuery(input.query)

  const canonicalHeaderMap: Record<string, string> = {
    host: input.host,
    'x-acs-action': input.action,
    'x-acs-content-sha256': payloadHash,
    'x-acs-date': date,
    'x-acs-signature-nonce': nonce,
    'x-acs-version': input.version
  }

  const signedHeaderNames = Object.keys(canonicalHeaderMap).sort()
  const signedHeaders = signedHeaderNames.join(';')
  const canonicalHeaders = signedHeaderNames
    .map((name) => `${name}:${canonicalHeaderMap[name].trim()}\n`)
    .join('')

  const canonicalRequest = [
    method,
    path,
    queryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash
  ].join('\n')

  const stringToSign = `ACS3-HMAC-SHA256\n${sha256Hex(canonicalRequest)}`
  const signature = createHmac('sha256', input.accessKeySecret)
    .update(stringToSign, 'utf8')
    .digest('hex')

  // Chromium / Electron `net.fetch` sets `Host` from the URL automatically and throws
  // `net::ERR_INVALID_ARGUMENT` if a caller supplies `host` manually.
  const headers: Record<string, string> = {
    'x-acs-action': input.action,
    'x-acs-content-sha256': payloadHash,
    'x-acs-date': date,
    'x-acs-signature-nonce': nonce,
    'x-acs-version': input.version,
    authorization:
      `ACS3-HMAC-SHA256 Credential=${input.accessKeyId},` +
      `SignedHeaders=${signedHeaders},Signature=${signature}`
  }

  const url = `https://${input.host}${path}${queryString ? `?${queryString}` : ''}`
  return { url, method, headers }
}
