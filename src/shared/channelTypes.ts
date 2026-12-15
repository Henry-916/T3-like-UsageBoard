import { z } from 'zod'
import { normalizeModelId } from './modelNormalize'

/**
 * SPEC 025 §2.1 — external channel types, the host-supported primitives of the L1+ protocol,
 * the three-dimension reading state model and the IPC input schemas.
 *
 * SPEC 026 §3.1–3.5 adds a second, network-free definition branch (`local_usage_ledger`), the
 * signed registry catalog types and the v0.8.1 report sections. `ChannelDefinition` stays the
 * remote (v1) shape; `AnyChannelDefinition` is the union consumers should narrow with
 * `isLocalUsageLedgerDefinition`.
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
  /** SPEC 026 §3.4.3 — the installed rule is missing or corrupt; accounts and cache are kept. */
  'channel_unavailable',
  /**
   * SPEC 026 §3.4.4 — the signed index revoked this channel: scheduling stops, in-flight
   * requests are voided and no reading may be revived from cache or the bundled snapshot.
   */
  'channel_revoked',
  'invalid_data',
  'network_error',
  'decrypt_failed',
  'policy_denied',
  /** SPEC 026 §3.3.3 — a local ledger with no provable estimate is never shown as a balance. */
  'insufficient_usage',
  'unknown'
])
export type ChannelErrorCode = z.infer<typeof channelErrorCodeSchema>

/** Safe diagnostic only: never an upstream `Message`, credential fragment or URL. */
export const channelIssueSchema = z.strictObject({
  code: channelErrorCodeSchema,
  retryAfterSec: z.number().int().min(0).max(86_400).optional()
})
export type ChannelIssue = z.infer<typeof channelIssueSchema>

/**
 * SPEC 030 §2.1 — the brand-icon enumeration is gone: an icon key is now an opaque, free-form
 * label kept only for legacy rules, and the artwork itself ships as plugin bytes in the signed
 * registry (`channelRegistryIconSchema`).
 */
export const channelIconKeySchema = z.string().trim().min(1).max(32)
export type ChannelIconKey = z.infer<typeof channelIconKeySchema>

/** SPEC 030 §2.1 — the only two icon formats a plugin may ship. */
export const channelIconMimeSchema = z.enum(['image/png', 'image/svg+xml'])
export type ChannelIconMime = z.infer<typeof channelIconMimeSchema>

/**
 * SPEC 032 §2.1 — the plugin kind a signed entry may declare. v0.8.1 has exactly one, rendered as a
 * quiet pill next to the plugin name in the marketplace; it stays optional so every older fixture,
 * snapshot and third-party rule keeps parsing without it (no runtime branch depends on the value).
 */
export const channelPluginCategorySchema = z.enum(['external-channel'])
export type ChannelPluginCategory = z.infer<typeof channelPluginCategorySchema>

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

/** 64 lowercase hex chars: rule bodies, catalog digests and grant fingerprints. */
const sha256HexSchema = z.string().regex(/^[a-f0-9]{64}$/)

/**
 * SPEC 030 §2.1 — a plugin icon as declared by the signed index: the digest and size pin the
 * exact bytes the client downloads (`icons/<sha256>.<ext>`) and `verifyIcon` re-checks on read.
 */
export const channelRegistryIconSchema = z.strictObject({
  sha256: sha256HexSchema,
  mime: channelIconMimeSchema,
  size: z.number().int().min(1).max(32_768)
})
export type ChannelRegistryIcon = z.infer<typeof channelRegistryIconSchema>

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
  /** SPEC 030 §2.1 — optional now; the plugin's art comes from the signed registry icon. */
  iconKey: channelIconKeySchema.optional(),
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
 * SPEC 026 §3.3 — local, network-free usage-ledger definitions (`local_usage_ledger`)
 *
 * A local definition never declares requests, auth or credentials: it prices OpenCode usage that
 * the main process already scans, so the host needs no upstream call at all. SPEC 029 §2.1 — the
 * id is a plain channel id: a rule distributed by the signed registry (e.g. `opencsg`) and a
 * legacy record imported on this machine (`local-opencsg`) share the same shape. Bodies signed by
 * the registry still may never take the `local-` namespace; that check lives in `registry/verify.ts`.
 * ------------------------------------------------------------------------------------------ */

