import { z } from 'zod'

/**
 * SPEC 025 §2.1 — external channel types, the host-supported primitives of the L1+ protocol,
 * the three-dimension reading state model and the IPC input schemas.
 *
 * A channel definition is data only: the host policy (`src/main/channels/policy.ts`) is the
 * permission boundary. Amounts always travel as decimal integer cent strings so no renderer,
 * cache or log ever sees a float-derived balance.
 */

/* --------------------------------------------------------------------------------------------
 * Enumerations, primitives and identifiers
 * ------------------------------------------------------------------------------------------ */

export const channelCurrencySchema = z.enum(['CNY', 'USD'])
export type ChannelCurrency = z.infer<typeof channelCurrencySchema>

export const channelErrorCodeSchema = z.enum([
  'auth_failed',
  'permission_denied',
  'rate_limited',
  'service_unavailable',
  'invalid_data',
  'network_error',
  'decrypt_failed',
  'policy_denied',
  'unknown'
])
export type ChannelErrorCode = z.infer<typeof channelErrorCodeSchema>

/** Safe diagnostic only: never an upstream `Message`, credential fragment or URL. */
export const channelIssueSchema = z.strictObject({
  code: channelErrorCodeSchema,
  retryAfterSec: z.number().int().min(0).max(86_400).optional()
})
export type ChannelIssue = z.infer<typeof channelIssueSchema>

export const channelIconKeySchema = z.enum(['deepseek', 'aliyun', 'generic'])
export type ChannelIconKey = z.infer<typeof channelIconKeySchema>

/** `^ch-[a-f0-9-]{36}$` — manual instance id; also the credential directory name. */
export const manualChannelInstanceIdSchema = z.string().regex(/^ch-[a-f0-9-]{36}$/)

/** `^env:[a-z0-9-]{1,64}$` — host-discovered environment variable instance id (never persisted to credentials). */
export const envChannelInstanceIdSchema = z.string().regex(/^env:[a-z0-9-]{1,64}$/)

export const channelInstanceIdSchema = z.union([
  manualChannelInstanceIdSchema,
  envChannelInstanceIdSchema
])

export const channelInstanceSourceSchema = z.enum(['manual', 'env'])
export type ChannelInstanceSource = z.infer<typeof channelInstanceSourceSchema>

export const channelDefinitionIdSchema = z.string().regex(/^[a-z0-9-]{1,64}$/)

export const channelDisplayNameSchema = z.string().trim().min(1).max(120)

const credentialKeySchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/)
const requestIdSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/)
const semverSchema = z.string().regex(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/)
const colorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/)

/** Integer cent strings; `-` is only meaningful for wallets that allow negative balances. */
const centsSchema = z.string().regex(/^-?\d{1,40}$/)
const nonNegativeCentsSchema = z.string().regex(/^\d{1,40}$/)

const isoDateTimeSchema = z.string().refine(value => Number.isFinite(Date.parse(value)), {
  message: '时间必须是 ISO 8601 字符串'
})

const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Restricted dotted property access only (`data.balance_infos`): no expressions, no calls,
 * no prototype traversal. Values are read by the engine, never evaluated.
 */
export const channelPropertyPathSchema = z.string().trim().min(1).max(200)
  .regex(/^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*$/)
  .refine(
    value => value.split('.').every(segment => !FORBIDDEN_PATH_SEGMENTS.has(segment)),
    { message: '路径不允许访问原型链' }
  )

function boundedStringRecord(keyPattern: RegExp, maxValueLength: number, maxEntries: number) {
  return z.record(z.string(), z.string().max(maxValueLength)).refine(
    value => Object.keys(value).length <= maxEntries &&
      Object.keys(value).every(key => keyPattern.test(key)),
    { message: '条目的键或数量不合法' }
  )
}

const headerNamePattern = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/
const queryKeyPattern = /^[A-Za-z0-9._~-]{1,64}$/

/* --------------------------------------------------------------------------------------------
 * Channel definition (schemaVersion: 1)
 * ------------------------------------------------------------------------------------------ */

export const channelCredentialFieldSchema = z.strictObject({
  key: credentialKeySchema,
  label: z.string().trim().min(1).max(120),
  secret: z.boolean(),
  placeholder: z.string().max(200).optional(),
  required: z.boolean()
})
export type ChannelCredentialField = z.infer<typeof channelCredentialFieldSchema>

