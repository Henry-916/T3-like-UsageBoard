import { Buffer } from 'node:buffer'
import { createHash, createPublicKey, verify as verifySignature } from 'node:crypto'
import {
  anyChannelDefinitionSchema,
  channelGrantFingerprintPayload,
  channelRegistryIndexSchema,
  isLocalUsageLedgerDefinition
} from '../../../shared/channelTypes'
import type {
  AnyChannelDefinition,
  ChannelDefinition,
  ChannelIconMime,
  ChannelRegistryEntry,
  ChannelRegistryGrant,
  ChannelRegistryIcon,
  ChannelRegistryIndex
} from '../../../shared/channelTypes'
import {
  grantCredentialFields,
  grantMatchesDefinition,
  isRegistryGrantAllowed,
  validateChannelRequest
} from '../policy'
import { PUBLIC_KEYS } from './publicKeys'

/**
 * SPEC 026 §3.1–3.2 — signature verification and catalog/rule parsing.
 *
 * Everything here runs on raw bytes downloaded from a static host: the Ed25519 signature covers
 * `index.json` exactly as stored (never a parse-then-reserialize), the rule body is checked against
 * the signed `size` + `sha256` before any field is trusted, and a registry rule may never take over
 * a built-in channel or claim the `local-` namespace.
 *
 * Replay protection (`sequence` watermarks) belongs to `store.ts`: this module has no state.
 */

export const MAX_REGISTRY_INDEX_BYTES = 1024 * 1024
export const MAX_REGISTRY_DEFINITION_BYTES = 64 * 1024
export const MAX_REGISTRY_ENTRIES = 500

export type RegistryVerifyErrorCode =
  | 'index_too_large'
  | 'index_invalid'
  | 'signature_invalid'
  | 'signature_unknown_key'
  | 'grant_invalid'
  | 'namespace_violation'
  | 'definition_too_large'
  | 'digest_mismatch'
  | 'definition_invalid'
  | 'definition_mismatch'
  | 'definition_denied'
  | 'invalid_icon'

/** Thrown for every rejected index/rule; `code` is a safe diagnostic, never upstream content. */
export class RegistryVerifyError extends Error {
  readonly code: RegistryVerifyErrorCode

  constructor(code: RegistryVerifyErrorCode, message: string) {
    super(message)
    this.name = 'RegistryVerifyError'
    this.code = code
  }
}

/* ------------------------------------------------------------------------------------------------
 * Byte-level primitives
 * ---------------------------------------------------------------------------------------------- */

/** Standard Base64 only; URL-safe variants or unpadded input never reach the verifier. */
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/** `index.sig`: exactly 64 Ed25519 signature bytes in canonical standard Base64. */
function decodeSignature(signature: string): Buffer | null {
  if (typeof signature !== 'string') return null
  const trimmed = signature.trim()
  if (trimmed.length === 0 || !BASE64.test(trimmed)) return null
  const bytes = Buffer.from(trimmed, 'base64')
  if (bytes.length !== 64) return null
  // Non-canonical Base64 can decode to the same bytes: reject the ambiguity outright.
  if (bytes.toString('base64') !== trimmed) return null
  return bytes
}

/** Strict UTF-8 + JSON. Duplicate JSON keys are not a custom parser (SPEC 026 §1): last wins. */
function parseUtf8Json(bytes: Buffer): unknown | null {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    return null
  }
}

function readKeyId(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null
  const keyId = (payload as { keyId?: unknown }).keyId
  return typeof keyId === 'string' ? keyId : null
}