/** `opencsg/` — the aggregation prefix this ledger covers, matched case-insensitively. */
const ledgerModelPrefixSchema = z.string().trim().min(2).max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*\/$/, { message: '模型前缀必须以 / 结尾，例如 opencsg/' })

/** Decimal major-currency string per million tokens, at most 4 decimals, no sign/exponent. */
const ledgerRateStringSchema = z.string().trim().regex(/^\d{1,10}(?:\.\d{1,4})?$/)

function isValidIanaTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value })
    return true
  } catch {
    return false
  }
}

/**
 * Optional time-of-day pricing override (e.g. OpenCSG 22:00–08:00 Asia/Shanghai off-peak).
 * Uses explicit per-million decimal strings rather than floating multipliers so all ledger
 * math remains exact BigInt arithmetic (even when off-peak rates are not an exact half).
 */
export const localLedgerTimeRuleSchema = z.strictObject({
  timeZone: z.string().trim().min(1).max(64).refine(isValidIanaTimeZone, {
    message: '时区必须是合法的 IANA 时区名称'
  }),
  /** Optional day-of-week filter: 0 = Sunday .. 6 = Saturday. Omitted means every day. */
  weekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional(),
  /** Inclusive local start hour (0..23). */
  startHour: z.number().int().min(0).max(23),
  /** Exclusive local end hour (0..23); wraps past midnight when startHour > endHour. */
  endHour: z.number().int().min(0).max(23),
  inputPerMillion: ledgerRateStringSchema,
  outputPerMillion: ledgerRateStringSchema,
  cacheReadPerMillion: ledgerRateStringSchema.optional(),
  cacheWritePerMillion: ledgerRateStringSchema.optional()
}).refine((rule) => rule.startHour !== rule.endHour, {
  path: ['endHour'],
  message: '峰谷时段的起止小时不能相同'
})
export type LocalLedgerTimeRule = z.infer<typeof localLedgerTimeRuleSchema>

/**
 * A `rates` map key is matched verbatim and is never transformed: a `trim()` in a Zod v4 record
 * key schema rewrites the parsed key, so `{"model":1," model ":2}` would collapse into one entry
 * and `superRefine` could no longer see the duplicate. Leading/trailing whitespace is rejected on
 * the raw key instead, and duplicates are found after `normalizeLedgerRateKey`.
 */
const ledgerRateKeySchema = z.string().min(1).max(200)
  .regex(/^\S(?:[\s\S]*\S)?$/, { message: '模型名不能包含首尾空白' })

export const localLedgerRateSchema = z.strictObject({
  inputPerMillion: ledgerRateStringSchema,
  outputPerMillion: ledgerRateStringSchema,
  /** Omitted falls back to `inputPerMillion` (SPEC 026 §3.3.1). */
  cacheReadPerMillion: ledgerRateStringSchema.optional(),
  cacheWritePerMillion: ledgerRateStringSchema.optional(),
  /** Optional time-of-day overrides evaluated in order; unmatched hours fall back to the base rate. */
  timeRules: z.array(localLedgerTimeRuleSchema).max(8).optional()
})
export type LocalLedgerRate = z.infer<typeof localLedgerRateSchema>

export const localUsageLedgerRulesSchema = z.strictObject({
  /** v0.8.1 only opens the verified `providerID`-prefixed OpenCode source. */
  sourceProvider: z.literal('opencode'),
  modelPrefix: ledgerModelPrefixSchema,
  /** Keyed by the aggregated, normalized model id with the prefix already stripped. */
  rates: z.record(ledgerRateKeySchema, localLedgerRateSchema)
})
export type LocalUsageLedgerRules = z.infer<typeof localUsageLedgerRulesSchema>

/**
 * Applies the same normalization the aggregation layer uses (`modelNormalize.normalizeModelId`
 * with the `opencode` provider plus lower-casing) to a `ledger.rates` key, whether or not the
 * author left the `modelPrefix` on it. Import validation and the ledger calculator share this so
 * a price can never be looked up under a key the schema rejected as a duplicate.
 */