/** A console shortcut inside a guide. HTTPS only; the host whitelist still decides what opens. */
export const channelSetupGuideLinkSchema = z.strictObject({
  label: z.string().trim().min(1).max(120),
  url: z.string().max(2048).refine(value => {
    try {
      return new URL(value).protocol === 'https:'
    } catch {
      return false
    }
  }, { message: '教程链接必须是 HTTPS URL' })
})
export type ChannelSetupGuideLink = z.infer<typeof channelSetupGuideLinkSchema>

export const channelSetupGuideSchema = z.strictObject({
  title: z.string().trim().min(1).max(200),
  /** SPEC 027 §3.2 — optional lead line shown before the numbered steps. */
  note: z.string().trim().min(1).max(2000).optional(),
  steps: z.array(z.string().trim().min(1).max(2000)).min(1).max(20),
  /** SPEC 027 §3.2 — console shortcuts rendered above the copy buttons. */
  links: z.array(channelSetupGuideLinkSchema).max(4).optional(),
  copyableLabel: z.string().trim().min(1).max(120).optional(),
  copyableText: z.string().max(8000).optional(),
  /** SPEC 027 §3.2 — second, independent copy action (e.g. an AI prompt). */
  aiPromptLabel: z.string().trim().min(1).max(120).optional(),
  aiPromptText: z.string().max(8000).optional()
})
export type ChannelSetupGuide = z.infer<typeof channelSetupGuideSchema>

export const channelAuthSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('bearer'),
    credentialKey: credentialKeySchema,
    header: z.string().trim().min(1).max(200).optional(),
    prefix: z.string().max(200).optional()
  }),
  z.strictObject({
    type: z.literal('aliyun-acs3'),
    accessKeyIdKey: credentialKeySchema,
    accessKeySecretKey: credentialKeySchema
  })
])
export type ChannelAuth = z.infer<typeof channelAuthSchema>

export const channelRequestSchema = z.strictObject({
  id: requestIdSchema,
  method: z.enum(['GET', 'POST']),
  url: z.string().max(2048).refine(value => {
    try {
      return new URL(value).protocol === 'https:'
    } catch {
      return false
    }
  }, { message: '请求地址必须是 HTTPS URL' }),
  query: boundedStringRecord(queryKeyPattern, 2048, 64).optional(),
  headers: boundedStringRecord(headerNamePattern, 2048, 64).optional(),
  acsAction: z.string().regex(/^[A-Za-z][A-Za-z0-9]{0,63}$/).optional(),
  acsVersion: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
})
export type ChannelRequest = z.infer<typeof channelRequestSchema>

export const channelWalletBalanceMappingSchema = z.strictObject({
  kind: z.literal('wallet_balance'),
  requestId: requestIdSchema,
  sourceMode: z.enum(['array', 'object']),
  /** Required and pointing at a non-empty array when `sourceMode === 'array'`. */
  itemsPath: channelPropertyPathSchema.optional(),
  /** Exactly one of `currencyPath` / `fixedCurrency` must be present. */
  currencyPath: channelPropertyPathSchema.optional(),
  fixedCurrency: channelCurrencySchema.optional(),
  totalPath: channelPropertyPathSchema,
  cashPath: channelPropertyPathSchema.optional(),
  grantPath: channelPropertyPathSchema.optional(),
  availablePath: channelPropertyPathSchema.optional(),
  unit: z.enum(['major', 'minor']),
  /** Defaults to `true`; when `false` a leading `-` is rejected. */
  allowNegative: z.boolean().optional()
}).superRefine((value, ctx) => {
  if (value.sourceMode === 'array' && value.itemsPath === undefined) {
    ctx.addIssue({ code: 'custom', path: ['itemsPath'], message: 'sourceMode=array 时必须提供 itemsPath' })
  }
  if (value.sourceMode === 'object' && value.itemsPath !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['itemsPath'], message: 'sourceMode=object 时不允许 itemsPath' })
  }
  if ((value.currencyPath === undefined) === (value.fixedCurrency === undefined)) {
    ctx.addIssue({
      code: 'custom',
      path: ['currencyPath'],
      message: 'currencyPath 与 fixedCurrency 必须二选一'
    })
  }
})
export type ChannelWalletBalanceMapping = z.infer<typeof channelWalletBalanceMappingSchema>

