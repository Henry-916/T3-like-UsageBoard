import { channelDefinitionSchema, quotaMetricSchema } from '../../shared/channelTypes'
import type {
  ChannelAliyunCashCouponsMapping,
  ChannelCurrency,
  ChannelDefinition,
  ChannelErrorCode,
  ChannelIssue,
  ChannelRegistryGrant,
  ChannelWalletBalance,
  ChannelWalletBalanceMapping,
  QuotaMetric
} from '../../shared/channelTypes'
import { authorizeChannelRequest, type ExecutableRequest } from './auth/index'
import {
  MAX_ARRAY_ITEMS,
  MAX_RESPONSE_BYTES,
  REQUEST_TIMEOUT_MS,
  validateChannelRequest
} from './policy'

export interface RunChannelRequestInput {
  definition: ChannelDefinition
  credentials: Record<string, string>
  fetch: typeof globalThis.fetch
  signal: AbortSignal
  now: () => number
  /**
   * SPEC 026 §3.2 — the signed grant this registry channel was installed under. The service passes
   * it only for a registry channel whose fingerprint is pinned and still matches the signed
   * directory; built-in and local channels never carry one.
   */
  grant?: ChannelRegistryGrant
}

export type RunChannelRequestResult =
  | { ok: true; metric: QuotaMetric }
  | { ok: false; issue: ChannelIssue }

const INVALID: RunChannelRequestResult = { ok: false, issue: { code: 'invalid_data' } }
const DENIED: RunChannelRequestResult = { ok: false, issue: { code: 'policy_denied' } }

function fail(code: ChannelErrorCode, retryAfterSec?: number): RunChannelRequestResult {
  if (retryAfterSec === undefined) return { ok: false, issue: { code } }
  return { ok: false, issue: { code, retryAfterSec } }
}

/** 输出也必须满足共享 schema，避免把越界读数写进缓存或 IPC。 */
function succeed(metric: QuotaMetric): RunChannelRequestResult {
  const parsed = quotaMetricSchema.safeParse(metric)
  return parsed.success ? { ok: true, metric: parsed.data } : INVALID
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])

function pathSegments(path: string | undefined): string[] | null {
  if (typeof path !== 'string' || path.length === 0) return null
  const segments = path.split('.')
  for (const segment of segments) {
    if (!segment || FORBIDDEN_PATH_SEGMENTS.has(segment)) return null
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(segment)) return null
  }
  return segments
}

interface ResolvedPath {
  found: boolean
  value: unknown
}

function resolvePath(root: unknown, path: string | undefined): ResolvedPath {
  const segments = pathSegments(path)
  if (!segments) return { found: false, value: undefined }
  let current: unknown = root
  for (const segment of segments) {
    if (typeof current !== 'object' || current === null) {
      return { found: false, value: undefined }
    }
    if (!Object.prototype.hasOwnProperty.call(current, segment)) {
      return { found: false, value: undefined }
    }
    current = (current as Record<string, unknown>)[segment]
  }
  return { found: true, value: current }
}

/** 严格十进制：字符串按整数分（BigInt）换算，拒绝浮点、科学计数法与多余小数位。 */
function amountToCents(
  value: unknown,
  unit: ChannelWalletBalanceMapping['unit'],
  allowNegative: boolean
): bigint | null {
  if (typeof value !== 'string' || value.length === 0) return null

  if (unit === 'minor') {
    const pattern = allowNegative ? /^-?\d+$/ : /^\d+$/
    if (!pattern.test(value)) return null
    return BigInt(value)
  }

  const pattern = allowNegative ? /^-?\d+(\.\d{1,2})?$/ : /^\d+(\.\d{1,2})?$/
  if (!pattern.test(value)) return null

  const negative = value.startsWith('-')
  const unsigned = negative ? value.slice(1) : value
  const [whole, fraction = ''] = unsigned.split('.')
  const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'))
  return negative ? -cents : cents
}

function readAvailable(root: unknown, path: string | undefined): boolean | null | undefined {
  if (!path) return undefined
  const resolved = resolvePath(root, path)
  if (!resolved.found) return undefined
  return typeof resolved.value === 'boolean' ? resolved.value : null
}