/** Ed25519 over the raw bytes with a built-in SPKI PEM key. Unknown/invalid keys never verify. */
function signatureIsValid(bytes: Buffer, signature: Buffer, publicKeyPem: string): boolean {
  let key: ReturnType<typeof createPublicKey>
  try {
    key = createPublicKey({ key: publicKeyPem, format: 'pem' })
  } catch {
    return false
  }
  if (key.asymmetricKeyType !== 'ed25519') return false
  try {
    return verifySignature(null, bytes, key, signature)
  } catch {
    return false
  }
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/* ------------------------------------------------------------------------------------------------
 * SPEC 030 §2.2 — plugin icons (PNG / inert SVG, pinned by sha256 + size)
 * ---------------------------------------------------------------------------------------------- */

/** Hard cap from SPEC 030 §2.2; mirrored by `channelRegistryIconSchema.size`. */
export const MAX_REGISTRY_ICON_BYTES = 32_768

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/**
 * Active content, external references and remote fetches are rejected outright: an icon renders
 * through `<img src="data:...">` in a sandboxed surface, and an inert image is all it may ever be.
 * The patterns run on the bytes after the exact SVG namespace declaration was stripped.
 */
const SVG_FORBIDDEN_PATTERNS: readonly RegExp[] = [
  /<!doctype/i,
  /<!entity/i,
  /<\s*(?:script|foreignobject|iframe|object|embed|image|use|style|audio|video|animate|set)\b/i,
  /(?:\s|\/)on[a-z]+\s*=/i,
  /\b(?:xlink:)?href\s*=/i,
  /\b(?:javascript|vbscript|data)\s*:/i,
  /https?:\/\//i,
  /@import\b/i
]

/** `'image/png' -> 'png'`, `'image/svg+xml' -> 'svg'` — the only two stored icon extensions. */
export function iconExtensionForMime(mime: ChannelIconMime): 'png' | 'svg' {
  return mime === 'image/png' ? 'png' : 'svg'
}

function verifyPngIcon(bytes: Buffer): void {
  if (bytes.length < PNG_SIGNATURE.length || !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    throw new RegistryVerifyError('invalid_icon', 'PNG 图标缺少合法文件头')
  }
}

function verifySvgIcon(bytes: Buffer): void {
  if (bytes.includes(0)) {
    throw new RegistryVerifyError('invalid_icon', 'SVG 图标包含 NUL 字节')
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new RegistryVerifyError('invalid_icon', 'SVG 图标不是合法 UTF-8')
  }
  // Only the exact namespace declaration is allowed to carry a URL; everything else stays banned.
  const stripped = text.replace(
    /(?<=\s)xmlns=(["'])http:\/\/www\.w3\.org\/2000\/svg\1(?=[\s/>])/g,
    ''
  )
  const trimmed = stripped.trim()
  if (!trimmed.startsWith('<svg') || !trimmed.endsWith('</svg>')) {
    throw new RegistryVerifyError('invalid_icon', 'SVG 图标不是以 <svg> 开头的文档')
  }
  for (const pattern of SVG_FORBIDDEN_PATTERNS) {
    if (pattern.test(trimmed)) {
      throw new RegistryVerifyError('invalid_icon', 'SVG 图标包含被禁止的内容或外部引用')
    }
  }
}

/**
 * Verifies one plugin icon against its signed metadata and returns the exact bytes.
 *
 * Order mirrors `verifyDefinition`: size first (the cheap structural bound), then the signed
 * digest, then the format-specific structure. A tampered, oversized or crafted icon therefore
 * never reaches the renderer, and the digest the user's index pinned is the digest of the bytes
 * that get displayed.
 */
export function verifyIcon(bytes: Buffer, meta: ChannelRegistryIcon): Buffer {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw new RegistryVerifyError('invalid_icon', '图标内容为空')
  }
  if (bytes.length !== meta.size) {
    throw new RegistryVerifyError('invalid_icon', '图标字节数与目录声明不一致')
  }
  if (bytes.length > MAX_REGISTRY_ICON_BYTES) {
    throw new RegistryVerifyError('invalid_icon', `图标超过 ${MAX_REGISTRY_ICON_BYTES} 字节上限`)
  }
  if (sha256Hex(bytes) !== meta.sha256) {
    throw new RegistryVerifyError('invalid_icon', '图标摘要与目录声明不一致')
  }
  switch (meta.mime) {
    case 'image/png':
      verifyPngIcon(bytes)
      break
    case 'image/svg+xml':
      verifySvgIcon(bytes)
      break
    default:
      throw new RegistryVerifyError('invalid_icon', '不支持的图标格式')
  }
  return bytes
}

/** SPEC 030 §2.1 — the exact `data:` URL shape the renderer accepts (`img-src 'self' data:`). */
export function iconToDataUrl(bytes: Buffer, mime: ChannelIconMime): string {
  return `data:${mime};base64,${bytes.toString('base64')}`
}

/* ------------------------------------------------------------------------------------------------
 * Signed index
 * ---------------------------------------------------------------------------------------------- */

/**
 * Verifies the signed catalog and returns its parsed, structurally valid content.
 *
 * Order matters: the signature is checked over the exact downloaded bytes *before* any entry is
 * trusted, and the key is selected only by an exact own-property `keyId` match against the keys
 * compiled into the app. A remote index can never introduce or rotate trust.
 */
export function verifyIndex(
  bytes: Buffer,
  signature: string,
  keys: Readonly<Record<string, string>> = PUBLIC_KEYS
): ChannelRegistryIndex {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw new RegistryVerifyError('index_invalid', '目录内容为空')
  }
  if (bytes.length > MAX_REGISTRY_INDEX_BYTES) {
    throw new RegistryVerifyError('index_too_large', '目录超过 1 MiB 上限')
  }

  const signatureBytes = decodeSignature(signature)
  if (!signatureBytes) {
    throw new RegistryVerifyError('signature_invalid', '签名不是合法的 64 字节 Base64')
  }

  const payload = parseUtf8Json(bytes)
  if (payload === null) {
    throw new RegistryVerifyError('index_invalid', '目录不是合法 JSON')
  }

  // `keyId` only selects a built-in key; the signature still covers the whole payload.
  const keyId = readKeyId(payload)
  if (keyId === null) {
    throw new RegistryVerifyError('index_invalid', '目录缺少 keyId')
  }
  if (!Object.prototype.hasOwnProperty.call(keys, keyId)) {
    throw new RegistryVerifyError('signature_unknown_key', '目录使用了未知 keyId')
  }
  const publicKey = keys[keyId]
  if (typeof publicKey !== 'string' || publicKey.trim().length === 0) {
    throw new RegistryVerifyError('signature_unknown_key', '目录使用了未知 keyId')
  }

  if (!signatureIsValid(bytes, signatureBytes, publicKey)) {
    throw new RegistryVerifyError('signature_invalid', '目录签名校验失败')
  }

  const parsed = channelRegistryIndexSchema.safeParse(payload)
  if (!parsed.success) {
    throw new RegistryVerifyError('index_invalid', '目录结构不合法')
  }
  const index = parsed.data

  if (index.keyId !== keyId) {
    throw new RegistryVerifyError('index_invalid', '目录 keyId 与签名密钥不一致')
  }
  if (index.entries.length > MAX_REGISTRY_ENTRIES) {
    throw new RegistryVerifyError('index_invalid', '目录条目数超过上限')
  }

  const seen = new Set<string>()
  for (const entry of index.entries) {
    // Defence in depth: the shared schema already rejects this, the client must not rely on it.
    if (entry.id.startsWith('local-')) {
      throw new RegistryVerifyError('namespace_violation', '官方目录不得注册 local- 前缀渠道')
    }
    if (seen.has(entry.id)) {
      throw new RegistryVerifyError('index_invalid', '目录条目 id 重复')
    }
    seen.add(entry.id)
    if (entry.size > MAX_REGISTRY_DEFINITION_BYTES) {
      throw new RegistryVerifyError('index_invalid', '单条规则体积超过上限')
    }
    if (entry.grant !== undefined) {
      // A grant may never widen a built-in channel, point at a private host or use another method.
      if (!isRegistryGrantAllowed(entry.grant)) {
        throw new RegistryVerifyError('grant_invalid', '目录授权不合法')
      }
      // Defence in depth: the schema checks it too, but a grant must belong to its own entry.
      if (entry.grant.channelId !== entry.id) {
        throw new RegistryVerifyError('grant_invalid', '目录授权与条目 id 不一致')
      }
    }
  }

  return index
}

/* ------------------------------------------------------------------------------------------------
 * Rule body
 * ---------------------------------------------------------------------------------------------- */

/**
 * Verifies one rule body against its signed catalog entry and returns the parsed definition.
 *
 * The body is only accepted when its byte size and SHA-256 match the entry (so the bytes the user
 * confirmed in the install dialog are the bytes that run), when its `id`/`version` match the entry,
 * and when it is authorised:
 *  - a `local_usage_ledger` body must be declared as such by the entry, may not carry a grant and
 *    never reaches the network policy (SPEC 029 §2.2);
 *  - a remote network channel must not be declared local, and a grant channel must ask for exactly
 *    the reviewed endpoint and single secret credential;
 *  - a channel without a grant is only valid when it is built in and still satisfies the host's
 *    hard policy — an unknown dynamic channel has no authority to call anything, so it is rejected
 *    here instead of failing silently at scheduling time.
 */
export function verifyDefinition(
  bytes: Buffer,
  entry: ChannelRegistryEntry
): AnyChannelDefinition {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw new RegistryVerifyError('definition_invalid', '规则内容为空')
  }
  if (bytes.length > MAX_REGISTRY_DEFINITION_BYTES) {
    throw new RegistryVerifyError('definition_too_large', '规则超过 64 KiB 上限')
  }
  if (entry.size !== bytes.length) {
    throw new RegistryVerifyError('digest_mismatch', '规则字节数与目录声明不一致')
  }
  if (sha256Hex(bytes) !== entry.sha256) {
    throw new RegistryVerifyError('digest_mismatch', '规则摘要与目录声明不一致')
  }

  const payload = parseUtf8Json(bytes)
  if (payload === null) {
    throw new RegistryVerifyError('definition_invalid', '规则不是合法 JSON')
  }
  const parsed = anyChannelDefinitionSchema.safeParse(payload)
  if (!parsed.success) {
    throw new RegistryVerifyError('definition_invalid', '规则结构不合法')
  }
  const definition = parsed.data

  if (definition.id.startsWith('local-')) {
    throw new RegistryVerifyError('namespace_violation', '远端规则不得使用 local- 前缀')
  }
  if (definition.id !== entry.id) {
    throw new RegistryVerifyError('definition_mismatch', '规则 id 与目录条目不一致')
  }
  if (definition.version !== entry.version) {
    throw new RegistryVerifyError('definition_mismatch', '规则版本与目录条目不一致')
  }

  if (isLocalUsageLedgerDefinition(definition)) {
    // 本机估算渠道不发起任何请求：目录必须声明同一类型，且不得夹带动态授权。
    if (entry.kind !== 'local_usage_ledger') {
      throw new RegistryVerifyError('definition_mismatch', '本地估算规则缺少目录类型标记')
    }
    if (entry.grant !== undefined) {
      throw new RegistryVerifyError('grant_invalid', '本地估算规则不得声明网络授权')
    }
    return definition
  }

  if (entry.kind !== undefined) {
    throw new RegistryVerifyError('definition_mismatch', '目录类型标记与规则类型不一致')
  }

  if (entry.grant !== undefined) {
    if (!isRegistryGrantAllowed(entry.grant)) {
      throw new RegistryVerifyError('grant_invalid', '目录授权不合法')
    }
    if (entry.grant.channelId !== entry.id) {
      throw new RegistryVerifyError('grant_invalid', '目录授权与条目 id 不一致')
    }
    if (!grantMatchesDefinition(definition, entry.grant)) {
      throw new RegistryVerifyError('definition_mismatch', '规则权限与目录授权不一致')
    }
  } else {
    // 无签名授权的规则只有一种合法形态：内置渠道，且仍然满足宿主硬策略白名单。
    // 未知动态渠道没有任何可发送请求的授权；内置渠道也不能借目录绕过硬策略，两者都必须
    // 在入库前拒绝，而不是等调度时才被判 `policy_denied`。
    const request = definition.requests[0]
    if (!request || validateChannelRequest(definition, request) !== null) {
      throw new RegistryVerifyError('definition_denied', '规则缺少签名授权，或内置渠道违反宿主硬策略')
    }
  }

  return definition
}

