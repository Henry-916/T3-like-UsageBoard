import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ChannelDefinition, ChannelIssue, QuotaMetric } from '../src/shared/channelTypes'
import { builtinDefinitions } from '../src/main/channels/builtinDefinitions'
import {
  runChannelRequest,
  type RunChannelRequestResult
} from '../src/main/channels/engine'
import {
  hostChannelPolicies,
  MAX_RESPONSE_BYTES
} from '../src/main/channels/policy'

const NOW = Date.parse('2026-10-30T15:00:00Z')
const now = () => NOW

// SPEC 029 — the bundled list is now `AnyChannelDefinition[]`; both packaged channels below are
// network channels, so the engine tests narrow them once here.
const deepseek = builtinDefinitions.find((entry) => entry.id === 'deepseek')! as ChannelDefinition
const aliyun = builtinDefinitions.find((entry) => entry.id === 'aliyun-coupons')! as ChannelDefinition

interface FetchCall {
  url: string
  init: RequestInit
}

function makeFetch(response: Response): { calls: FetchCall[]; impl: typeof globalThis.fetch } {
  const calls: FetchCall[] = []
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} })
    return response
  }) as unknown as typeof globalThis.fetch
  return { calls, impl }
}

interface RunOptions {
  credentials?: Record<string, string>
  now?: () => number
}

async function runWith(
  definition: ChannelDefinition,
  response: Response | (() => Response),
  options: RunOptions = {}
): Promise<{ result: RunChannelRequestResult; calls: FetchCall[] }> {
  const { calls, impl } = makeFetch(typeof response === 'function' ? response() : response)
  const result = await runChannelRequest({
    definition,
    credentials: options.credentials ?? {
      apiKey: 'test-api-key',
      token: 'test-token',
      accessKeyId: 'test-id',
      accessKeySecret: 'test-secret'
    },
    fetch: impl,
    signal: new AbortController().signal,
    now: options.now ?? now
  })
  return { result, calls }
}

function json(
  payload: unknown,
  status = 200,
  headers: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  })
}

function expectOk(result: RunChannelRequestResult): QuotaMetric {
  if (!result.ok) throw new Error(`expected success, got ${result.issue.code}`)
  return result.metric
}

function expectIssue(result: RunChannelRequestResult): ChannelIssue {
  if (result.ok) throw new Error('expected a failure')
  return result.issue
}

function withRequest(
  base: ChannelDefinition,
  patch: Record<string, unknown>
): ChannelDefinition {
  const request = (base as unknown as { requests: Array<Record<string, unknown>> }).requests[0]
  return {
    ...(base as unknown as Record<string, unknown>),
    requests: [{ ...request, ...patch }]
  } as unknown as ChannelDefinition
}

function withDefinition(
  base: object,
  patch: Record<string, unknown>
): ChannelDefinition {
  return {
    ...(base as unknown as Record<string, unknown>),
    ...patch
  } as unknown as ChannelDefinition
}

const walletMapping = {
  kind: 'wallet_balance',
  requestId: 'wallet',
  sourceMode: 'object',
  currencyPath: 'data.currency',
  totalPath: 'data.balance',
  unit: 'major'
}

const walletDefinition = {
  schemaVersion: 1,
  id: 'virtual-wallet',
  version: '1.0.0',
  name: 'Virtual Wallet',
  color: '#123456',
  iconKey: 'generic',
  refreshIntervalSec: 60,
  credentials: [{ key: 'token', label: 'Token', secret: true, required: true }],
  auth: { type: 'bearer', credentialKey: 'token' },
  requests: [
    { id: 'wallet', method: 'GET', url: 'https://wallet.example.test/v1/balance' }
  ],
  mapping: walletMapping
}

function virtualWallet(mappingPatch: Record<string, unknown> = {}): ChannelDefinition {
  return {
    ...walletDefinition,
    mapping: { ...walletMapping, ...mappingPatch }
  } as unknown as ChannelDefinition
}