/** 数组条目与 object 根对象共用同一份投影逻辑。 */
function projectWalletEntry(
  source: unknown,
  mapping: ChannelWalletBalanceMapping,
  allowNegative: boolean
): ChannelWalletBalance | null {
  if (!isRecord(source)) return null

  const currencyValue = mapping.currencyPath
    ? resolvePath(source, mapping.currencyPath).value
    : mapping.fixedCurrency
  if (currencyValue !== 'CNY' && currencyValue !== 'USD') return null

  const total = resolvePath(source, mapping.totalPath)
  if (!total.found) return null
  const totalCents = amountToCents(total.value, mapping.unit, allowNegative)
  if (totalCents === null) return null

  const balance: ChannelWalletBalance = {
    currency: currencyValue,
    totalCents: totalCents.toString()
  }

  if (mapping.cashPath) {
    const cash = resolvePath(source, mapping.cashPath)
    if (cash.found) {
      const cashCents = amountToCents(cash.value, mapping.unit, allowNegative)
      if (cashCents === null) return null
      balance.cashCents = cashCents.toString()
    }
  }
  if (mapping.grantPath) {
    const grant = resolvePath(source, mapping.grantPath)
    if (grant.found) {
      const grantCents = amountToCents(grant.value, mapping.unit, allowNegative)
      if (grantCents === null) return null
      balance.grantCents = grantCents.toString()
    }
  }

  return balance
}

function projectWallet(
  mapping: ChannelWalletBalanceMapping,
  payload: unknown
): RunChannelRequestResult {
  const allowNegative = mapping.allowNegative !== false
  const balances: ChannelWalletBalance[] = []

  if (mapping.sourceMode === 'array') {
    if (!mapping.itemsPath) return DENIED
    const items = resolvePath(payload, mapping.itemsPath)
    if (!items.found || !Array.isArray(items.value) || items.value.length === 0) {
      return INVALID
    }
    if (items.value.length > MAX_ARRAY_ITEMS) return DENIED

    for (const item of items.value) {
      const balance = projectWalletEntry(item, mapping, allowNegative)
      if (!balance) return INVALID
      balances.push(balance)
    }
  } else {
    const balance = projectWalletEntry(payload, mapping, allowNegative)
    if (!balance) return INVALID
    balances.push(balance)
  }

  // `availablePath` 对两种模式都相对响应根对象（DeepSeek 的 is_available）。
  const available = readAvailable(payload, mapping.availablePath)
  if (available === null) return INVALID

  const order: Record<ChannelCurrency, number> = { CNY: 0, USD: 1 }
  balances.sort((left, right) => order[left.currency] - order[right.currency])

  return succeed({
    kind: 'wallet_balance',
    ...(available === undefined ? {} : { available }),
    balances
  })
}

interface ValidatedCoupon {
  status: unknown
  balanceCents: bigint
  nominalCents: bigint
  effectiveMs: number
  expiryMs: number
  applicableProducts: unknown
  description: unknown
}

const CREDENTIAL_LIKE =
  /\bLTAI[A-Za-z0-9]{8,}\b|\bsk-[A-Za-z0-9_-]{8,}\b|accesskey(?:id|secret)?\s*[=:]/i

/** 收集不得出现在描述类字段里的值：凭据本身与上游 Message。 */
function collectSensitiveStrings(
  credentials: Record<string, string>,
  message: unknown
): string[] {
  const values = Object.values(credentials).filter(
    (value): value is string => typeof value === 'string' && value.length >= 4
  )
  if (typeof message === 'string' && message.length >= 4) values.push(message)
  return values.map((value) => value.toLowerCase())
}

function leaksSensitive(text: string, sensitive: string[]): boolean {
  const lower = text.toLowerCase()
  for (const value of sensitive) {
    if (lower.includes(value)) return true
    // 凭据片段：任意连续 8 个字符都不应经描述字段回显。
    if (value.length >= 8) {
      for (let index = 0; index + 8 <= value.length; index += 1) {
        if (lower.includes(value.slice(index, index + 8))) return true
      }
    }
  }
  return CREDENTIAL_LIKE.test(text)
}

function safeOptionalText(value: unknown, sensitive: string[]): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
  if (!cleaned || leaksSensitive(cleaned, sensitive)) return undefined
  return cleaned.slice(0, 2000)
}