export function normalizeLedgerRateKey(modelPrefix: string, rawKey: string): string {
  const trimmed = rawKey.trim()
  const prefix = modelPrefix.trim().toLowerCase()
  const bare = prefix.length > 0 && trimmed.toLowerCase().startsWith(prefix)
    ? trimmed.slice(prefix.length)
    : trimmed
  return normalizeModelId('opencode', bare).toLowerCase()
}

export const localUsageLedgerDefinitionSchema = z.strictObject({
  schemaVersion: z.literal(1),
  kind: z.literal('local_usage_ledger'),
  id: channelDefinitionIdSchema,
  version: semverSchema,
  name: channelDisplayNameSchema,
  color: colorSchema,
  /** SPEC 030 §2.1 — optional now; the plugin's art comes from the signed registry icon. */
  iconKey: channelIconKeySchema.optional(),
  refreshIntervalSec: z.number().int().min(60).max(86_400),
  currency: channelCurrencySchema,
  setupGuide: channelSetupGuideSchema.optional(),
  ledger: localUsageLedgerRulesSchema
}).superRefine((definition, ctx) => {
  const keys = Object.keys(definition.ledger.rates)
  if (keys.length === 0) {
    ctx.addIssue({ code: 'custom', path: ['ledger', 'rates'], message: '至少需要一个模型价格' })
    return
  }
  if (keys.length > 200) {
    ctx.addIssue({ code: 'custom', path: ['ledger', 'rates'], message: '模型价格条目过多' })
  }
  const seen = new Map<string, string>()
  for (const key of keys) {
    const normalized = normalizeLedgerRateKey(definition.ledger.modelPrefix, key)
    if (normalized.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['ledger', 'rates', key], message: '模型名归一化后为空' })
      continue
    }
    const earlier = seen.get(normalized)
    if (earlier !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['ledger', 'rates', key],
        message: `模型名归一化后与 ${earlier} 重复`
      })
      continue
    }
    seen.set(normalized, key)
  }
})
export type LocalUsageLedgerDefinition = z.infer<typeof localUsageLedgerDefinitionSchema>

/** SPEC 026 §3.3.2 — calibration of the single local ledger instance (never a secret). */
export const localLedgerInstanceConfigSchema = z.strictObject({
  startedAt: isoDateTimeSchema,
  initialBalanceCents: nonNegativeCentsSchema
})
export type LocalLedgerInstanceConfig = z.infer<typeof localLedgerInstanceConfigSchema>

/** The two mutually exclusive definition branches of v0.8.1. */
export const anyChannelDefinitionSchema = z.union([
  channelDefinitionSchema,
  localUsageLedgerDefinitionSchema
])
export type AnyChannelDefinition = z.infer<typeof anyChannelDefinitionSchema>

export function isLocalUsageLedgerDefinition(
  definition: AnyChannelDefinition
): definition is LocalUsageLedgerDefinition {
  return 'kind' in definition && definition.kind === 'local_usage_ledger'
}

/* --------------------------------------------------------------------------------------------
 * SPEC 026 §3.1–3.2 — signed registry catalog, dynamic grant and installed records
 * ------------------------------------------------------------------------------------------ */

const LOCAL_HOST_SUFFIXES = ['.local', '.internal', '.localhost'] as const

function isIpLiteralHost(host: string): boolean {
  // `new URL()` keeps IPv6 literals bracketed; any IPv4 literal is dotted quad.
  return host.startsWith('[') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)
}

/**
 * SPEC 026 §3.2 static grant rules: exact `https://<host><path>`, no userinfo, default-only port,
 * no query/fragment (not even an empty `?`/`#` marker), no whitespace and no loopback,
 * private-suffix, IP literal or absolute DNS name (`host.`) — each of those is a different host
 * than the one the signature review saw.
 *
 * Returns the `new URL()` normalized `https://<host><path>` (what `grantFingerprint` hashes), or
 * null when the value is not a valid static grant target. Exported so the host policy and the
 * install path share one implementation instead of two.
 */