/* ------------------------------------------------------------------------------------------------
 * Deterministic grant fingerprint
 * ---------------------------------------------------------------------------------------------- */

/**
 * SPEC 026 §3.2 — SHA-256 over the canonical grant JSON: fixed field order, no whitespace,
 * `url` after `new URL()` normalization, `credentialFields` sorted by key, and never a value.
 *
 * The payload comes from the shared builder so the install check, the hot-swap guard and the
 * rules-repo build script all hash the same string.
 */
export function grantFingerprint(grant: ChannelRegistryGrant): string {
  if (!isRegistryGrantAllowed(grant)) {
    throw new RegistryVerifyError('grant_invalid', '授权不合法，无法计算指纹')
  }
  const payload = channelGrantFingerprintPayload({
    grant,
    credentialFields: grantCredentialFields(grant)
  })
  return createHash('sha256').update(payload, 'utf8').digest('hex')
}

/* ------------------------------------------------------------------------------------------------
 * Semver ordering
 * ---------------------------------------------------------------------------------------------- */

interface ParsedVersion {
  core: [bigint, bigint, bigint]
  prerelease: string[]
}

/** Parses `major.minor.patch[-prerelease][+build]`; build metadata is ignored for ordering. */
function parseVersion(value: string): ParsedVersion | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) return null
  const plus = value.indexOf('+')
  const withoutBuild = plus === -1 ? value : value.slice(0, plus)
  const dash = withoutBuild.indexOf('-')
  const corePart = dash === -1 ? withoutBuild : withoutBuild.slice(0, dash)
  const prereleasePart = dash === -1 ? '' : withoutBuild.slice(dash + 1)

  const pieces = corePart.split('.')
  if (pieces.length < 1 || pieces.length > 3) return null
  const core: bigint[] = []
  for (const piece of pieces) {
    if (!/^(?:0|[1-9]\d*)$/.test(piece)) return null
    core.push(BigInt(piece))
  }
  while (core.length < 3) core.push(0n)

  const prerelease = prereleasePart === '' ? [] : prereleasePart.split('.')
  if (prerelease.some((identifier) => identifier.length === 0)) return null

  return { core: [core[0]!, core[1]!, core[2]!], prerelease }
}