/** Host-specialized Aliyun cash coupon parser; Phase 1 CNY only. */
export const channelAliyunCashCouponsMappingSchema = z.strictObject({
  kind: z.literal('aliyun_cash_coupons'),
  requestId: requestIdSchema,
  currency: z.literal('CNY')
})
export type ChannelAliyunCashCouponsMapping = z.infer<typeof channelAliyunCashCouponsMappingSchema>

export const channelMappingSchema = z.union([
  channelWalletBalanceMappingSchema,
  channelAliyunCashCouponsMappingSchema
])
export type ChannelMapping = z.infer<typeof channelMappingSchema>

export const channelDefinitionSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id: channelDefinitionIdSchema,
  version: semverSchema,
  name: z.string().trim().min(1).max(120),
  color: colorSchema,
  iconKey: channelIconKeySchema,
  refreshIntervalSec: z.number().int().min(60).max(86_400),
  credentials: z.array(channelCredentialFieldSchema).min(1).max(16),
  setupGuide: channelSetupGuideSchema.optional(),
  auth: channelAuthSchema,
  /** Phase 1 runtime contract: exactly one request. */
  requests: z.array(channelRequestSchema).length(1),
  mapping: channelMappingSchema
}).superRefine((definition, ctx) => {
  const request = definition.requests[0]
  if (!request) {
    ctx.addIssue({ code: 'custom', path: ['requests'], message: '必须声明一个请求' })
    return
  }
  if (definition.mapping.requestId !== request.id) {
    ctx.addIssue({
      code: 'custom',
      path: ['mapping', 'requestId'],
      message: 'mapping.requestId 必须引用已声明的请求'
    })
  }
  const credentialKeys = new Set<string>()
  definition.credentials.forEach((field, index) => {
    if (credentialKeys.has(field.key)) {
      ctx.addIssue({ code: 'custom', path: ['credentials', index, 'key'], message: '凭据字段重复' })
    }
    credentialKeys.add(field.key)
  })
  const auth = definition.auth
  const referenced = auth.type === 'bearer'
    ? [auth.credentialKey]
    : [auth.accessKeyIdKey, auth.accessKeySecretKey]
  referenced.forEach(key => {
    if (!credentialKeys.has(key)) {
      ctx.addIssue({ code: 'custom', path: ['auth'], message: `认证引用了未声明的凭据 ${key}` })
    }
  })
})
export type ChannelDefinition = z.infer<typeof channelDefinitionSchema>

/* --------------------------------------------------------------------------------------------
 * Quota metrics (integer cents only)
 * ------------------------------------------------------------------------------------------ */

export const channelWalletBalanceSchema = z.strictObject({
  currency: channelCurrencySchema,
  totalCents: centsSchema,
  cashCents: centsSchema.optional(),
  grantCents: centsSchema.optional()
})
export type ChannelWalletBalance = z.infer<typeof channelWalletBalanceSchema>

export const channelWalletBalanceMetricSchema = z.strictObject({
  kind: z.literal('wallet_balance'),
  /** Sorted CNY → USD; currencies are never summed across each other. */
  balances: z.array(channelWalletBalanceSchema).min(1).max(8),
  available: z.boolean().optional()
})

export const channelVoucherItemSchema = z.strictObject({
  balanceCents: nonNegativeCentsSchema,
  nominalCents: nonNegativeCentsSchema,
  effectiveAt: isoDateTimeSchema,
  expiresAt: isoDateTimeSchema,
  applicableProducts: z.string().max(2000).optional(),
  description: z.string().max(2000).optional()
}).superRefine((voucher, ctx) => {
  if (BigInt(voucher.nominalCents) <= 0n) {
    ctx.addIssue({ code: 'custom', path: ['nominalCents'], message: '券面额必须大于 0' })
  }
  if (BigInt(voucher.balanceCents) > BigInt(voucher.nominalCents)) {
    ctx.addIssue({ code: 'custom', path: ['balanceCents'], message: '券余额不能超过面额' })
  }
})
export type ChannelVoucherItem = z.infer<typeof channelVoucherItemSchema>

export const channelExpiringVouchersMetricSchema = z.strictObject({
  kind: z.literal('expiring_vouchers'),
  currency: z.literal('CNY'),
  totalBalanceCents: nonNegativeCentsSchema,
  totalNominalCents: nonNegativeCentsSchema,
  /** Sorted by `expiresAt` ascending; capped at the engine's 500-row parse limit. */
  items: z.array(channelVoucherItemSchema).max(500)
})
export type ChannelExpiringVouchersMetric = z.infer<typeof channelExpiringVouchersMetricSchema>