export function normalizeGrantUrl(value: string): string | null {
  if (value.length === 0 || value.length > 2048 || /\s/.test(value)) return null
  // A URL never needs a query or fragment here, and a bare `?`/`#` leaves `search`/`hash` empty.
  if (value.includes('?') || value.includes('#')) return null
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'https:') return null
  if (url.username !== '' || url.password !== '') return null
  if (url.port !== '') return null
  if (url.search !== '' || url.hash !== '') return null
  const host = url.hostname.toLowerCase()
  if (host.length === 0 || host.length > 253 || host.endsWith('.')) return null
  if (host === 'localhost') return null
  if (LOCAL_HOST_SUFFIXES.some(suffix => host.endsWith(suffix))) return null
  if (isIpLiteralHost(host)) return null
  return url.toString()
}

function isStaticGrantUrl(value: string): boolean {
  return normalizeGrantUrl(value) !== null
}

/**
 * SPEC 026 §3.2 — the only permission a registry entry may ask for beyond the built-in policy.
 * Pinned by `grantFingerprint` at install time; never carries a credential value.
 */
export const channelRegistryGrantSchema = z.strictObject({
  channelId: z.string().regex(/^(?!local-)[a-z0-9-]{1,64}$/),
  /** Exactly `https://<host><path>` after `new URL()` normalization. */
  url: z.string().max(2048).refine(isStaticGrantUrl, {
    message: '授权地址必须是精确的 HTTPS 域名地址'
  }),
  method: z.literal('GET'),
  authType: z.literal('bearer'),
  /** The single required secret credential key the grant may send. */
  credentialKey: credentialKeySchema,
  mappingKind: z.literal('wallet_balance')
})
export type ChannelRegistryGrant = z.infer<typeof channelRegistryGrantSchema>

/**
 * SPEC 026 §3.2 — canonical bytes hashed into `grantFingerprint`: fixed field order, no
 * whitespace, `credentialFields` sorted by key, and never an actual credential value.
 * The caller hashes the returned string with SHA-256 (main process only).
 */
export function channelGrantFingerprintPayload(input: {
  grant: Pick<ChannelRegistryGrant, 'channelId' | 'url' | 'method' | 'authType' | 'mappingKind'>
  credentialFields: readonly { key: string; secret: boolean }[]
}): string {
  const credentialFields = [...input.credentialFields]
    .sort((left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0)
    .map(field => ({ key: field.key, secret: field.secret }))
  return JSON.stringify({
    channelId: input.grant.channelId,
    url: new URL(input.grant.url).toString(),
    method: input.grant.method,
    authType: input.grant.authType,
    mappingKind: input.grant.mappingKind,
    credentialFields
  })
}

const channelRegistryEntryShape = z.strictObject({
  id: z.string().regex(/^(?!local-)[a-z0-9-]{1,64}$/),
  name: channelDisplayNameSchema,
  version: semverSchema,
  schemaVersion: z.literal(1),
  minAppVersion: semverSchema,
  sha256: sha256HexSchema,
  /** Rule body size in bytes; hard cap from SPEC 026 §3.1. */
  size: z.number().int().min(1).max(65_536),
  /** SPEC 029 §2.1 — marks a network-free usage-ledger body distributed by the registry. */
  kind: z.literal('local_usage_ledger').optional(),
  /** SPEC 030 §2.1 — one-line marketplace blurb shown in the plugin list and dialog. */
  description: z.string().trim().min(1).max(120).optional(),
  /** SPEC 032 §2.1 — plugin author shown in the row metadata and the install dialog. */
  author: z.string().trim().min(1).max(64)
    .refine((v) => !/[\u0000-\u001f\u007f]/.test(v), { message: '作者名不能包含控制字符' })
    .optional(),
  /** SPEC 032 §2.1 — the plugin kind pill; optional so older entries keep parsing. */
  category: channelPluginCategorySchema.optional(),
  /** SPEC 030 §2.1 — plugin artwork metadata; the bytes live in the registry `icons/` store. */
  icon: channelRegistryIconSchema.optional(),
  grant: channelRegistryGrantSchema.optional()
})

function refineEntryGrant(
  entry: { id: string; kind?: 'local_usage_ledger'; grant?: ChannelRegistryGrant },
  ctx: z.RefinementCtx
): void {
  if (entry.kind === 'local_usage_ledger' && entry.grant !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['grant'],
      message: '本地估算渠道不允许声明网络授权'
    })
    return
  }
  if (entry.grant !== undefined && entry.grant.channelId !== entry.id) {
    ctx.addIssue({
      code: 'custom',
      path: ['grant', 'channelId'],
      message: 'grant.channelId 必须与条目 id 一致'
    })
  }
}