const NUMERIC_IDENTIFIER = /^\d+$/

/** Semver §11: absence of a prerelease ranks higher; numeric ids compare numerically. */
function comparePrerelease(left: string[], right: string[]): number {
  if (left.length === 0 || right.length === 0) {
    if (left.length === right.length) return 0
    return left.length === 0 ? 1 : -1
  }
  const shared = Math.min(left.length, right.length)
  for (let index = 0; index < shared; index += 1) {
    const a = left[index]!
    const b = right[index]!
    const aNumeric = NUMERIC_IDENTIFIER.test(a)
    const bNumeric = NUMERIC_IDENTIFIER.test(b)
    if (aNumeric && bNumeric) {
      const difference = BigInt(a) - BigInt(b)
      if (difference !== 0n) return difference < 0n ? -1 : 1
      continue
    }
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1
    if (a !== b) return a < b ? -1 : 1
  }
  if (left.length === right.length) return 0
  return left.length < right.length ? -1 : 1
}

/**
 * Semver comparison: negative when `a < b`, zero when equal (build metadata ignored), positive when
 * `a > b`. Unparseable input never silently equals a real version: it falls back to a stable
 * lexical order so callers can still make a decision without throwing on untrusted data.
 */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (!left || !right) {
    if (a === b) return 0
    return a < b ? -1 : 1
  }
  for (let index = 0; index < 3; index += 1) {
    const difference = left.core[index]! - right.core[index]!
    if (difference !== 0n) return difference < 0n ? -1 : 1
  }
  return comparePrerelease(left.prerelease, right.prerelease)
}