function projectAliyunCoupons(
  mapping: ChannelAliyunCashCouponsMapping,
  payload: unknown,
  now: () => number,
  credentials: Record<string, string>
): RunChannelRequestResult {
  if (!isRecord(payload)) return INVALID

  if (payload.Success !== true || payload.Code !== 'Success') {
    const upstreamCode = typeof payload.Code === 'string' ? payload.Code : null
    const mapped = upstreamCode ? mapUpstreamCode(upstreamCode) : null
    return fail(mapped ?? 'invalid_data')
  }

  const data = payload.Data
  if (!isRecord(data) || !Array.isArray(data.CashCoupon)) return INVALID
  const rawCoupons = data.CashCoupon
  if (rawCoupons.length > MAX_ARRAY_ITEMS) return DENIED

  // 先校验全部条目（无论 Status），任一条目脏数据整体无效；再按 Status/时间筛选。
  const validated: ValidatedCoupon[] = []
  for (const entry of rawCoupons) {
    if (!isRecord(entry)) return INVALID

    const effectiveRaw = entry.EffectiveTime
    const expiryRaw = entry.ExpiryTime
    const effectiveMs = typeof effectiveRaw === 'string' ? Date.parse(effectiveRaw) : Number.NaN
    const expiryMs = typeof expiryRaw === 'string' ? Date.parse(expiryRaw) : Number.NaN
    if (!Number.isFinite(effectiveMs) || !Number.isFinite(expiryMs)) return INVALID

    const nominalCents = amountToCents(entry.NominalValue, 'major', false)
    const balanceCents = amountToCents(entry.Balance, 'major', false)
    if (nominalCents === null || balanceCents === null) return INVALID
    if (nominalCents <= 0n || balanceCents > nominalCents) return INVALID

    validated.push({
      status: entry.Status,
      balanceCents,
      nominalCents,
      effectiveMs,
      expiryMs,
      applicableProducts: entry.ApplicableProducts,
      description: entry.Description
    })
  }

  const nowMs = now()
  const selected = validated
    .filter(
      (coupon) =>
        coupon.status === 'Available' &&
        coupon.effectiveMs <= nowMs &&
        coupon.expiryMs > nowMs &&
        coupon.balanceCents > 0n
    )
    .sort((left, right) => left.expiryMs - right.expiryMs)

  const sensitive = collectSensitiveStrings(credentials, payload.Message)
  let totalBalanceCents = 0n
  let totalNominalCents = 0n
  const items = selected.map((coupon) => {
    totalBalanceCents += coupon.balanceCents
    totalNominalCents += coupon.nominalCents
    const applicableProducts = safeOptionalText(coupon.applicableProducts, sensitive)
    const description = safeOptionalText(coupon.description, sensitive)
    return {
      balanceCents: coupon.balanceCents.toString(),
      nominalCents: coupon.nominalCents.toString(),
      // 只输出由已校验时间戳重新生成的 ISO 时间，不回显上游原始字符串。
      effectiveAt: new Date(coupon.effectiveMs).toISOString(),
      expiresAt: new Date(coupon.expiryMs).toISOString(),
      ...(applicableProducts === undefined ? {} : { applicableProducts }),
      ...(description === undefined ? {} : { description })
    }
  })

  return succeed({
    kind: 'expiring_vouchers',
    currency: mapping.currency,
    totalBalanceCents: totalBalanceCents.toString(),
    totalNominalCents: totalNominalCents.toString(),
    items
  })
}

function mapUpstreamCode(code: string): ChannelErrorCode | null {
  if (
    code.startsWith('InvalidAccessKeyId') ||
    code === 'SignatureDoesNotMatch' ||
    code === 'IncompleteSignature'
  ) {
    return 'auth_failed'
  }
  if (code === 'NotAuthorized' || code === 'Forbidden' || code === 'AccessDenied') {
    return 'permission_denied'
  }
  if (code.startsWith('Throttling')) return 'rate_limited'
  // 随机数重放不是永久凭据错误：可重试，不误判 auth_failed。
  if (code === 'SignatureNonceUsed') return 'service_unavailable'
  return null
}

function readRetryAfter(response: Response, now: () => number): number | undefined {
  const raw = response.headers?.get?.('retry-after')
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed)
    if (!Number.isFinite(seconds)) return undefined
    return Math.min(86_400, Math.max(0, Math.floor(seconds)))
  }
  const at = Date.parse(trimmed)
  if (!Number.isFinite(at)) return undefined
  return Math.min(86_400, Math.max(0, Math.ceil((at - now()) / 1000)))
}