export const channelRegistryEntrySchema = channelRegistryEntryShape.superRefine(refineEntryGrant)
export type ChannelRegistryEntry = z.infer<typeof channelRegistryEntrySchema>

export const channelRegistryIndexSchema = z.strictObject({
  formatVersion: z.literal(1),
  /** Strictly monotonic positive integer (anti-replay watermark). */
  sequence: z.number().int().min(1),
  keyId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
  issuedAt: isoDateTimeSchema,
  /** The complete effective revocation list; `local-` ids are never valid here. */
  revokedIds: z.array(z.string().regex(/^(?!local-)[a-z0-9-]{1,64}$/)).max(500),
  entries: z.array(channelRegistryEntrySchema).max(500)
}).superRefine((index, ctx) => {
  const seen = new Set<string>()
  index.entries.forEach((entry, position) => {
    if (seen.has(entry.id)) {
      ctx.addIssue({ code: 'custom', path: ['entries', position, 'id'], message: '条目 id 重复' })
      return
    }
    seen.add(entry.id)
  })
})
export type ChannelRegistryIndex = z.infer<typeof channelRegistryIndexSchema>

export const channelCatalogSourceSchema = z.enum(['bundled', 'registry'])
export type ChannelCatalogSource = z.infer<typeof channelCatalogSourceSchema>

export const channelInstalledSourceSchema = z.enum(['bundled', 'registry', 'local'])
export type ChannelInstalledSource = z.infer<typeof channelInstalledSourceSchema>

export const channelCatalogStatusSchema = z.enum(['available', 'incompatible', 'revoked'])
export type ChannelCatalogStatus = z.infer<typeof channelCatalogStatusSchema>

export const installedChannelStatusSchema = z.enum(['active', 'revoked', 'unavailable'])
export type InstalledChannelStatus = z.infer<typeof installedChannelStatusSchema>

/** SPEC 026 §4 — the confirm dialog's permission summary (exact address plus credential fields). */
export const channelPermissionSummarySchema = z.strictObject({
  url: z.string().max(2048),
  method: z.enum(['GET', 'POST']),
  authType: z.enum(['bearer', 'aliyun-acs3']),
  credentialKeys: z.array(credentialKeySchema).min(1).max(16),
  mappingKind: z.enum(['wallet_balance', 'aliyun_cash_coupons'])
})
export type ChannelPermissionSummary = z.infer<typeof channelPermissionSummarySchema>

/** A discoverable catalog row: the signed entry plus what the manage view needs to render it. */
export const channelCatalogEntrySchema = channelRegistryEntryShape.extend({
  source: channelCatalogSourceSchema,
  status: channelCatalogStatusSchema,
  grantFingerprint: sha256HexSchema.nullable(),
  permissions: channelPermissionSummarySchema.optional()
}).superRefine(refineEntryGrant)
export type ChannelCatalogEntry = z.infer<typeof channelCatalogEntrySchema>

/** One installed channel: where it came from, what is pinned and whether it may run today. */
export const installedChannelRecordSchema = z.strictObject({
  id: channelDefinitionIdSchema,
  name: channelDisplayNameSchema,
  version: semverSchema,
  source: channelInstalledSourceSchema,
  /** SHA-256 of the installed rule bytes; null only when the record predates v0.8.1. */
  sha256: sha256HexSchema.nullable(),
  grantFingerprint: sha256HexSchema.nullable(),
  status: installedChannelStatusSchema
})
export type InstalledChannelRecord = z.infer<typeof installedChannelRecordSchema>