export const quotaMetricSchema = z.union([
  channelWalletBalanceMetricSchema,
  channelExpiringVouchersMetricSchema
])
export type QuotaMetric = z.infer<typeof quotaMetricSchema>

/* --------------------------------------------------------------------------------------------
 * Instance state (three independent dimensions: metric, freshness, issue)
 * ------------------------------------------------------------------------------------------ */

export const channelInstanceStateSchema = z.strictObject({
  instanceId: channelInstanceIdSchema,
  channelId: channelDefinitionIdSchema,
  displayName: channelDisplayNameSchema,
  source: channelInstanceSourceSchema.optional(),
  enabled: z.boolean(),
  pinToTray: z.boolean(),
  metric: quotaMetricSchema.nullable(),
  lastSuccessAt: isoDateTimeSchema.nullable(),
  lastAttemptAt: isoDateTimeSchema.nullable(),
  stale: z.boolean(),
  refreshing: z.boolean(),
  issue: channelIssueSchema.nullable()
})
export type ChannelInstanceState = z.infer<typeof channelInstanceStateSchema>

/* --------------------------------------------------------------------------------------------
 * Persisted instance configuration and the report sent across IPC
 * ------------------------------------------------------------------------------------------ */

export const channelInstanceConfigSchema = z.strictObject({
  id: manualChannelInstanceIdSchema,
  channelId: channelDefinitionIdSchema,
  displayName: channelDisplayNameSchema,
  enabled: z.boolean(),
  pinToTray: z.boolean().default(false)
})
export type ChannelInstanceConfig = z.infer<typeof channelInstanceConfigSchema>

export const channelEnvOverrideSchema = z.strictObject({
  enabled: z.boolean(),
  pinToTray: z.boolean().default(false)
})
export type ChannelEnvOverride = z.infer<typeof channelEnvOverrideSchema>

export interface ChannelsReport {
  definitions: ChannelDefinition[]
  installedChannelIds: string[]
  states: ChannelInstanceState[]
  hiddenChannels: string[]
  checkedAt: string
  refreshing: boolean
}

/* --------------------------------------------------------------------------------------------
 * IPC inputs (validated again in the main process before touching the service)
 * ------------------------------------------------------------------------------------------ */

/**
 * Credential maps are validated on the raw input keys first: `z.record` silently drops an own
 * `__proto__` key, so a plain refine would never see it. Values stay bounded here and the
 * definition/auth modules decide which keys are required.
 */
const credentialMapSchema = z.unknown()
  .superRefine((value, ctx) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      ctx.addIssue({ code: 'custom', message: '凭据格式无效' })
      return
    }
    const keys = Object.keys(value)
    if (keys.length > 16) {
      ctx.addIssue({ code: 'custom', message: '凭据字段过多' })
    }
    for (const key of keys) {
      if (!credentialKeySchema.safeParse(key).success) {
        ctx.addIssue({ code: 'custom', path: [key], message: '凭据字段名不合法' })
      }
    }
  })
  .pipe(z.record(z.string(), z.string().max(8192)))

export const saveChannelInputSchema = z.strictObject({
  instanceId: manualChannelInstanceIdSchema.optional(),
  channelId: channelDefinitionIdSchema,
  displayName: channelDisplayNameSchema,
  /** Blank values keep the stored secret on edit; new instances require the definition's keys. */
  credentials: credentialMapSchema
})
export type SaveChannelInput = z.infer<typeof saveChannelInputSchema>

export const updateChannelInputSchema = z.strictObject({
  instanceId: channelInstanceIdSchema,
  enabled: z.boolean().optional(),
  pinToTray: z.boolean().optional(),
  displayName: channelDisplayNameSchema.optional()
})
export type UpdateChannelInput = z.infer<typeof updateChannelInputSchema>

export const refreshChannelsInputSchema = z.strictObject({
  instanceId: channelInstanceIdSchema.optional(),
  pinnedOnly: z.boolean().optional()
})
export type RefreshChannelsInput = z.infer<typeof refreshChannelsInputSchema>

export const hiddenChannelsSchema = z.array(channelDefinitionIdSchema).max(200)