function coupon(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    Status: 'Available',
    Description: '测试券',
    Balance: '88.00',
    NominalValue: '300.00',
    EffectiveTime: '2026-05-28T06:00:00Z',
    ExpiryTime: '2027-05-28T06:00:00Z',
    ApplicableProducts: '通用（不含虚商与域名）',
    ...patch
  }
}

function couponPayload(
  coupons: unknown[],
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    Success: true,
    Code: 'Success',
    Data: { CashCoupon: coupons },
    ...extra
  }
}

beforeEach(() => {
  hostChannelPolicies['virtual-wallet'] = {
    urls: ['https://wallet.example.test/v1/balance'],
    methods: ['GET'],
    authTypes: ['bearer'],
    allowQuery: false
  }
})

afterEach(() => {
  delete hostChannelPolicies['virtual-wallet']
})

describe('declarative wallet engine', () => {
  it('projects a non-builtin wallet response without changing engine code', async () => {
    const { result, calls } = await runWith(
      virtualWallet(),
      json({ data: { balance: '48.20', currency: 'CNY' } })
    )
    const metric = expectOk(result)

    expect(metric).toEqual({
      kind: 'wallet_balance',
      balances: [{ currency: 'CNY', totalCents: '4820' }]
    })
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('https://wallet.example.test/v1/balance')
    const init = calls[0].init
    expect(init.method).toBe('GET')
    expect(init.redirect).toBe('error')
    expect(init.credentials).toBe('omit')
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer test-token')
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it('projects DeepSeek multi-currency balances and never infers availability', async () => {
    const { result } = await runWith(
      deepseek,
      json({
        is_available: false,
        balance_infos: [
          {
            currency: 'USD',
            total_balance: '1.05',
            topped_up_balance: '1.00',
            granted_balance: '0.05'
          },
          {
            currency: 'CNY',
            total_balance: '48.20',
            topped_up_balance: '40.00',
            granted_balance: '8.20'
          }
        ]
      })
    )

    expect(expectOk(result)).toEqual({
      kind: 'wallet_balance',
      available: false,
      balances: [
        {
          currency: 'CNY',
          totalCents: '4820',
          cashCents: '4000',
          grantCents: '820'
        },
        {
          currency: 'USD',
          totalCents: '105',
          cashCents: '100',
          grantCents: '5'
        }
      ]
    })
  })

  it('omits availability when the optional path is absent', async () => {
    const { result } = await runWith(
      deepseek,
      json({
        balance_infos: [{ currency: 'CNY', total_balance: '1.00' }]
      })
    )
    const metric = expectOk(result)
    expect('available' in metric).toBe(false)
  })

  it('maps DeepSeek HTTP failures to sanitized codes with Retry-After', async () => {
    const cases: Array<[number, number | undefined, string]> = [
      [401, undefined, 'auth_failed'],
      [403, undefined, 'permission_denied'],
      [429, 120, 'rate_limited'],
      [500, undefined, 'service_unavailable'],
      [503, undefined, 'service_unavailable']
    ]
    for (const [status, retryAfter, code] of cases) {
      const headers: Record<string, string> = retryAfter === undefined ? {} : { 'retry-after': String(retryAfter) }
      const { result } = await runWith(
        deepseek,
        json({ error: { message: 'invalid key test-api-key' } }, status, headers)
      )
      const issue = expectIssue(result)
      expect(issue.code).toBe(code)
      if (code === 'rate_limited') expect(issue.retryAfterSec).toBe(120)
      expect(JSON.stringify(issue)).not.toContain('test-api-key')
    }
  })

  it('treats network failures as network_error without leaking the cause', async () => {
    const failing = (async () => {
      throw new Error('socket failed for test-secret')
    }) as unknown as typeof globalThis.fetch
    const result = await runChannelRequest({
      definition: deepseek,
      credentials: { apiKey: 'test-api-key' },
      fetch: failing,
      signal: new AbortController().signal,
      now
    })
    const issue = expectIssue(result)
    expect(issue.code).toBe('network_error')
    expect(JSON.stringify(issue)).not.toContain('test-secret')
  })

  it('rejects non-decimal, scientific and empty wallet payloads', async () => {
    for (const balance of ['1.234', '1e3', '', ' 1.00', '1.', 'NaN', null, 123]) {
      const { result } = await runWith(
        virtualWallet(),
        json({ data: { balance, currency: 'CNY' } })
      )
      expect(expectIssue(result).code).toBe('invalid_data')
    }

    const empty = await runWith(deepseek, json({ balance_infos: [] }))
    expect(expectIssue(empty.result).code).toBe('invalid_data')

    const missing = await runWith(deepseek, json({ is_available: true }))
    expect(expectIssue(missing.result).code).toBe('invalid_data')

    const badCurrency = await runWith(
      virtualWallet(),
      json({ data: { balance: '1.00', currency: 'EUR' } })
    )
    expect(expectIssue(badCurrency.result).code).toBe('invalid_data')

    const badAvailable = await runWith(
      virtualWallet({ availablePath: 'data.available' }),
      json({ data: { balance: '1.00', currency: 'CNY', available: 'yes' } })
    )
    expect(expectIssue(badAvailable.result).code).toBe('invalid_data')
  })

  it('supports minor units and the allowNegative switch with integer cents', async () => {
    const minor = await runWith(
      virtualWallet({ unit: 'minor' }),
      json({ data: { balance: '4820', currency: 'CNY' } })
    )
    expect(expectOk(minor.result)).toEqual({
      kind: 'wallet_balance',
      balances: [{ currency: 'CNY', totalCents: '4820' }]
    })

    const negative = await runWith(
      virtualWallet(),
      json({ data: { balance: '-1.25', currency: 'CNY' } })
    )
    expect(expectOk(negative.result)).toEqual({
      kind: 'wallet_balance',
      balances: [{ currency: 'CNY', totalCents: '-125' }]
    })

    const nonNegative = await runWith(
      virtualWallet({ allowNegative: false }),
      json({ data: { balance: '-1.25', currency: 'CNY' } })
    )
    expect(expectIssue(nonNegative.result).code).toBe('invalid_data')

    const notInteger = await runWith(
      virtualWallet({ unit: 'minor' }),
      json({ data: { balance: '48.20', currency: 'CNY' } })
    )
    expect(expectIssue(notInteger.result).code).toBe('invalid_data')
  })

  it('rejects forbidden path segments and oversized arrays as policy violations', async () => {
    const prototypePath = await runWith(
      virtualWallet({ totalPath: '__proto__' }),
      json({ data: { balance: '1.00', currency: 'CNY' } })
    )
    expect(expectIssue(prototypePath.result).code).toBe('policy_denied')

    const tooMany = Array.from({ length: 501 }, () => ({
      currency: 'CNY',
      total_balance: '1.00'
    }))
    const oversized = await runWith(deepseek, json({ balance_infos: tooMany }))
    expect(expectIssue(oversized.result).code).toBe('policy_denied')
  })
})

describe('Aliyun cash coupon projection', () => {
  it('filters available coupons, keeps UTC boundaries and sums integer cents', async () => {
    const late = coupon()
    const early = coupon({
      Balance: '0.10',
      NominalValue: '0.10',
      ExpiryTime: '2026-12-01T00:00:00Z'
    })
    const future = coupon({ EffectiveTime: '2026-11-01T00:00:00Z' })
    const expiringNow = coupon({ ExpiryTime: '2026-10-30T15:00:00Z' })
    const zeroBalance = coupon({ Balance: '0.00' })
    const notAvailable = coupon({ Status: 'Expired' })
    const cancelled = coupon({ Status: 'Cancelled' })

    const { result, calls } = await runWith(
      aliyun,
      json(
        couponPayload([
          late,
          early,
          future,
          expiringNow,
          zeroBalance,
          notAvailable,
          cancelled
        ], {
          Message: 'upstream detail accessKeySecret=test-secret'
        })
      )
    )

    const metric = expectOk(result)
    expect(metric).toEqual({
      kind: 'expiring_vouchers',
      currency: 'CNY',
      totalBalanceCents: '8810',
      totalNominalCents: '30010',
      items: [
        {
          balanceCents: '10',
          nominalCents: '10',
          effectiveAt: '2026-05-28T06:00:00.000Z',
          expiresAt: '2026-12-01T00:00:00.000Z',
          applicableProducts: '通用（不含虚商与域名）',
          description: '测试券'
        },
        {
          balanceCents: '8800',
          nominalCents: '30000',
          effectiveAt: '2026-05-28T06:00:00.000Z',
          expiresAt: '2027-05-28T06:00:00.000Z',
          applicableProducts: '通用（不含虚商与域名）',
          description: '测试券'
        }
      ]
    })
    expect(JSON.stringify(metric)).not.toContain('test-secret')

    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('https://business.aliyuncs.com/?EffectiveOrNot=true')
    expect(calls[0].url).not.toContain('test-secret')
    const init = calls[0].init
    expect(init.method).toBe('POST')
    expect(init.redirect).toBe('error')
    const headers = init.headers as Record<string, string>
    expect(headers.authorization).toMatch(
      /^ACS3-HMAC-SHA256 Credential=test-id,SignedHeaders=.*,Signature=[0-9a-f]{64}$/
    )
    expect(headers['x-acs-action']).toBe('QueryCashCoupons')
    expect(headers['x-acs-version']).toBe('2017-12-14')
    expect(JSON.stringify(headers)).not.toContain('test-secret')
  })

  it('omits description fields that echo credentials, Message or obvious key material', async () => {
    const { result } = await runWith(
      aliyun,
      json(
        couponPayload(
          [
            coupon({
              ExpiryTime: '2026-12-01T00:00:00Z',
              Description: 'accessKeySecret=test-secret',
              ApplicableProducts: 'LTAIabcdefgh12345678'
            }),
            coupon({
              ExpiryTime: '2026-12-02T00:00:00Z',
              Description: '上游消息',
              ApplicableProducts: '正常范围'
            }),
            coupon({
              ExpiryTime: '2026-12-03T00:00:00Z',
              Description: '正常说明',
              ApplicableProducts: '通用范围'
            })
          ],
          { Message: '上游消息' }
        )
      )
    )

    const metric = expectOk(result)
    if (metric.kind !== 'expiring_vouchers') throw new Error('expected vouchers')
    expect(metric.items).toHaveLength(3)
    expect(metric.items[0]).toMatchObject({ expiresAt: '2026-12-01T00:00:00.000Z' })
    expect(metric.items[0].description).toBeUndefined()
    expect(metric.items[0].applicableProducts).toBeUndefined()
    expect(metric.items[1].description).toBeUndefined()
    expect(metric.items[1].applicableProducts).toBe('正常范围')
    expect(metric.items[2]).toMatchObject({
      description: '正常说明',
      applicableProducts: '通用范围'
    })

    const serialized = JSON.stringify(metric)
    expect(serialized).not.toContain('test-secret')
    expect(serialized).not.toContain('LTAI')
    expect(serialized).not.toContain('上游消息')
  })

  it('rejects malformed financial data instead of reporting an empty balance', async () => {
    const malformed: unknown[] = [
      coupon({ Balance: '300.01' }),
      coupon({ NominalValue: '0.00' }),
      coupon({ Balance: 'bad' }),
      coupon({ NominalValue: '1.001' }),
      coupon({ EffectiveTime: 'broken' }),
      coupon({ ExpiryTime: 'broken' }),
      // 先校验再按 Status 筛选：非 Available 券的脏数据同样整体无效。
      coupon({ Status: 'Expired', Balance: 'broken' }),
      coupon({ Status: 'Expired', ExpiryTime: 'broken' }),
      coupon({ Status: 'Cancelled', NominalValue: '0.00' })
    ]
    for (const entry of malformed) {
      const { result } = await runWith(aliyun, json(couponPayload([entry])))
      expect(expectIssue(result).code).toBe('invalid_data')
    }

    const noArray = await runWith(
      aliyun,
      json({ Success: true, Code: 'Success', Data: {} })
    )
    expect(expectIssue(noArray.result).code).toBe('invalid_data')

    const badPayload = await runWith(
      aliyun,
      json({ Success: false, Code: 'Success', Message: 'no coupons' })
    )
    expect(expectIssue(badPayload.result).code).toBe('invalid_data')

    const tooMany = Array.from({ length: 501 }, () => coupon())
    const oversized = await runWith(aliyun, json(couponPayload(tooMany)))
    expect(expectIssue(oversized.result).code).toBe('policy_denied')
  })

  it('maps upstream Aliyun codes without treating retryable replay as auth failure', async () => {
    const cases: Array<[string, string, Record<string, string>?]> = [
      ['InvalidAccessKeyId.NotFound', 'auth_failed'],
      ['SignatureDoesNotMatch', 'auth_failed'],
      ['IncompleteSignature', 'auth_failed'],
      ['NotAuthorized', 'permission_denied'],
      ['Forbidden', 'permission_denied'],
      ['AccessDenied', 'permission_denied'],
      ['SignatureNonceUsed', 'service_unavailable'],
      ['Throttling.User', 'rate_limited', { 'retry-after': '30' }]
    ]

    for (const [code, expected, headers] of cases) {
      const { result } = await runWith(
        aliyun,
        json(
          { Success: false, Code: code, Message: 'leak test-secret' },
          400,
          headers
        )
      )
      const issue = expectIssue(result)
      expect(issue.code).toBe(expected)
      if (expected === 'rate_limited') expect(issue.retryAfterSec).toBe(30)
      expect(JSON.stringify(issue)).not.toContain('test-secret')
    }
  })
})

describe('host policy boundary', () => {
  it('denies out-of-policy URLs, methods, actions and path traversal before fetch', async () => {
    const attempts: Array<[string, ChannelDefinition, Record<string, unknown>]> = [
      ['wrong host', deepseek, { url: 'https://api.deepseek.com.evil.test/user/balance' }],
      ['userinfo', deepseek, { url: 'https://user:pass@api.deepseek.com/user/balance' }],
      ['custom port', deepseek, { url: 'https://api.deepseek.com:8443/user/balance' }],
      ['plain http', deepseek, { url: 'http://api.deepseek.com/user/balance' }],
      ['unexpected query', deepseek, { url: 'https://api.deepseek.com/user/balance?x=1' }],
      ['method', deepseek, { method: 'POST' }],
      ['reserved header', deepseek, { headers: { Authorization: 'Bearer attacker' } }],
      ['acs header', deepseek, { headers: { 'X-Acs-Action': 'DeleteInstance' } }],
      ['number-like path', deepseek, { url: 'https://api.deepseek.com/user/balance/../secret' }],
      [
        'aliyun action',
        aliyun,
        { acsAction: 'DeleteInstance', acsVersion: '2017-12-14' }
      ],
      [
        'aliyun version',
        aliyun,
        { acsAction: 'QueryCashCoupons', acsVersion: '2020-01-01' }
      ],
      ['aliyun host', aliyun, { url: 'https://ecs.aliyuncs.com/' }],
      [
        'aliyun url query',
        aliyun,
        {
          url: 'https://business.aliyuncs.com/?Action=DeleteInstance',
          acsAction: 'QueryCashCoupons',
          acsVersion: '2017-12-14'
        }
      ],
      [
        'aliyun extra query',
        aliyun,
        {
          query: { EffectiveOrNot: 'true', Action: 'DeleteInstance' },
          acsAction: 'QueryCashCoupons',
          acsVersion: '2017-12-14'
        }
      ],
      [
        'aliyun query value',
        aliyun,
        {
          query: { EffectiveOrNot: 'false' },
          acsAction: 'QueryCashCoupons',
          acsVersion: '2017-12-14'
        }
      ]
    ]

    for (const [label, base, patch] of attempts) {
      const { result, calls } = await runWith(
        withRequest(base, patch),
        json({ data: { balance: '1.00', currency: 'CNY' } })
      )
      expect(calls, label).toHaveLength(0)
      expect(expectIssue(result).code, label).toBe('policy_denied')
    }
  })

  it('rejects unknown channel definitions and non-singleton request arrays', async () => {
    const unknown = { ...walletDefinition, id: 'not-installed' } as unknown as ChannelDefinition
    const { result: unknownResult } = await runWith(
      unknown,
      json({ data: { balance: '1.00', currency: 'CNY' } })
    )
    expect(expectIssue(unknownResult).code).toBe('policy_denied')

    const twoRequests = {
      ...walletDefinition,
      requests: [
        ...(walletDefinition as unknown as { requests: unknown[] }).requests,
        { id: 'second', method: 'GET', url: 'https://wallet.example.test/v1/balance' }
      ]
    } as unknown as ChannelDefinition
    const { result: twoResult } = await runWith(
      twoRequests,
      json({ data: { balance: '1.00', currency: 'CNY' } })
    )
    expect(expectIssue(twoResult).code).toBe('policy_denied')
  })

  it('denies prototype-like channel ids without throwing', async () => {
    const hostile = withDefinition(walletDefinition, { id: 'constructor' })
    const { result, calls } = await runWith(
      hostile,
      json({ data: { balance: '1.00', currency: 'CNY' } })
    )
    expect(calls).toHaveLength(0)
    expect(expectIssue(result).code).toBe('policy_denied')
  })

  it('rejects definitions that fail the shared schema before policy', async () => {
    const extraKey = withDefinition(walletDefinition, { unexpected: true })
    const { result: extraResult, calls } = await runWith(
      extraKey,
      json({ data: { balance: '1.00', currency: 'CNY' } })
    )
    expect(calls).toHaveLength(0)
    expect(expectIssue(extraResult).code).toBe('policy_denied')

    const missingItemsPath = withDefinition(walletDefinition, {
      mapping: { ...walletMapping, sourceMode: 'array' }
    })
    const { result: mappingResult } = await runWith(
      missingItemsPath,
      json({ data: { balance: '1.00', currency: 'CNY' } })
    )
    expect(expectIssue(mappingResult).code).toBe('policy_denied')
  })

  it('prevents bearer auth from writing a reserved header', async () => {
    const hostile = withDefinition(walletDefinition, {
      auth: { type: 'bearer', credentialKey: 'token', header: 'Host' }
    })
    const { result, calls } = await runWith(
      hostile,
      json({ data: { balance: '1.00', currency: 'CNY' } })
    )
    expect(calls).toHaveLength(0)
    expect(expectIssue(result).code).toBe('policy_denied')

    const normal = withDefinition(walletDefinition, {
      auth: { type: 'bearer', credentialKey: 'token', header: 'Authorization' }
    })
    const { result: normalResult } = await runWith(
      normal,
      json({ data: { balance: '1.00', currency: 'CNY' } })
    )
    expect(expectOk(normalResult)).toMatchObject({
      kind: 'wallet_balance',
      balances: [{ currency: 'CNY', totalCents: '100' }]
    })
  })

  it('denies a response body above 1 MiB', async () => {
    const tooLarge = new Response('x'.repeat(1024 * 1024 + 1))
    const { result } = await runWith(deepseek, tooLarge)
    expect(expectIssue(result).code).toBe('policy_denied')
  })

  it('cancels the response stream as soon as the 1 MiB cap is crossed', async () => {
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_RESPONSE_BYTES + 1))
      },
      cancel() {
        cancelled = true
      }
    })
    const { result } = await runWith(deepseek, new Response(stream))
    expect(expectIssue(result).code).toBe('policy_denied')
    expect(cancelled).toBe(true)
  })

  it('requires credentials before any network call', async () => {
    const { result } = await runWith(
      deepseek,
      json({ balance_infos: [] }),
      { credentials: {} }
    )
    expect(expectIssue(result).code).toBe('auth_failed')
  })
})