export const registryCheckStatusSchema = z.enum(['idle', 'checking', 'ok', 'partial', 'error'])
export type RegistryCheckStatus = z.infer<typeof registryCheckStatusSchema>

/** SPEC 026 §3.4.4 — last check, backoff evidence and the safe diagnostic code of the last error. */
export const registryStatusSchema = z.strictObject({
  lastCheckedAt: isoDateTimeSchema.nullable(),
  lastSuccessAt: isoDateTimeSchema.nullable(),
  status: registryCheckStatusSchema,
  /** Channels whose rules were replaced by this check. */
  updatedCount: z.number().int().min(0),
  lastError: z.string().max(200).nullable(),
  failureCount: z.number().int().min(0)
})
export type RegistryStatus = z.infer<typeof registryStatusSchema>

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
  available: z.boolean().optional(),
  /** SPEC 026 §3.3.3 — local ledger readings are estimates; the UI labels them accordingly. */
  estimated: z.boolean().optional()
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
  /** SPEC 026 §3.3.2 — present only for `local_usage_ledger` instances. */
  ledgerConfig: localLedgerInstanceConfigSchema.optional(),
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
  pinToTray: z.boolean().default(false),
  /**
   * SPEC 026 §3.3.2 — calibration of a local ledger instance. Stored in clear text (it is not a
   * credential) and absent for every network channel.
   */
  ledgerConfig: localLedgerInstanceConfigSchema.optional()
})
export type ChannelInstanceConfig = z.infer<typeof channelInstanceConfigSchema>

export const channelEnvOverrideSchema = z.strictObject({
  enabled: z.boolean(),
  pinToTray: z.boolean().default(false)
})
export type ChannelEnvOverride = z.infer<typeof channelEnvOverrideSchema>

export interface ChannelsReport {
  /** SPEC 026 §3.3 — both definition branches; narrow with `isLocalUsageLedgerDefinition`. */
  definitions: AnyChannelDefinition[]
  installedChannelIds: string[]
  states: ChannelInstanceState[]
  hiddenChannels: string[]
  checkedAt: string
  refreshing: boolean
  /** SPEC 026 §3.4.1 — discoverable catalog rows (bundled snapshot plus the signed registry). */
  catalog: ChannelCatalogEntry[]
  /** SPEC 026 §3.4.1 — installed records with source, pinned fingerprint and run status. */
  installed: InstalledChannelRecord[]
  /** SPEC 026 §3.4.1/§3.4.4 — last check, failure count and the safe error code. */
  registry: RegistryStatus
  /**
   * SPEC 030 §2.1 — validated plugin icons as `data:image/png;base64,...` /
   * `data:image/svg+xml;base64,...`, keyed by channel id. A channel without an icon has no key.
   */
  channelIcons: Record<string, string>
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
  /**
   * Blank values keep the stored secret on edit; new instances require the definition's keys.
   * Omitted for `local_usage_ledger` instances, which never have a credential (SPEC 026 §3.5).
   */
  credentials: credentialMapSchema.optional(),
  /** SPEC 026 §3.3.2/§3.5 — calibration of a local ledger instance; no network validation. */
  ledgerConfig: localLedgerInstanceConfigSchema.optional()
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

/* --------------------------------------------------------------------------------------------
 * SPEC 026 §3.5 — registry and local-import IPC inputs
 * ------------------------------------------------------------------------------------------ */

/**
 * `channels:install` — the expectation captured in the confirm dialog. The main process re-reads
 * the latest verified index and answers `registry_entry_changed` when either value moved.
 */
export const installChannelInputSchema = z.strictObject({
  /** Registry/bundled ids only: `local-` definitions arrive through the import flow. */
  channelId: z.string().regex(/^(?!local-)[a-z0-9-]{1,64}$/),
  expectedSha256: sha256HexSchema,
  /** Null for an entry that asks for no dynamic grant. */
  expectedGrantFingerprint: sha256HexSchema.nullable()
})
export type InstallChannelInput = z.infer<typeof installChannelInputSchema>

export const uninstallChannelInputSchema = z.strictObject({
  channelId: channelDefinitionIdSchema
})
export type UninstallChannelInput = z.infer<typeof uninstallChannelInputSchema>