function mapHttpFailure(
  response: Response,
  payload: unknown,
  now: () => number
): RunChannelRequestResult {
  const retryAfterSec = readRetryAfter(response, now)
  const upstreamCode =
    isRecord(payload) && typeof payload.Code === 'string' ? payload.Code : null
  if (upstreamCode) {
    const mapped = mapUpstreamCode(upstreamCode)
    if (mapped) return fail(mapped, retryAfterSec)
  }

  const status = response.status
  if (status === 401) return fail('auth_failed')
  if (status === 403) return fail('permission_denied')
  if (status === 429) return fail('rate_limited', retryAfterSec)
  if (status >= 500 && status <= 599) return fail('service_unavailable', retryAfterSec)
  if (status === 408) return fail('network_error')
  return fail('unknown')
}

type BodyRead =
  | { ok: true; value: unknown }
  | { ok: false; reason: 'too_large' | 'invalid_json' | 'unreadable' }

/**
 * 流式读取响应体，超过 1 MiB 立即取消读者，绝不先落到数组/`json()` 再判断大小。
 */
async function readJsonBody(response: Response): Promise<BodyRead> {
  const declaredLength = response.headers?.get?.('content-length')
  if (
    declaredLength &&
    /^\d+$/.test(declaredLength.trim()) &&
    Number(declaredLength.trim()) > MAX_RESPONSE_BYTES
  ) {
    await response.body?.cancel().catch(() => undefined)
    return { ok: false, reason: 'too_large' }
  }

  const stream = response.body
  if (!stream) return { ok: false, reason: 'invalid_json' }

  let reader: ReadableStreamDefaultReader<Uint8Array>
  try {
    reader = stream.getReader()
  } catch {
    return { ok: false, reason: 'unreadable' }
  }

  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined)
        return { ok: false, reason: 'too_large' }
      }
      chunks.push(value)
    }
  } catch {
    await reader.cancel().catch(() => undefined)
    return { ok: false, reason: 'unreadable' }
  }

  if (total === 0) return { ok: false, reason: 'invalid_json' }

  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  const text = new TextDecoder().decode(merged)
  if (text.trim() === '') return { ok: false, reason: 'invalid_json' }

  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false, reason: 'invalid_json' }
  }
}

function combineSignals(signal: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const anyOf = (
    AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }
  ).any
  return typeof anyOf === 'function' ? anyOf([signal, timeout]) : timeout
}

/**
 * L1+ 声明式钱包解析引擎：schema → 策略 → 认证 → 网络护栏 → 声明式投影。
 * 所有失败只返回脱敏错误码，绝不透传上游 `Message` 或凭据片段。
 */
export async function runChannelRequest({
  definition,
  credentials,
  fetch: fetchImpl,
  signal,
  now,
  grant
}: RunChannelRequestInput): Promise<RunChannelRequestResult> {
  // 定义本身是不可信数据，先过共享 schema，再做宿主策略校验。
  const parsed = channelDefinitionSchema.safeParse(definition)
  if (!parsed.success) return DENIED
  const def = parsed.data

  const request = def.requests[0]
  if (!request) return DENIED
  const mapping = def.mapping
  if (mapping.requestId !== request.id) return DENIED

  const policyCode = validateChannelRequest(def, request, grant)
  if (policyCode) return fail(policyCode)

  const authResult = authorizeChannelRequest(def, request, credentials)
  if (!authResult.ok) return { ok: false, issue: authResult.issue }

  const executable: ExecutableRequest = authResult.request

  let response: Response
  try {
    response = await fetchImpl(executable.url, {
      method: executable.method,
      headers: executable.headers,
      signal: combineSignals(signal),
      credentials: 'omit',
      redirect: 'error'
    })
  } catch {
    return fail('network_error')
  }

  const body = await readJsonBody(response)
  if (!body.ok && body.reason === 'too_large') return DENIED

  if (!response.ok) {
    return mapHttpFailure(response, body.ok ? body.value : null, now)
  }
  if (!body.ok) return INVALID

  if (mapping.kind === 'wallet_balance') {
    return projectWallet(mapping, body.value)
  }
  return projectAliyunCoupons(mapping, body.value, now, credentials)
}
