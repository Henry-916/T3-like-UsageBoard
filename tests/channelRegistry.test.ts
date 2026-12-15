import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChannelDefinition, ChannelRegistryIcon } from '../src/shared/channelTypes'
import { isLocalUsageLedgerDefinition } from '../src/shared/channelTypes'
import { bundledRegistry, PREINSTALLED_CHANNEL_IDS } from '../src/main/channels/builtinDefinitions'
import { createChannelRegistry } from '../src/main/channels/registry/client'
import { PUBLIC_KEYS } from '../src/main/channels/registry/publicKeys'
import { channelRegistryPaths, channelRegistryPointerChecksum } from '../src/main/channels/registry/store'
import {
  MAX_REGISTRY_ICON_BYTES,
  RegistryVerifyError,
  compareVersions,
  grantFingerprint,
  iconToDataUrl,
  verifyDefinition,
  verifyIcon,
  verifyIndex
} from '../src/main/channels/registry/verify'

/**
 * SPEC 026 §5 — the signed registry, its replay/revocation guarantees, the reviewed dynamic grant
 * and the local ledger import/upgrade matrix.
 *
 * Everything runs offline: the registry base URL points at a loopback origin (SPEC 026 §2.1 is the
 * only place that accepts `http://127.0.0.1:*`), `fetch` is a routing fake over an in-memory remote,
 * and the Ed25519 key material is generated per run and injected through `keys`.
 */

const T0 = Date.parse('2026-05-28T08:00:00.000Z')
const BASE_URL = 'http://127.0.0.1:47811/v1/'
const INSTANCE_ID = 'ch-11111111-1111-1111-1111-111111111111'
/**
 * The packaged snapshot's sequence is the anti-replay floor. Fixtures publish relative to it so a
 * snapshot regeneration can never make a hard-coded low sequence collide with (or fall below) the
 * accepted watermark.
 */
const BASELINE = bundledRegistry.index.sequence

const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const TEST_KEY_ID = 'test-2026-01'
const OTHER_KEY_ID = 'test-2026-02'
const TEST_PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString()
const OTHER_PUBLIC_PEM = generateKeyPairSync('ed25519').publicKey
  .export({ type: 'spki', format: 'pem' })
  .toString()

/** Test key table: the injected test key plus the shipped production keys (the bundled snapshot needs them). */
const KEYS: Readonly<Record<string, string>> = { [TEST_KEY_ID]: TEST_PUBLIC_PEM, ...PUBLIC_KEYS }

type Registry = ReturnType<typeof createChannelRegistry>
type Snapshot = ReturnType<Registry['snapshot']>
type Grant = Parameters<typeof grantFingerprint>[0]
type InstallInput = Parameters<Registry['install']>[0]

const dirs: string[] = []
let clock = T0

/* --------------------------------------------------------------------------------------------
 * Crypto / index / remote helpers
 * ------------------------------------------------------------------------------------------ */

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function signIndex(bytes: Buffer): string {
  return sign(null, bytes, privateKey).toString('base64')
}

interface IndexEntry {
  id: string
  name: string
  version: string
  schemaVersion: 1
  minAppVersion: string
  sha256: string
  size: number
  /** SPEC 029 §2.1 — a signed, network-free usage-ledger body. */
  kind?: 'local_usage_ledger'
  grant?: Grant
  /** SPEC 030 §2.1 — one-line marketplace summary and the plugin's own icon metadata. */
  description?: string
  icon?: ChannelRegistryIcon
}

interface IndexDoc {
  formatVersion: 1
  sequence: number
  keyId: string
  issuedAt: string
  revokedIds: string[]
  entries: IndexEntry[]
}

function makeIndex(options: {
  sequence: number
  entries: IndexEntry[]
  revokedIds?: string[]
  keyId?: string
}): Buffer {
  const doc: IndexDoc = {
    formatVersion: 1,
    sequence: options.sequence,
    keyId: options.keyId ?? TEST_KEY_ID,
    issuedAt: new Date(clock).toISOString(),
    revokedIds: options.revokedIds ?? [],
    entries: options.entries
  }
  return Buffer.from(JSON.stringify(doc), 'utf8')
}

interface PublishedEntry {
  entry: IndexEntry
  bytes: Buffer
  grant?: Grant
}

function buildEntry(
  definition: ChannelDefinition,
  grant?: Grant,
  extras: { description?: string; icon?: ChannelRegistryIcon } = {}
): PublishedEntry {
  const bytes = Buffer.from(JSON.stringify(definition), 'utf8')
  return {
    entry: {
      id: definition.id,
      name: definition.name,
      version: definition.version,
      schemaVersion: 1,
      minAppVersion: '0.8.0',
      sha256: sha256(bytes),
      size: bytes.length,
      ...extras,
      ...(grant ? { grant } : {})
    },
    bytes,
    ...(grant ? { grant } : {})
  }
}

/**
 * SPEC 029 §2.2 — a signed local-ledger entry. `kind: null` publishes a body whose index entry omits
 * the type marker (the mismatch the verifier must reject), `grant` publishes the forbidden pairing.
 */
function buildLocalEntry(
  definition: LocalLedgerDefinition,
  kind: 'local_usage_ledger' | null = 'local_usage_ledger',
  grant?: Grant
): PublishedEntry {
  const bytes = Buffer.from(JSON.stringify(definition), 'utf8')
  return {
    entry: {
      id: definition.id,
      name: definition.name,
      version: definition.version,
      schemaVersion: 1,
      minAppVersion: '0.8.0',
      sha256: sha256(bytes),
      size: bytes.length,
      ...(kind === null ? {} : { kind }),
      ...(grant ? { grant } : {})
    },
    bytes,
    ...(grant ? { grant } : {})
  }
}

interface Remote {
  index: Buffer | null
  signature: string | null
  objects: Map<string, Buffer>
  /** SPEC 030 §2.3 — plugin icons keyed by their signed sha256. */
  icons: Map<string, Buffer>
  /** Entry checksums whose rule download must fail (SPEC 026 §3.1 rule 3). */
  failObjects: Set<string>
  /** Icon checksums whose download must fail (SPEC 030 §2.3: never blocks the check). */
  failIcons: Set<string>
  indexFailure: 'network' | 'http' | null
  requests: string[]
}

function createRemote(): Remote {
  return {
    index: null,
    signature: null,
    objects: new Map(),
    icons: new Map(),
    failObjects: new Set(),
    failIcons: new Set(),
    indexFailure: null,
    requests: []
  }
}

function publishSequence(
  remote: Remote,
  sequence: number,
  entries: PublishedEntry[],
  revokedIds: string[] = []
): { index: Buffer; signature: string } {
  const index = makeIndex({ sequence, entries: entries.map(item => item.entry), revokedIds })
  const signature = signIndex(index)
  remote.index = index
  remote.signature = signature
  for (const item of entries) remote.objects.set(item.entry.sha256, item.bytes)
  return { index, signature }
}

function createFetch(remote: Remote): typeof globalThis.fetch {
  return (async (input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    remote.requests.push(url)
    if (remote.indexFailure === 'network') throw new TypeError('fetch failed')
    const path = new URL(url).pathname
    if (path.endsWith('/index.json')) {
      if (remote.indexFailure === 'http' || !remote.index) return new Response(null, { status: 503 })
      return new Response(new Uint8Array(remote.index), { status: 200 })
    }
    if (path.endsWith('/index.sig')) {
      if (remote.indexFailure === 'http' || !remote.signature) return new Response(null, { status: 503 })
      return new Response(remote.signature, { status: 200 })
    }
    const objectMatch = /\/sha256\/([a-f0-9]{64})\.json$/.exec(path)
    if (objectMatch) {
      const checksum = objectMatch[1]!
      if (remote.failObjects.has(checksum)) return new Response(null, { status: 500 })
      const bytes = remote.objects.get(checksum)
      return bytes ? new Response(new Uint8Array(bytes), { status: 200 }) : new Response(null, { status: 404 })
    }
    // SPEC 030 §2.3 — `v1/icons/<iconSha>.<ext>` static files.
    const iconMatch = /\/icons\/([a-f0-9]{64})\.(png|svg)$/.exec(path)
    if (iconMatch) {
      const checksum = iconMatch[1]!
      if (remote.failIcons.has(checksum)) return new Response(null, { status: 500 })
      const bytes = remote.icons.get(checksum)
      return bytes ? new Response(new Uint8Array(bytes), { status: 200 }) : new Response(null, { status: 404 })
    }
    return new Response(null, { status: 404 })
  }) as typeof globalThis.fetch
}

/* --------------------------------------------------------------------------------------------
 * Definitions under test (valid schemaVersion 1 payloads)
 * ------------------------------------------------------------------------------------------ */

const apiKeyField = { key: 'apiKey', label: 'API Key', secret: true, required: true }

function walletDefinition(
  id: string,
  version: string,
  url: string,
  credentials: ChannelDefinition['credentials'] = [apiKeyField]
): ChannelDefinition {
  return {
    schemaVersion: 1,
    id,
    version,
    name: `${id} wallet`,
    color: '#4D6BFE',
    iconKey: 'generic',
    refreshIntervalSec: 900,
    credentials,
    auth: { type: 'bearer', credentialKey: credentials[0]!.key },
    requests: [{ id: 'balance', method: 'GET', url }],
    mapping: {
      kind: 'wallet_balance',
      requestId: 'balance',
      sourceMode: 'object',
      fixedCurrency: 'CNY',
      totalPath: 'data.total',
      unit: 'major'
    }
  }
}

function grantFor(channelId: string, url = 'https://api.wallet.example.com/v1/balance'): Grant {
  return {
    channelId,
    url,
    method: 'GET',
    authType: 'bearer',
    credentialKey: 'apiKey',
    mappingKind: 'wallet_balance'
  }
}

interface LocalLedgerDefinition {
  schemaVersion: 1
  kind: 'local_usage_ledger'
  id: string
  version: string
  name: string
  color: string
  iconKey: 'generic' | 'opencsg'
  refreshIntervalSec: number
  currency: 'CNY' | 'USD'
  ledger: {
    sourceProvider: 'opencode'
    modelPrefix: string
    rates: Record<string, { inputPerMillion: string; outputPerMillion: string }>
  }
}

function localDefinition(options: {
  id?: string
  version?: string
  name?: string
  rates?: LocalLedgerDefinition['ledger']['rates']
} = {}): LocalLedgerDefinition {
  return {
    schemaVersion: 1,
    kind: 'local_usage_ledger',
    id: options.id ?? 'opencsg',
    version: options.version ?? '1.0.0',
    name: options.name ?? 'OpenCSG 估算',
    color: '#0F6BFF',
    iconKey: 'opencsg',
    refreshIntervalSec: 900,
    currency: 'CNY',
    ledger: {
      sourceProvider: 'opencode',
      modelPrefix: 'opencsg/',
      rates: options.rates ?? {
        'deepseek-v4.1': { inputPerMillion: '1.5000', outputPerMillion: '6.0000' }
      }
    }
  }
}

/* --------------------------------------------------------------------------------------------
 * SPEC 030 §2.2 — plugin icon fixtures (a valid 1x1 PNG and a filter-safe SVG)
 * ------------------------------------------------------------------------------------------ */

const PNG_ICON = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)
const SVG_ICON = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="#4D6BFE"/></svg>',
  'utf8'
)

function iconMeta(bytes: Buffer, mime: ChannelRegistryIcon['mime']): ChannelRegistryIcon {
  return { sha256: sha256(bytes), mime, size: bytes.length }
}

/** Publishes icon bytes at the static path the client must fetch and returns their signed metadata. */
function publishIcon(remote: Remote, bytes: Buffer, mime: ChannelRegistryIcon['mime']): ChannelRegistryIcon {
  const meta = iconMeta(bytes, mime)
  remote.icons.set(meta.sha256, bytes)
  return meta
}

/** The verifier only ever rejects icons as `invalid_icon`, never with a parser/IO error. */
function expectInvalidIcon(bytes: Buffer, meta: ChannelRegistryIcon): void {
  let caught: unknown
  try {
    verifyIcon(bytes, meta)
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(RegistryVerifyError)
  expect((caught as RegistryVerifyError).code).toBe('invalid_icon')
}

/* --------------------------------------------------------------------------------------------
 * Harness helpers
 * ------------------------------------------------------------------------------------------ */

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'usageboard-registry-'))
  dirs.push(dir)
  return dir
}

interface Harness {
  registry: Registry
  changes: () => number
}

function openClient(
  dir: string,
  remote: Remote,
  options: { keys?: Readonly<Record<string, string>>; appVersion?: string } = {}
): Harness {
  let changes = 0
  const registry = createChannelRegistry({
    userData: dir,
    fetch: createFetch(remote),
    appVersion: options.appVersion ?? '0.8.1',
    now: () => clock,
    onChange: () => {
      changes += 1
    },
    keys: options.keys ?? KEYS,
    allowDevRegistry: true
  })
  return { registry, changes: () => changes }
}

/** Awaits a promise and reports its rejection without hiding it from the assertions that follow. */
async function settle(promise: Promise<unknown>): Promise<Error | undefined> {
  try {
    await promise
    return undefined
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
}

async function readState(dir: string): Promise<Record<string, unknown>> {
  const file = join(dir, 'channels-registry', 'state.json')
  return JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
}

async function writeState(dir: string, state: Record<string, unknown>): Promise<void> {
  await writeFile(join(dir, 'channels-registry', 'state.json'), JSON.stringify(state), 'utf8')
}

/**
 * Fail-closed gate for a damaged `state.json`: the restart may refuse to start, but it may never
 * silently boot a partial (or empty) revocation list and keep scheduling dynamic rules. When it
 * does start, every registry-sourced rule must be paused until a trusted directory re-establishes
 * the list.
 */
async function expectRevocationGateFailClosed(registry: Registry, channelIds: readonly string[]): Promise<void> {
  const error = await settle(registry.start())
  if (error !== undefined) {
    // Refusing to start is only fail-closed when it is the state gate that refused.
    expect(error.message).toMatch(/^registry_state_(corrupt|unreadable)$/)
    return
  }
  const snapshot = registry.snapshot()
  for (const id of channelIds) {
    expect(definitionIds(snapshot)).not.toContain(id)
    expect(snapshot.grants[id]).toBeUndefined()
    expect(installedRecordOf(snapshot, id)?.['status']).not.toBe('active')
  }
}

/**
 * `catalog` / `installed` records carry the channel id in one of two shapes (`id` for catalog
 * entries mirroring `ChannelRegistryEntry`, `channelId` for installed records); the id is the only
 * detail this file reads, so both spellings are accepted instead of pinning the naming.
 */
function recordId(record: Record<string, unknown>): string {
  const candidate = record['channelId'] ?? record['id']
  if (typeof candidate !== 'string') {
    throw new Error(`record without a channel id: ${JSON.stringify(record)}`)
  }
  return candidate
}

function idsOf(records: ReadonlyArray<unknown>): string[] {
  return records.map(record => recordId(record as Record<string, unknown>))
}

function definitionsOf(snapshot: Snapshot): Array<Record<string, unknown>> {
  return snapshot.definitions as unknown as Array<Record<string, unknown>>
}

function definitionOf(snapshot: Snapshot, id: string): Record<string, unknown> | undefined {
  return definitionsOf(snapshot).find(record => record['id'] === id)
}

function definitionIds(snapshot: Snapshot): string[] {
  return definitionsOf(snapshot).map(record => String(record['id']))
}

function versionOf(snapshot: Snapshot, id: string): unknown {
  return definitionOf(snapshot, id)?.['version']
}

function installedIds(snapshot: Snapshot): string[] {
  return idsOf(snapshot.installed)
}

function installedRecordOf(snapshot: Snapshot, id: string): Record<string, unknown> | undefined {
  return (snapshot.installed as unknown as Array<Record<string, unknown>>)
    .find(record => record['id'] === id)
}

function installedVersionOf(snapshot: Snapshot, id: string): unknown {
  return installedRecordOf(snapshot, id)?.['version']
}

function catalogIds(snapshot: Snapshot): string[] {
  return idsOf(snapshot.catalog)
}

function installInput(
  published: PublishedEntry,
  expectedGrantFingerprint: string | null = null
): InstallInput {
  return {
    channelId: published.entry.id,
    expectedSha256: published.entry.sha256,
    expectedGrantFingerprint
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(T0)
  clock = T0
  process.env.USAGE_BOARD_CHANNELS_REGISTRY_URL = BASE_URL
})

afterEach(async () => {
  vi.useRealTimers()
  delete process.env.USAGE_BOARD_CHANNELS_REGISTRY_URL
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

/* --------------------------------------------------------------------------------------------
 * SPEC 026 §5.1 — signature verification, tamper rejection, key table, version ordering
 * ------------------------------------------------------------------------------------------ */

describe('signed registry verification', () => {
  it('accepts a fingerprint-over-bytes signature and rejects tampered bytes or an unknown keyId', () => {
    const url = 'https://api.wallet-a.example.com/balance'
    const published = buildEntry(walletDefinition('wallet-a', '1.0.0', url), grantFor('wallet-a', url))
    const indexBytes = makeIndex({ sequence: BASELINE + 1, entries: [published.entry], revokedIds: ['wallet-old'] })
    const signature = signIndex(indexBytes)

    const parsed = verifyIndex(indexBytes, signature, KEYS)
    expect(parsed.formatVersion).toBe(1)
    expect(parsed.sequence).toBe(BASELINE + 1)
    expect(parsed.keyId).toBe(TEST_KEY_ID)
    expect(parsed.revokedIds).toEqual(['wallet-old'])
    expect(parsed.entries.map(entry => entry.id)).toEqual(['wallet-a'])
    expect(parsed.entries[0]!.sha256).toBe(published.entry.sha256)

    // One changed byte inside the signed payload must invalidate the signature.
    const tampered = Buffer.from(indexBytes.toString('utf8').replace('wallet-a', 'wallet-b'), 'utf8')
    expect(() => verifyIndex(tampered, signature, KEYS)).toThrow()
    // A truncated index is not a valid directory either.
    expect(() => verifyIndex(indexBytes.subarray(0, indexBytes.length - 8), signature, KEYS)).toThrow()

    // An unknown keyId is refused even when the signature matches that key's own bytes.
    const unknownKeyBytes = makeIndex({
      sequence: 3,
      entries: [published.entry],
      keyId: 'v9-2099-01'
    })
    expect(() => verifyIndex(unknownKeyBytes, signIndex(unknownKeyBytes), KEYS)).toThrow()

    // A directory signed by a different private key is refused.
    const otherPrivateKey = generateKeyPairSync('ed25519').privateKey
    const foreignSignature = sign(null, indexBytes, otherPrivateKey).toString('base64')
    expect(() => verifyIndex(indexBytes, foreignSignature, KEYS)).toThrow()

    // The shipped key table must carry the published v1 key verbatim (SPEC 026 §2.1).
    const shipped = (PUBLIC_KEYS['v1-2026-12'] ?? '').replace(/\s+/g, '')
    expect(shipped).toBe(
      '-----BEGINPUBLICKEY-----' +
        'MCowBQYDK2VwAyEAfi6pYXtVZ7RhwyCMRBBNnJqhA4CO8DWkIMsbdkVwaD8=' +
        '-----ENDPUBLICKEY-----'
    )

    // Definition bytes are checked against the entry's sha256 and identity.
    const definition = verifyDefinition(published.bytes, published.entry)
    expect(isLocalUsageLedgerDefinition(definition)).toBe(false)
    if (isLocalUsageLedgerDefinition(definition)) throw new Error('expected a network definition')
    expect(definition.id).toBe('wallet-a')
    expect(definition.version).toBe('1.0.0')
    expect(definition.requests[0]!.url).toBe(url)
    expect(() =>
      verifyDefinition(Buffer.from(published.bytes.toString('utf8').replace('wallet-a', 'wallet-z'), 'utf8'), published.entry)
    ).toThrow()
    expect(() => verifyDefinition(published.bytes, { ...published.entry, version: '1.0.1' })).toThrow()

    // Semver ordering is numeric, not lexical; pre-releases sort before the release.
    expect(compareVersions('1.0.0', '1.0.1')).toBeLessThan(0)
    expect(compareVersions('1.0.1', '1.0.0')).toBeGreaterThan(0)
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0)
    expect(compareVersions('1.0.0-beta.2', '1.0.0')).toBeLessThan(0)
    expect(compareVersions('1.0.0', '1.0.0-beta.2')).toBeGreaterThan(0)
    expect(compareVersions('2.0.0', '10.0.0')).toBeLessThan(0)
  })
})

/* --------------------------------------------------------------------------------------------
 * SPEC 026 §5.2 — anti-replay and size limits
 * ------------------------------------------------------------------------------------------ */

describe('directory replay protection', () => {
  it('never lowers the accepted sequence or swaps the accepted digest at the same sequence', async () => {
    const dir = await makeDir()
    const remote = createRemote()
    const harness = openClient(dir, remote)

    const a1 = buildEntry(walletDefinition('wallet-a', '1.0.0', 'https://api.wallet-a.example.com/balance'))
    const acceptedSequence = BASELINE + 4
    publishSequence(remote, acceptedSequence, [a1])
    await harness.registry.check()
    const accepted = await readState(dir)
    expect(accepted.acceptedSequence).toBe(acceptedSequence)
    expect(accepted.acceptedIndexSha256).toBe(sha256(remote.index!))
    expect(accepted.acceptedKeyId).toBe(TEST_KEY_ID)

    // A validly signed but older directory is refused.
    publishSequence(remote, acceptedSequence - 1, [a1])
    await settle(harness.registry.check())
    expect((await readState(dir)).acceptedSequence).toBe(acceptedSequence)
    expect((await readState(dir)).acceptedIndexSha256).toBe(accepted.acceptedIndexSha256)

    // Same sequence, different digest: refused (this is the replay window).
    const a2 = buildEntry(walletDefinition('wallet-a', '1.0.1', 'https://api.wallet-a.example.com/balance'))
    publishSequence(remote, acceptedSequence, [a2])
    await settle(harness.registry.check())
    const afterConflict = await readState(dir)
    expect(afterConflict.acceptedSequence).toBe(acceptedSequence)
    expect(afterConflict.acceptedIndexSha256).toBe(accepted.acceptedIndexSha256)

    // Re-reading the exact accepted bytes is idempotent and does not move the digest.
    publishSequence(remote, acceptedSequence, [a1])
    const replayed = await settle(harness.registry.check())
    expect(replayed).toBeUndefined()
    expect((await readState(dir)).acceptedIndexSha256).toBe(accepted.acceptedIndexSha256)

    // The client still advances on a strictly newer directory afterwards.
    const a3 = buildEntry(walletDefinition('wallet-a', '1.0.2', 'https://api.wallet-a.example.com/balance'))
    publishSequence(remote, acceptedSequence + 1, [a3])
    await harness.registry.check()
    expect((await readState(dir)).acceptedSequence).toBe(acceptedSequence + 1)

    // Duplicate entry ids make the directory structurally invalid.
    const duplicateBytes = makeIndex({
      sequence: acceptedSequence + 2,
      entries: [a3.entry, { ...a3.entry, id: 'wallet-a' }]
    })
    expect(() => verifyIndex(duplicateBytes, signIndex(duplicateBytes), KEYS)).toThrow()
  })

  it('refuses entries over 500, rule bodies over 64 KiB and directories over 1 MiB without moving the watermark', async () => {
    const dir = await makeDir()
    const remote = createRemote()
    const harness = openClient(dir, remote)

    const base = buildEntry(walletDefinition('wallet-base', '1.0.0', 'https://api.wallet-base.example.com/balance'))
    const acceptedSequence = BASELINE + 1
    publishSequence(remote, acceptedSequence, [base])
    await harness.registry.check()
    const accepted = await readState(dir)
    expect(accepted.acceptedSequence).toBe(acceptedSequence)
    const okStatus = harness.registry.snapshot().registry
    expect(okStatus.status).toBe('ok')
    expect(okStatus.lastCheckedAt).toBe(new Date(T0).toISOString())
    expect(okStatus.lastError).toBeNull()

    // 501 entries exceed the hard entry limit.
    const many = Array.from({ length: 501 }, (_, index) =>
      buildEntry(walletDefinition(`wallet-many-${index}`, '1.0.0', `https://api.wallet.example.com/${index}`))
    )
    const manyIndex = publishSequence(remote, acceptedSequence + 1, many)
    expect(() => verifyIndex(manyIndex.index, manyIndex.signature, KEYS)).toThrow()
    await settle(harness.registry.check())
    expect((await readState(dir)).acceptedSequence).toBe(acceptedSequence)
    expect(harness.registry.snapshot().registry.status).toBe('error')
    expect(harness.registry.snapshot().registry.lastError).toBeTruthy()

    // A rule body advertised above 64 KiB is refused before it is trusted.
    const oversizedEntry = { ...base.entry, size: 65_537 }
    publishSequence(remote, acceptedSequence + 2, [{ ...base, entry: oversizedEntry }])
    await settle(harness.registry.check())
    expect((await readState(dir)).acceptedSequence).toBe(acceptedSequence)

    // The same cap holds for the body itself, even if a hand-built entry advertises the larger size.
    const oversizedBody = buildEntry(walletDefinition('wallet-body', '1.0.0', 'https://api.wallet-base.example.com/balance'))
    const paddedDefinition = walletDefinition(
      'wallet-body',
      '1.0.0',
      'https://api.wallet-base.example.com/balance'
    )
    paddedDefinition.setupGuide = {
      title: 'Usage',
      note: 'n'.repeat(2000),
      steps: Array.from({ length: 20 }, () => 's'.repeat(2000)),
      links: Array.from({ length: 4 }, (_, index) => ({
        label: `link ${index}`,
        url: `https://console.example.com/${'c'.repeat(2000)}`
      })),
      copyableText: 'c'.repeat(8000),
      aiPromptText: 'p'.repeat(8000)
    }
    const padded = buildEntry(paddedDefinition)
    expect(padded.bytes.length).toBeGreaterThan(64 * 1024)
    expect(() => verifyDefinition(padded.bytes, { ...padded.entry, size: padded.bytes.length })).toThrow()
    expect(oversizedBody.bytes.length).toBeLessThan(64 * 1024)

    // A directory over 1 MiB is refused by the download cap, not by its entry count (500 entries).
    // Long reviewed grant URLs are what make the index itself huge: definition bodies are not in it.
    const huge = Array.from({ length: 500 }, (_, index) => {
      const id = `wallet-huge-${index}`
      const url = `https://api.wallet.example.com/${'a'.repeat(1960)}-${index}`
      return buildEntry(walletDefinition(id, '1.0.0', url), grantFor(id, url))
    })
    const hugeIndex = publishSequence(remote, acceptedSequence + 3, huge)
    expect(hugeIndex.index.length).toBeGreaterThan(1024 * 1024)
    expect(() => verifyIndex(hugeIndex.index, hugeIndex.signature, KEYS)).toThrow()
    await settle(harness.registry.check())
    expect((await readState(dir)).acceptedSequence).toBe(acceptedSequence)
    expect((await readState(dir)).acceptedIndexSha256).toBe(accepted.acceptedIndexSha256)
  })
})

/* --------------------------------------------------------------------------------------------
 * SPEC 026 §5.3 — interrupted immutable write
 * ------------------------------------------------------------------------------------------ */

describe('atomic directory snapshot', () => {
  it('keeps the committed watermark and revocation list when a later write is interrupted', async () => {
    const dir = await makeDir()
    const remote = createRemote()
    const harness = openClient(dir, remote)

    const xUrl = 'https://api.wallet-x.example.com/balance'
    const yUrl = 'https://api.wallet-y.example.com/balance'
    const x = buildEntry(walletDefinition('wallet-x', '1.0.0', xUrl), grantFor('wallet-x', xUrl))
    const yGrant = grantFor('wallet-y', yUrl)
    const y1 = buildEntry(walletDefinition('wallet-y', '1.0.0', yUrl), yGrant)
    const firstSequence = BASELINE + 1
    publishSequence(remote, firstSequence, [x, y1])
    await harness.registry.check()
    await harness.registry.install(installInput(y1, grantFingerprint(yGrant)))
    expect(versionOf(harness.registry.snapshot(), 'wallet-y')).toBe('1.0.0')

    const y2 = buildEntry(walletDefinition('wallet-y', '1.1.0', yUrl), yGrant)
    publishSequence(remote, firstSequence + 1, [x, y2], ['wallet-x'])
    await harness.registry.check()
    const committed = await readState(dir)
    expect(committed.acceptedSequence).toBe(firstSequence + 1)
    expect(committed.revokedIds).toContain('wallet-x')
    expect(versionOf(harness.registry.snapshot(), 'wallet-y')).toBe('1.1.0')

    // Crash in the middle of a third publish: the immutable index and a truncated signature are on
    // disk, a temp state file is half written, but `state.json` was never switched.
    const pendingSequence = firstSequence + 2
    const pending = makeIndex({ sequence: pendingSequence, entries: [y2.entry], revokedIds: ['wallet-y'] })
    await mkdir(join(dir, 'channels-registry', 'indexes'), { recursive: true })
    await writeFile(join(dir, 'channels-registry', 'indexes', `${sha256(pending)}.json`), pending)
    await writeFile(join(dir, 'channels-registry', 'indexes', `${sha256(pending)}.sig`), 'tru')
    await writeFile(join(dir, 'channels-registry', 'state.json.tmp'), `{"acceptedSequence":${pendingSequence}`)
    remote.indexFailure = 'network'

    const restarted = openClient(dir, remote)
    await restarted.registry.start()
    const after = await readState(dir)
    expect(after.acceptedSequence).toBe(firstSequence + 1)
    expect(after.acceptedIndexSha256).toBe(committed.acceptedIndexSha256)
    expect(after.revokedIds).toEqual(['wallet-x'])

    const snapshot = restarted.registry.snapshot()
    expect(definitionIds(snapshot)).not.toContain('wallet-x')
    expect(versionOf(snapshot, 'wallet-y')).toBe('1.1.0')
    expect(installedIds(snapshot)).toContain('wallet-y')
  })
})

/* --------------------------------------------------------------------------------------------
 * SPEC 026 §5.4 — revocation decoupled from rule downloads
 * ------------------------------------------------------------------------------------------ */

describe('revocation vs. partial download failure', () => {
  it('applies a new revocation immediately even when another rule fails to download', async () => {
    const dir = await makeDir()
    const remote = createRemote()
    const harness = openClient(dir, remote)

    const aUrl = 'https://api.wallet-a.example.com/balance'
    const bUrl = 'https://api.wallet-b.example.com/balance'
    const aGrant = grantFor('wallet-a', aUrl)
    const bGrant = grantFor('wallet-b', bUrl)
    const a = buildEntry(walletDefinition('wallet-a', '1.0.0', aUrl), aGrant)
    const b = buildEntry(walletDefinition('wallet-b', '1.0.0', bUrl), bGrant)
    const firstSequence = BASELINE + 1
    publishSequence(remote, firstSequence, [a, b])
    await harness.registry.check()
    await harness.registry.install(installInput(a, grantFingerprint(aGrant)))
    await harness.registry.install(installInput(b, grantFingerprint(bGrant)))
    expect(installedIds(harness.registry.snapshot()).sort())
      .toEqual([...bundledIds(), 'wallet-a', 'wallet-b'].sort())

    const b2 = buildEntry(walletDefinition('wallet-b', '1.1.0', bUrl), bGrant)
    publishSequence(remote, firstSequence + 1, [a, b2], ['wallet-a'])
    remote.failObjects.add(b2.entry.sha256)

    // The check may surface the partial failure; the revocation must have landed either way.
    await settle(harness.registry.check())

    const state = await readState(dir)
    expect(state.acceptedSequence).toBe(firstSequence + 1)
    expect(state.revokedIds).toContain('wallet-a')

    const snapshot = harness.registry.snapshot()
    expect(definitionIds(snapshot)).not.toContain('wallet-a')
    expect(installedIds(snapshot)).toContain('wallet-b')
    // The failed update keeps the previous version instead of dropping the channel.
    expect(versionOf(snapshot, 'wallet-b')).toBe('1.0.0')
    expect(installedIds(snapshot)).toContain('wallet-a')
  })
})

/* --------------------------------------------------------------------------------------------
 * SPEC 026 §5.5 — dynamic grant boundary, fingerprint and pinning
 * ------------------------------------------------------------------------------------------ */

describe('reviewed dynamic grant', () => {
  it('fingerprints a grant deterministically', () => {
    const grant = grantFor('wallet-ok')
    const expected = sha256(JSON.stringify({
      channelId: 'wallet-ok',
      url: 'https://api.wallet.example.com/v1/balance',
      method: 'GET',
      authType: 'bearer',
      mappingKind: 'wallet_balance',
      credentialFields: [{ key: 'apiKey', secret: true }]
    }))

    expect(grantFingerprint(grant)).toBe(expected)
    expect(grantFingerprint(grant)).toMatch(/^[a-f0-9]{64}$/)

    // Field insertion order must not matter; the canonical object has a fixed field order.
    const reordered = {
      mappingKind: grant.mappingKind,
      credentialKey: grant.credentialKey,
      authType: grant.authType,
      url: grant.url,
      method: grant.method,
      channelId: grant.channelId
    } as Grant
    expect(grantFingerprint(reordered)).toBe(expected)

    // A different credential key is a different permission grant.
    expect(grantFingerprint({ ...grant, credentialKey: 'token' })).not.toBe(expected)
  })

  it('installs a reviewed https target and refuses unsafe URLs and extra credentials', { timeout: 15_000 }, async () => {
    const dir = await makeDir()
    const remote = createRemote()
    const harness = openClient(dir, remote)
    let sequence = BASELINE + 1

    const unsafe: Array<{
      channelId: string
      url: string
      credentials?: ChannelDefinition['credentials']
      /** `false` when only the rule body is unsafe and the grant itself is legal. */
      grantRejected?: boolean
    }> = [
      { channelId: 'wallet-http', url: 'http://api.wallet.example.com/v1/balance' },
      { channelId: 'wallet-loopback', url: 'https://localhost/v1/balance' },
      { channelId: 'wallet-ipv4', url: 'https://127.0.0.1/v1/balance' },
      { channelId: 'wallet-ipv6', url: 'https://[::1]/v1/balance' },
      { channelId: 'wallet-port', url: 'https://api.wallet.example.com:8443/v1/balance' },
      { channelId: 'wallet-query', url: 'https://api.wallet.example.com/v1/balance?account=1' },
      { channelId: 'wallet-userinfo', url: 'https://user:pass@api.wallet.example.com/v1/balance' },
      { channelId: 'wallet-internal', url: 'https://api.internal/v1/balance' },
      // A rooted (absolute) DNS name addresses the same host but is a different string to review.
      { channelId: 'wallet-dns-dot', url: 'https://api.wallet.example.com./v1/balance' },
      // `new URL()` drops an empty query/fragment from `search`/`hash`, so the raw marker is the gate.
      { channelId: 'wallet-empty-query', url: 'https://api.wallet.example.com/v1/balance?' },
      { channelId: 'wallet-empty-fragment', url: 'https://api.wallet.example.com/v1/balance#' },
      {
        channelId: 'wallet-multi',
        url: 'https://api.wallet.example.com/v1/balance',
        credentials: [apiKeyField, { key: 'accountId', label: 'Account', secret: false, required: true }],
        grantRejected: false
      }
    ]

    const unsafeFingerprint = '0'.repeat(64)

    for (const scenario of unsafe) {
      const grant = grantFor(scenario.channelId, scenario.url)
      // An unsafe grant can never be fingerprinted, let alone confirmed.
      if (scenario.grantRejected !== false) expect(() => grantFingerprint(grant)).toThrow()
      const published = buildEntry(
        walletDefinition(scenario.channelId, '1.0.0', scenario.url, scenario.credentials),
        grant
      )
      publishSequence(remote, sequence, [published])
      sequence += 1
      await settle(harness.registry.check())
      const fingerprint = scenario.grantRejected === false ? grantFingerprint(grant) : unsafeFingerprint
      await expect(harness.registry.install(installInput(published, fingerprint))).rejects.toThrow()
      expect(definitionIds(harness.registry.snapshot())).not.toContain(scenario.channelId)
      expect(installedIds(harness.registry.snapshot())).not.toContain(scenario.channelId)
    }

    // A reviewed https target on an allowed host is installable and appears in the catalog first.
    const url = 'https://api.wallet.example.com/v1/balance'
    const grant = grantFor('wallet-ok', url)
    const published = buildEntry(walletDefinition('wallet-ok', '1.0.0', url), grant)
    publishSequence(remote, sequence, [published])
    sequence += 1
    await harness.registry.check()
    expect(catalogIds(harness.registry.snapshot())).toContain('wallet-ok')
    expect(definitionIds(harness.registry.snapshot())).not.toContain('wallet-ok')

    await harness.registry.install(installInput(published, grantFingerprint(grant)))
    const snapshot = harness.registry.snapshot()
    expect(definitionIds(snapshot)).toContain('wallet-ok')
    expect(snapshot.grants['wallet-ok']).toEqual(expect.objectContaining({
      channelId: 'wallet-ok',
      url,
      method: 'GET',
      authType: 'bearer',
      credentialKey: 'apiKey',
      mappingKind: 'wallet_balance'
    }))
    const installed = installedRecordOf(snapshot, 'wallet-ok')!
    expect(installed['source']).toBe('registry')
    expect(installed['status']).toBe('active')
    expect(installed['sha256']).toBe(published.entry.sha256)
    expect(installed['grantFingerprint']).toBe(grantFingerprint(grant))
    expect(harness.changes()).toBeGreaterThan(0)

    // Hot update moving the same channel to a different target must not swap the pinned grant.
    const movedUrl = 'https://api.wallet-moved.example.com/v1/balance'
    const movedGrant = grantFor('wallet-ok', movedUrl)
    const moved = buildEntry(walletDefinition('wallet-ok', '1.1.0', movedUrl), movedGrant)
    publishSequence(remote, sequence, [moved])
    await settle(harness.registry.check())

    const pinned = harness.registry.snapshot()
    expect(versionOf(pinned, 'wallet-ok')).toBe('1.0.0')
    expect(pinned.grants['wallet-ok']).toEqual(expect.objectContaining({ url }))
    expect(definitionOf(pinned, 'wallet-ok')!['requests']).toEqual([
      { id: 'balance', method: 'GET', url }
    ])
  })
})

/* --------------------------------------------------------------------------------------------
 * SPEC 026 §5.6 — install confirmation race
 * ------------------------------------------------------------------------------------------ */

describe('install confirmation race', () => {
  it('returns registry_entry_changed when the directory moved between the dialog and the install', async () => {
    const dir = await makeDir()
    const remote = createRemote()
    const harness = openClient(dir, remote)

    const url = 'https://api.wallet.example.com/v1/balance'
    const grant = grantFor('wallet-race', url)
    const v1 = buildEntry(walletDefinition('wallet-race', '1.0.0', url), grant)
    const firstSequence = BASELINE + 3
    publishSequence(remote, firstSequence, [v1])
    await harness.registry.check()
    const staleConfirmation = installInput(v1, grantFingerprint(grant))

    const v2 = buildEntry(walletDefinition('wallet-race', '1.1.0', url), grant)
    publishSequence(remote, firstSequence + 1, [v2])
    await harness.registry.check()

    await expect(harness.registry.install(staleConfirmation)).rejects.toThrow('registry_entry_changed')
    expect(installedIds(harness.registry.snapshot())).not.toContain('wallet-race')
    expect(definitionIds(harness.registry.snapshot())).not.toContain('wallet-race')

    // Refreshing the dialog and confirming the new digest installs the new version.
    await harness.registry.install(installInput(v2, grantFingerprint(grant)))
    expect(versionOf(harness.registry.snapshot(), 'wallet-race')).toBe('1.1.0')

    // A changed permission fingerprint also forces a new confirmation at the next version.
    const movedUrl = 'https://api.wallet-race.example.com/v1/balance'
    const movedGrant = grantFor('wallet-race', movedUrl)
    const v3 = buildEntry(walletDefinition('wallet-race', '1.2.0', movedUrl), movedGrant)
    publishSequence(remote, firstSequence + 2, [v3])
    await harness.registry.check()
    await expect(harness.registry.install(installInput(v3, grantFingerprint(grant)))).rejects.toThrow('registry_entry_changed')
    expect(versionOf(harness.registry.snapshot(), 'wallet-race')).toBe('1.1.0')
  })
})

/* --------------------------------------------------------------------------------------------
 * SPEC 026 §3.2 / §5.6 — install may only move forward: a directory that lists an older version or
 * moves the grant can never downgrade the installed rule or swap the pinned permission, even when
 * the dialog passes the catalog's current sha256 and fingerprint.
 * ------------------------------------------------------------------------------------------ */

describe('install cannot downgrade or repin', () => {
  it('keeps the installed v2 rule and its pinned grant when a newer directory lists v1', async () => {
    const dir = await makeDir()
    const remote = createRemote()
    const harness = openClient(dir, remote)

    const url = 'https://api.wallet-pinned.example.com/v1/balance'
    const grant = grantFor('wallet-pinned', url)
    const pinnedFingerprint = grantFingerprint(grant)
    const v2 = buildEntry(walletDefinition('wallet-pinned', '2.0.0', url), grant)
    // Start above the packaged baseline sequence: the shipped snapshot's watermark is the floor.
    let sequence = BASELINE + 1
    publishSequence(remote, sequence, [v2])
    sequence += 1
    await harness.registry.check()
    await harness.registry.install(installInput(v2, pinnedFingerprint))
    expect(versionOf(harness.registry.snapshot(), 'wallet-pinned')).toBe('2.0.0')

    // A higher sequence may still carry only the older 1.0.0 body; the watermark advances, the
    // installed rule does not move backwards.
    const v1 = buildEntry(walletDefinition('wallet-pinned', '1.0.0', url), grant)
    publishSequence(remote, sequence, [v1])
    sequence += 1
    await harness.registry.check()
    expect(versionOf(harness.registry.snapshot(), 'wallet-pinned')).toBe('2.0.0')
    expect(catalogRecordOf(harness.registry.snapshot(), 'wallet-pinned')?.['version']).toBe('1.0.0')

    // Confirming the catalog's current v1 sha and the pinned fingerprint is not consent to downgrade.
    await settle(harness.registry.install(installInput(v1, pinnedFingerprint)))

    let snapshot = harness.registry.snapshot()
    expect(versionOf(snapshot, 'wallet-pinned')).toBe('2.0.0')
    let record = installedRecordOf(snapshot, 'wallet-pinned')!
    expect(record['version']).toBe('2.0.0')
    expect(record['sha256']).toBe(v2.entry.sha256)
    expect(record['grantFingerprint']).toBe(pinnedFingerprint)
    expect(snapshot.grants['wallet-pinned']).toEqual(expect.objectContaining({ url }))

    // A v1 entry that also moves the target must not repin the grant, even with its own fingerprint
    // (what a refreshed dialog would pass).
    const movedUrl = 'https://api.wallet-pinned-moved.example.com/v1/balance'
    const movedGrant = grantFor('wallet-pinned', movedUrl)
    const movedV1 = buildEntry(walletDefinition('wallet-pinned', '1.0.0', movedUrl), movedGrant)
    publishSequence(remote, sequence, [movedV1])
    await harness.registry.check()
    await settle(harness.registry.install(installInput(movedV1, grantFingerprint(movedGrant))))

    snapshot = harness.registry.snapshot()
    expect(versionOf(snapshot, 'wallet-pinned')).toBe('2.0.0')
    record = installedRecordOf(snapshot, 'wallet-pinned')!
    expect(record['version']).toBe('2.0.0')
    expect(record['sha256']).toBe(v2.entry.sha256)
    expect(record['grantFingerprint']).toBe(pinnedFingerprint)
    expect(snapshot.grants['wallet-pinned']).toEqual(expect.objectContaining({ url }))
    expect(definitionOf(snapshot, 'wallet-pinned')!['requests']).toEqual([
      { id: 'balance', method: 'GET', url }
    ])

    // A higher version that moves the permission target is not an implicit repin either: the hot
    // update is refused, and confirming the catalog's newest sha256 + moved fingerprint must still
    // keep the old pin.
    sequence += 1
    const v3Url = 'https://api.wallet-pinned-v3.example.com/v1/balance'
    const v3Grant = grantFor('wallet-pinned', v3Url)
    const v3 = buildEntry(walletDefinition('wallet-pinned', '3.0.0', v3Url), v3Grant)
    publishSequence(remote, sequence, [v3])
    await harness.registry.check()

    snapshot = harness.registry.snapshot()
    expect(versionOf(snapshot, 'wallet-pinned')).toBe('2.0.0')
    expect(catalogRecordOf(snapshot, 'wallet-pinned')?.['version']).toBe('3.0.0')
    expect(catalogRecordOf(snapshot, 'wallet-pinned')?.['grantFingerprint']).toBe(grantFingerprint(v3Grant))

    await settle(harness.registry.install(installInput(v3, grantFingerprint(v3Grant))))
    snapshot = harness.registry.snapshot()
    expect(versionOf(snapshot, 'wallet-pinned')).toBe('2.0.0')
    record = installedRecordOf(snapshot, 'wallet-pinned')!
    expect(record['version']).toBe('2.0.0')
    expect(record['sha256']).toBe(v2.entry.sha256)
    expect(record['grantFingerprint']).toBe(pinnedFingerprint)
    expect(snapshot.grants['wallet-pinned']).toEqual(expect.objectContaining({ url }))
    expect(definitionOf(snapshot, 'wallet-pinned')!['requests']).toEqual([
      { id: 'balance', method: 'GET', url }
    ])

    // The pinned v2 rule also survives an offline restart: its signed evidence index stays valid.
    remote.indexFailure = 'network'
    const restarted = openClient(dir, remote)
    await restarted.registry.start()
    expect(versionOf(restarted.registry.snapshot(), 'wallet-pinned')).toBe('2.0.0')
    expect(installedRecordOf(restarted.registry.snapshot(), 'wallet-pinned')?.['grantFingerprint'])
      .toBe(pinnedFingerprint)
  })
})

/* --------------------------------------------------------------------------------------------
 * SPEC 026 §5.7 — revocation stops scheduling; key removal resets the watermark
 * ------------------------------------------------------------------------------------------ */

describe('revocation and account preservation', () => {
  it('keeps a revoked channel out of the report and out of any restart while preserving account material', async () => {
    const dir = await makeDir()
    const remote = createRemote()
    const harness = openClient(dir, remote)

    const url = 'https://api.wallet-live.example.com/v1/balance'
    const grant = grantFor('wallet-live', url)
    const live = buildEntry(walletDefinition('wallet-live', '1.0.0', url), grant)
    const firstSequence = BASELINE + 1
    publishSequence(remote, firstSequence, [live])
    await harness.registry.check()
    await harness.registry.install(installInput(live, grantFingerprint(grant)))
    expect(definitionIds(harness.registry.snapshot())).toContain('wallet-live')

    // Account state that the registry must never touch (SPEC 026 §3.4.3).
    const credentialDir = join(dir, 'channels', INSTANCE_ID)
    await mkdir(credentialDir, { recursive: true })
    const credentialFile = join(credentialDir, 'credentials.enc')
    await writeFile(credentialFile, 'ciphertext-bytes', 'utf8')
    const configFile = join(dir, 'channels-config.json')
    const configBody = JSON.stringify({ version: 1, instances: [{ id: INSTANCE_ID, channelId: 'wallet-live' }] })
    await writeFile(configFile, configBody, 'utf8')
    const cacheFile = join(dir, 'channels-cache.json')
    const cacheBody = JSON.stringify({ version: 1, readings: [{ channelId: 'wallet-live', totalCents: '1000' }] })
    await writeFile(cacheFile, cacheBody, 'utf8')

    publishSequence(remote, firstSequence + 1, [live], ['wallet-live'])
    await harness.registry.check()

    const revoked = harness.registry.snapshot()
    expect(definitionIds(revoked)).not.toContain('wallet-live')
    expect((await readState(dir)).revokedIds).toContain('wallet-live')
    expect(installedRecordOf(revoked, 'wallet-live')?.['status']).toBe('revoked')

    // A revoked channel cannot be reinstalled from the same catalog.
    await expect(harness.registry.install(installInput(live, grantFingerprint(grant)))).rejects.toThrow()

    // Offline restart: no cache or bundled snapshot may resurrect it.
    remote.indexFailure = 'network'
    const restarted = openClient(dir, remote)
    await restarted.registry.start()
    expect(definitionIds(restarted.registry.snapshot())).not.toContain('wallet-live')
    expect((await readState(dir)).revokedIds).toContain('wallet-live')

    expect(await readFile(credentialFile, 'utf8')).toBe('ciphertext-bytes')
    expect(await readFile(configFile, 'utf8')).toBe(configBody)
    expect(await readFile(cacheFile, 'utf8')).toBe(cacheBody)
  })

  it('resets the directory pointer when the accepted signing key was removed from the app', async () => {
    const dir = await makeDir()
    const remote = createRemote()
    const harness = openClient(dir, remote)

    const url = 'https://api.wallet-dynamic.example.com/v1/balance'
    const grant = grantFor('wallet-dynamic', url)
    const dynamic = buildEntry(walletDefinition('wallet-dynamic', '1.0.0', url), grant)
    publishSequence(remote, BASELINE + 1, [dynamic])
    await harness.registry.check()
    await harness.registry.install(installInput(dynamic, grantFingerprint(grant)))
    expect(definitionIds(harness.registry.snapshot())).toContain('wallet-dynamic')

    const credentialDir = join(dir, 'channels', INSTANCE_ID)
    await mkdir(credentialDir, { recursive: true })
    const credentialFile = join(credentialDir, 'credentials.enc')
    await writeFile(credentialFile, 'must-survive', 'utf8')

    // Emergency release: the accepted keyId is gone from the shipped key table.
    remote.indexFailure = 'network'
    const emergency = openClient(dir, remote, {
      keys: { [OTHER_KEY_ID]: OTHER_PUBLIC_PEM, ...PUBLIC_KEYS }
    })
    await emergency.registry.start()

    const reset = await readState(dir)
    expect(reset.acceptedSequence).toBe(bundledRegistry.index.sequence)
    expect(reset.acceptedIndexSha256).toBe(sha256(bundledRegistry.indexBytes))
    expect(reset.acceptedKeyId).toBe(bundledRegistry.index.keyId)

    // The dynamic channel cannot be re-verified, so it is paused and not scheduled.
    expect(definitionIds(emergency.registry.snapshot())).not.toContain('wallet-dynamic')
    expect(await readFile(credentialFile, 'utf8')).toBe('must-survive')

    // The old directory (signed by the removed key) is still refused after the reset.
    remote.indexFailure = null
    await settle(emergency.registry.check())
    const afterRefusal = await readState(dir)
    expect(afterRefusal.acceptedSequence).toBe(bundledRegistry.index.sequence)
    expect(afterRefusal.acceptedIndexSha256).toBe(sha256(bundledRegistry.indexBytes))
    expect(definitionIds(emergency.registry.snapshot())).not.toContain('wallet-dynamic')
  })
})

/* --------------------------------------------------------------------------------------------
 * SPEC 026 §5.8 — offline bundled snapshot and corrupted rule fallback
 * ------------------------------------------------------------------------------------------ */

describe('bundled snapshot and corruption fallback', () => {
  it('serves the bundled snapshot offline and falls back to it without rolling back revocation or the watermark', async () => {
    const dir = await makeDir()
    const remote = createRemote()
    const harness = openClient(dir, remote)
    remote.indexFailure = 'network'

    // SPEC 026 §6 Done: the bundled snapshot must verify against the shipped key table.
    expect(verifyIndex(bundledRegistry.indexBytes, bundledRegistry.signature, PUBLIC_KEYS)).toEqual(
      bundledRegistry.index
    )
    for (const [checksum, bytes] of Object.entries(bundledRegistry.objects)) {
      expect(sha256(bytes)).toBe(checksum)
    }
    expect(bundledRegistry.index.entries.length).toBeGreaterThanOrEqual(2)

    await expect(harness.registry.start()).resolves.toBeUndefined()
    const offline = harness.registry.snapshot()
    for (const entry of bundledRegistry.index.entries) {
      if (bundledRegistry.objects[entry.sha256] === undefined) continue
      expect(definitionIds(offline)).toContain(entry.id)
      expect(versionOf(offline, entry.id)).toBe(entry.version)
    }

    // Hot-update a bundled channel with a rule body that still satisfies its host policy, then
    // corrupt the stored body. Bumping the shipped definition keeps the DeepSeek policy intact.
    const target = bundledRegistry.index.entries.find(entry => entry.id === 'deepseek') ??
      bundledRegistry.index.entries[0]!
    const revokedBundled = bundledRegistry.index.entries.find(
      entry => entry.id !== target.id && bundledRegistry.objects[entry.sha256] !== undefined
    )!
    const targetDefinition = JSON.parse(
      bundledRegistry.objects[target.sha256]!.toString('utf8')
    ) as ChannelDefinition
    const upgraded = buildEntry({ ...targetDefinition, version: '1.0.1' })
    publishSequence(remote, BASELINE + 1, [upgraded], [revokedBundled.id])
    remote.indexFailure = null
    await harness.registry.check()
    expect(versionOf(harness.registry.snapshot(), target.id)).toBe('1.0.1')
    expect(definitionIds(harness.registry.snapshot())).not.toContain(revokedBundled.id)

    const storedObject = join(dir, 'channels-registry', 'objects', `${upgraded.entry.sha256}.json`)
    await writeFile(storedObject, '{"schemaVersion":1,"id":', 'utf8')
    remote.indexFailure = 'network'

    const restarted = openClient(dir, remote)
    await restarted.registry.start()
    const snapshot = restarted.registry.snapshot()

    // The broken rule falls back to the exact bundled body, not to nothing.
    expect(versionOf(snapshot, target.id)).toBe(target.version)
    const fallback = definitionOf(snapshot, target.id)!
    expect(fallback).toEqual(targetDefinition)
    // Revocation and the anti-replay watermark never roll back with it.
    expect(definitionIds(snapshot)).not.toContain(revokedBundled.id)
    const state = await readState(dir)
    expect(state.acceptedSequence).toBe(bundledRegistry.index.sequence + 1)
    expect(state.revokedIds).toContain(revokedBundled.id)
  })
})

/* --------------------------------------------------------------------------------------------
 * SPEC 026 §5.9 / SPEC 029 §2.2 — official vs. local namespace isolation
 * ------------------------------------------------------------------------------------------ */

describe('namespace isolation', () => {
  it('never lets the official directory ship a local- channel', async () => {
    const dir = await makeDir()
    const remote = createRemote()
    const harness = openClient(dir, remote)

    const forgedLocal = buildEntry(
      walletDefinition('local-opencsg', '1.0.0', 'https://api.local.example.com/balance')
    )
    const forgedBytes = makeIndex({
      sequence: BASELINE + 1,
      entries: [forgedLocal.entry],
      revokedIds: []
    })
    expect(() => verifyIndex(forgedBytes, signIndex(forgedBytes), KEYS)).toThrow()

    publishSequence(remote, BASELINE + 1, [forgedLocal])
    await settle(harness.registry.check())
    expect(installedIds(harness.registry.snapshot())).not.toContain('local-opencsg')
    expect(definitionIds(harness.registry.snapshot())).not.toContain('local-opencsg')

    // SPEC 029 §2.2 — `opencsg` is the rule library's own id and is signed like any other rule.
    const ledger = buildLocalEntry(localDefinition({ id: 'opencsg' }))
    expect(verifyDefinition(ledger.bytes, ledger.entry).id).toBe('opencsg')
  })
})

/* --------------------------------------------------------------------------------------------
 * SPEC 029 §2.2 — a local ledger distributed by the signed rule library
 * ------------------------------------------------------------------------------------------ */

describe('registry-distributed local ledger', () => {
  it('verifies, installs and auto-updates a local_usage_ledger entry that carries no grant', async () => {
    const dir = await makeDir()
    const remote = createRemote()
    const harness = openClient(dir, remote)

    // SPEC 030 §2.2 — sequence 4 already lists `opencsg` 1.0.0 as a catalog-only row, so the
    // fixture publishes above it; the signed directory must win the same-version catalog slot.
    const v1 = buildLocalEntry(localDefinition({ version: '1.1.0' }))
    const definition = verifyDefinition(v1.bytes, v1.entry)
    expect(isLocalUsageLedgerDefinition(definition)).toBe(true)
    expect(definition.id).toBe('opencsg')

    publishSequence(remote, BASELINE + 1, [v1])
    await harness.registry.check()
    await harness.registry.install({
      channelId: 'opencsg',
      expectedSha256: v1.entry.sha256,
      expectedGrantFingerprint: null
    })

    const installed = harness.registry.snapshot()
    expect(installedIds(installed)).toContain('opencsg')
    expect(definitionIds(installed)).toContain('opencsg')
    expect(definitionOf(installed, 'opencsg')?.['kind']).toBe('local_usage_ledger')
    expect(installedRecordOf(installed, 'opencsg')).toMatchObject({
      source: 'registry',
      status: 'active',
      version: '1.1.0',
      grantFingerprint: null
    })
    // A network-free ledger never surfaces a dynamic grant.
    expect(installed.grants['opencsg']).toBeUndefined()

    // A newer signed price table replaces the installed body on the next check.
    const v2 = buildLocalEntry(localDefinition({ version: '1.2.0', name: 'OpenCSG 估算 v1.2' }))
    publishSequence(remote, BASELINE + 2, [v2])
    await harness.registry.check()
    const updated = harness.registry.snapshot()
    expect(installedVersionOf(updated, 'opencsg')).toBe('1.2.0')
    expect(versionOf(updated, 'opencsg')).toBe('1.2.0')
    expect(installedRecordOf(updated, 'opencsg')?.['grantFingerprint']).toBeNull()

    // Revocation is the same path as any other signed channel.
    publishSequence(remote, BASELINE + 3, [v2], ['opencsg'])
    await harness.registry.check()
    const revoked = harness.registry.snapshot()
    expect(installedRecordOf(revoked, 'opencsg')?.['status']).toBe('revoked')
    expect(definitionIds(revoked)).not.toContain('opencsg')
  })

  it('rejects a local ledger that carries a grant or whose index declares the wrong type', () => {
    // The signed index may not pair `kind: 'local_usage_ledger'` with a network grant.
    const grant = grantFor('opencsg', 'https://api.opencsg.example.com/balance')
    const granted = buildLocalEntry(localDefinition(), 'local_usage_ledger', grant)
    const grantedBytes = makeIndex({ sequence: BASELINE + 1, entries: [granted.entry] })
    expect(() => verifyIndex(grantedBytes, signIndex(grantedBytes), KEYS)).toThrow()

    // The rule verifier refuses the same pairing even when the entry did not come from the schema.
    expect(() => verifyDefinition(granted.bytes, { ...granted.entry, grant })).toThrow(/本地估算/)

    // A local body under an entry that does not declare the type is a mismatch.
    const undeclared = buildLocalEntry(localDefinition(), null)
    expect(() => verifyDefinition(undeclared.bytes, undeclared.entry)).toThrow()

    // ... and a network body under a local-declared entry is a mismatch too.
    const url = 'https://api.wallet-a.example.com/balance'
    const network = buildEntry(walletDefinition('wallet-a', '1.0.0', url), grantFor('wallet-a', url))
    expect(() =>
      verifyDefinition(network.bytes, { ...network.entry, kind: 'local_usage_ledger' })
    ).toThrow()
  })
})

/* --------------------------------------------------------------------------------------------
 * SPEC 026 §3.4.2 / §3.1.3 — first start on a clean userData with the real shipped keys.
 *
 * The packaged snapshot is the trust baseline: a fresh profile must already carry its replay
 * watermark, its immutable index + signature and the two shipped channels as installed records,
 * all without any network round trip.
 * ------------------------------------------------------------------------------------------ */

function bundledIds(): string[] {
  // SPEC 030 §2.2 — only channels whose body ships in the snapshot are preinstalled; a
  // directory-only entry such as `opencsg` is catalogued, never seeded.
  return bundledRegistry.index.entries
    .filter((entry) => bundledRegistry.objects[entry.sha256] !== undefined)
    .map((entry) => entry.id)
    .sort()
}

function catalogRecordOf(snapshot: Snapshot, id: string): Record<string, unknown> | undefined {
  return (snapshot.catalog as unknown as Array<Record<string, unknown>>)
    .find(record => record['id'] === id)
}

describe('packaged baseline on first start', () => {
  it('persists the bundled watermark, index + signature and both installed defaults offline', async () => {
    const dir = await makeDir()
    const remote = createRemote()
    remote.indexFailure = 'network'

    const harness = openClient(dir, remote, { keys: PUBLIC_KEYS })
    await harness.registry.start()

    const indexSha = sha256(bundledRegistry.indexBytes)
    const state = await readState(dir)
    expect(state.acceptedSequence).toBe(bundledRegistry.index.sequence)
    expect(state.acceptedSequence).toBeGreaterThan(0)
    expect(state.acceptedKeyId).toBe(bundledRegistry.index.keyId)
    expect(typeof PUBLIC_KEYS[String(state.acceptedKeyId)]).toBe('string')
    expect(state.acceptedIndexSha256).toBe(indexSha)

    // The committed directory is the exact signed bytes plus its detached signature.
    const indexFile = join(dir, 'channels-registry', 'indexes', `${indexSha}.json`)
    const signatureFile = join(dir, 'channels-registry', 'indexes', `${indexSha}.sig`)
    const storedIndex = await readFile(indexFile)
    const storedSignature = (await readFile(signatureFile, 'utf8')).trim()
    expect(storedIndex.equals(bundledRegistry.indexBytes)).toBe(true)
    expect(storedSignature).toBe(bundledRegistry.signature.trim())
    expect(verifyIndex(storedIndex, storedSignature, PUBLIC_KEYS)).toEqual(bundledRegistry.index)

    // Both shipped channels are installed defaults, not merely discoverable rows.
    const snapshot = harness.registry.snapshot()
    expect(installedIds(snapshot).sort()).toEqual(bundledIds())
    for (const entry of bundledRegistry.index.entries) {
      if (bundledRegistry.objects[entry.sha256] === undefined) continue
      const record = installedRecordOf(snapshot, entry.id)!
      expect(record['source']).toBe('bundled')
      expect(record['status']).toBe('active')
      expect(record['version']).toBe(entry.version)
      expect(record['sha256']).toBe(entry.sha256)
      expect(record['grantFingerprint']).toBeNull()
      expect(versionOf(snapshot, entry.id)).toBe(entry.version)
    }

    // Restart offline: the baseline is already committed and nothing drifts.
    const restarted = openClient(dir, remote, { keys: PUBLIC_KEYS })
    await restarted.registry.start()
    expect(installedIds(restarted.registry.snapshot()).sort()).toEqual(bundledIds())
    const after = await readState(dir)
    expect(after.acceptedSequence).toBe(state.acceptedSequence)
    expect(after.acceptedIndexSha256).toBe(state.acceptedIndexSha256)
    expect(after.acceptedKeyId).toBe(state.acceptedKeyId)
  })

  it('reads a v0.8.0 local rule alongside the defaults and never reinstalls a removed default', async () => {
    const dir = await makeDir()
    const remote = createRemote()
    remote.indexFailure = 'network'

    const harness = openClient(dir, remote, { keys: PUBLIC_KEYS })
    await harness.registry.start()

    // SPEC 029 §2.2 — a profile that still holds the imported `local-opencsg` keeps working: the
    // record and its canonical file are read as they are, even though the import flow is gone.
    const legacy = localDefinition({ id: 'local-opencsg', name: 'OpenCSG 估算' })
    const legacyBytes = Buffer.from(JSON.stringify(legacy), 'utf8')
    await mkdir(join(dir, 'channels-registry', 'local'), { recursive: true })
    await writeFile(join(dir, 'channels-registry', 'local', 'local-opencsg.json'), legacyBytes)
    const seeded = await readState(dir)
    seeded.installed = [
      ...(seeded.installed as unknown[]),
      {
        id: 'local-opencsg',
        name: 'OpenCSG 估算',
        version: '1.0.0',
        source: 'local',
        sha256: sha256(legacyBytes),
        grantFingerprint: null,
        status: 'active',
        evidenceIndexSha256: null,
        evidenceSequence: null
      }
    ]
    await writeState(dir, seeded)

    const restarted = openClient(dir, remote, { keys: PUBLIC_KEYS })
    await restarted.registry.start()
    const withLocal = [...bundledIds(), 'local-opencsg'].sort()
    expect(installedIds(restarted.registry.snapshot()).sort()).toEqual(withLocal)
    expect(installedVersionOf(restarted.registry.snapshot(), 'local-opencsg')).toBe('1.0.0')
    expect(installedRecordOf(restarted.registry.snapshot(), 'local-opencsg')?.['source']).toBe('local')
    expect(definitionIds(restarted.registry.snapshot())).toContain('local-opencsg')

    // Removing a shipped default is a durable decision (SPEC 026 §3.4.2).
    const [removedDefault, ...keptDefaults] = bundledIds()
    await restarted.registry.uninstall(removedDefault!)
    const afterRemove = restarted.registry.snapshot()
    expect(installedIds(afterRemove).sort()).toEqual([...keptDefaults, 'local-opencsg'].sort())
    expect(definitionIds(afterRemove)).not.toContain(removedDefault)
    expect(catalogIds(afterRemove)).toContain(removedDefault)
    expect((await readState(dir)).uninstalledIds).toContain(removedDefault)

    const afterRestart = openClient(dir, remote, { keys: PUBLIC_KEYS })
    await afterRestart.registry.start()
    expect(installedIds(afterRestart.registry.snapshot()).sort())
      .toEqual([...keptDefaults, 'local-opencsg'].sort())
    expect(definitionIds(afterRestart.registry.snapshot())).not.toContain(removedDefault)

    // Explicitly installing the removed default while offline is the only way back (SPEC 026
    // §3.4.2): the opt-out is dropped and the shipped rule becomes installed and runnable again.
    const removedEntry = bundledRegistry.index.entries.find(entry => entry.id === removedDefault)!
    await afterRestart.registry.install({
      channelId: removedEntry.id,
      expectedSha256: removedEntry.sha256,
      expectedGrantFingerprint: null
    })

    const reinstalled = afterRestart.registry.snapshot()
    expect(installedIds(reinstalled)).toContain(removedEntry.id)
    expect(definitionIds(reinstalled)).toContain(removedEntry.id)
    expect(versionOf(reinstalled, removedEntry.id)).toBe(removedEntry.version)
    const reinstalledRecord = installedRecordOf(reinstalled, removedEntry.id)!
    expect(reinstalledRecord['source']).toBe('bundled')
    expect(reinstalledRecord['status']).toBe('active')
    expect(reinstalledRecord['sha256']).toBe(removedEntry.sha256)
    expect(reinstalledRecord['grantFingerprint']).toBeNull()
    expect((await readState(dir)).uninstalledIds).not.toContain(removedEntry.id)

    // The explicit reinstall is durable across another offline start.
    const afterReinstallRestart = openClient(dir, remote, { keys: PUBLIC_KEYS })
    await afterReinstallRestart.registry.start()
    const durable = afterReinstallRestart.registry.snapshot()
    expect(installedIds(durable)).toContain(removedEntry.id)
    expect(definitionIds(durable)).toContain(removedEntry.id)
    expect(versionOf(durable, removedEntry.id)).toBe(removedEntry.version)
    expect(installedRecordOf(durable, removedEntry.id)?.['status']).toBe('active')
    expect((await readState(dir)).uninstalledIds).not.toContain(removedEntry.id)

    // Removing everything leaves nothing to auto-reinstall on the next start.
    for (const id of bundledIds()) await afterReinstallRestart.registry.uninstall(id)
    await afterReinstallRestart.registry.uninstall('local-opencsg')
    expect(afterReinstallRestart.registry.snapshot().installed).toHaveLength(0)

    const empty = openClient(dir, remote, { keys: PUBLIC_KEYS })
    await empty.registry.start()
    const finalSnapshot = empty.registry.snapshot()
    expect(finalSnapshot.installed).toHaveLength(0)
    expect(definitionIds(finalSnapshot)).toEqual([])
    const finalState = await readState(dir)
    expect(finalState.uninstalledIds).toEqual(expect.arrayContaining(bundledIds()))
    expect(finalState.acceptedSequence).toBe(bundledRegistry.index.sequence)
    expect(finalState.acceptedKeyId).toBe(bundledRegistry.index.keyId)
    await expect(readFile(join(dir, 'channels-registry', 'local', 'local-opencsg.json'), 'utf8')).rejects.toThrow()
  })
})

/* --------------------------------------------------------------------------------------------
 * SPEC 026 §3.1.3.2 — the revocation list is a union: a later, higher sequence that omits an
 * already-revoked id must not lift it.
 * ------------------------------------------------------------------------------------------ */

describe('revocation history', () => {
  it('keeps an earlier revocation when a newer directory no longer lists it', async () => {
    const dir = await makeDir()
    const remote = createRemote()
    const harness = openClient(dir, remote)

    const keepUrl = 'https://api.wallet-keep.example.com/v1/balance'
    const oldUrl = 'https://api.wallet-old.example.com/v1/balance'
    const keepGrant = grantFor('wallet-keep', keepUrl)
    const oldGrant = grantFor('wallet-old', oldUrl)
    const keep1 = buildEntry(walletDefinition('wallet-keep', '1.0.0', keepUrl), keepGrant)
    const old1 = buildEntry(walletDefinition('wallet-old', '1.0.0', oldUrl), oldGrant)
    const firstSequence = BASELINE + 1
    publishSequence(remote, firstSequence, [keep1, old1])
    await harness.registry.check()
    await harness.registry.install(installInput(keep1, grantFingerprint(keepGrant)))
    await harness.registry.install(installInput(old1, grantFingerprint(oldGrant)))

    publishSequence(remote, firstSequence + 1, [keep1, old1], ['wallet-old'])
    await harness.registry.check()
    expect((await readState(dir)).revokedIds).toContain('wallet-old')

    // Higher sequence, both channels bumped, and `revokedIds` deliberately empty.
    const keep2 = buildEntry(walletDefinition('wallet-keep', '1.1.0', keepUrl), keepGrant)
    const old2 = buildEntry(walletDefinition('wallet-old', '1.1.0', oldUrl), oldGrant)
    publishSequence(remote, firstSequence + 2, [keep2, old2], [])
    await harness.registry.check()

    const state = await readState(dir)
    expect(state.acceptedSequence).toBe(firstSequence + 2)
    expect(state.acceptedIndexSha256).toBe(sha256(remote.index!))
    expect(state.revokedIds).toContain('wallet-old')

    const snapshot = harness.registry.snapshot()
    expect(versionOf(snapshot, 'wallet-keep')).toBe('1.1.0')
    expect(definitionIds(snapshot)).not.toContain('wallet-old')
    expect(installedRecordOf(snapshot, 'wallet-old')?.['status']).toBe('revoked')
    // The row stays discoverable, explicitly marked revoked.
    expect(catalogRecordOf(snapshot, 'wallet-old')?.['status']).toBe('revoked')

    // The union also survives an offline restart.
    remote.indexFailure = 'network'
    const restarted = openClient(dir, remote)
    await restarted.registry.start()
    expect((await readState(dir)).revokedIds).toContain('wallet-old')
    const reopened = restarted.registry.snapshot()
    expect(definitionIds(reopened)).not.toContain('wallet-old')
    expect(versionOf(reopened, 'wallet-keep')).toBe('1.1.0')
  })
})

/* --------------------------------------------------------------------------------------------
 * SPEC 026 §3.1.3.2 — a state file whose accepted revocation list was dropped or damaged is not a
 * state the gate may guess from: the restart refuses to start or pauses every dynamic rule, so a
 * revoked channel can never be resurrected by deleting evidence from `state.json`.
 * ------------------------------------------------------------------------------------------ */

describe('damaged revocation list fails closed', () => {
  async function seedTwoInstalled(): Promise<{ dir: string; remote: Remote; harness: Harness }> {
    const dir = await makeDir()
    const remote = createRemote()
    const harness = openClient(dir, remote)
    const liveUrl = 'https://api.wallet-live.example.com/v1/balance'
    const safeUrl = 'https://api.wallet-safe.example.com/v1/balance'
    const liveGrant = grantFor('wallet-live', liveUrl)
    const safeGrant = grantFor('wallet-safe', safeUrl)
    const live = buildEntry(walletDefinition('wallet-live', '1.0.0', liveUrl), liveGrant)
    const safe = buildEntry(walletDefinition('wallet-safe', '1.0.0', safeUrl), safeGrant)
    // Start above the packaged baseline sequence: the shipped snapshot's watermark is the floor.
    const base = BASELINE
    publishSequence(remote, base + 1, [live, safe])
    await harness.registry.check()
    await harness.registry.install(installInput(live, grantFingerprint(liveGrant)))
    await harness.registry.install(installInput(safe, grantFingerprint(safeGrant)))
    expect(installedIds(harness.registry.snapshot()).sort())
      .toEqual(expect.arrayContaining(['wallet-live', 'wallet-safe']))

    // The revocation is accepted at a higher sequence, then the pointer's list is damaged on disk.
    publishSequence(remote, base + 2, [live, safe], ['wallet-live'])
    await harness.registry.check()
    expect((await readState(dir)).revokedIds).toContain('wallet-live')
    return { dir, remote, harness }
  }

  it('refuses or pauses instead of booting when revokedIds is missing', async () => {
    const { dir, remote } = await seedTwoInstalled()
    const damaged = await readState(dir)
    delete damaged.revokedIds
    await writeState(dir, damaged)

    // Offline: the damaged list cannot be re-established by a fresh directory this boot.
    remote.indexFailure = 'network'
    const restarted = openClient(dir, remote)
    await expectRevocationGateFailClosed(restarted.registry, ['wallet-live', 'wallet-safe'])
  })

  it('refuses or pauses when revokedIds carries invalid elements', async () => {
    const { dir, remote } = await seedTwoInstalled()
    const damaged = await readState(dir)
    damaged.revokedIds = [42, { channelId: 'wallet-live' }]
    await writeState(dir, damaged)

    remote.indexFailure = 'network'
    const restarted = openClient(dir, remote)
    await expectRevocationGateFailClosed(restarted.registry, ['wallet-live', 'wallet-safe'])
  })
})

/* --------------------------------------------------------------------------------------------
 * SPEC 026 §3.1.3.2 — the safe pointer is checksummed and bound to the signed directory it names.
 * A state whose `acceptedSequence`/`acceptedIndexSha256`/`acceptedKeyId`/`revokedIds` were edited
 * (even with a matching checksum, or with the array emptied to a "legal" []) fails closed, so the
 * watermark can never be rolled back to replay an older directory and a revocation the current
 * directory stopped listing can never be resurrected on restart.
 * ------------------------------------------------------------------------------------------ */

describe('tampered safe pointer fails closed', () => {
  it('never accepts a lowered watermark that still names a higher signed directory', async () => {
    const dir = await makeDir()
    const remote = createRemote()
    const harness = openClient(dir, remote)

    const url = 'https://api.wallet-seq.example.com/v1/balance'
    const acceptedSequence = BASELINE + 7
    const entry = buildEntry(walletDefinition('wallet-seq', '1.0.0', url))
    publishSequence(remote, acceptedSequence, [entry])
    await harness.registry.check()
    const committed = await readState(dir)
    expect(committed.acceptedSequence).toBe(acceptedSequence)

    // Rewrite the watermark to a replayable value while the digest still names the higher directory,
    // and regenerate the checksum through the same helper: the pointer/evidence binding must reject
    // it even though every field is internally well-formed.
    await writeState(dir, {
      ...committed,
      acceptedSequence: BASELINE + 1,
      pointerSha256: channelRegistryPointerChecksum({
        acceptedSequence: BASELINE + 1,
        acceptedIndexSha256: committed.acceptedIndexSha256 as string,
        acceptedKeyId: committed.acceptedKeyId as string,
        revokedIds: committed.revokedIds as string[]
      })
    })

    // Offline restart: the lower watermark would otherwise let an older directory be re-accepted.
    remote.indexFailure = 'network'
    const restarted = openClient(dir, remote)
    const error = await settle(restarted.registry.start())
    expect(error?.message).toBe('registry_state_corrupt')

    // The damaged file is left exactly as found, never "repaired" into something replayable.
    const after = await readState(dir)
    expect(after.acceptedSequence).toBe(BASELINE + 1)
    expect(after.acceptedIndexSha256).toBe(committed.acceptedIndexSha256)
  })

  it('refuses a state whose revocation list was emptied after a later directory dropped it', async () => {
    const dir = await makeDir()
    const remote = createRemote()
    const harness = openClient(dir, remote)

    const url = 'https://api.wallet-tail.example.com/v1/balance'
    const entry = buildEntry(walletDefinition('wallet-tail', '1.0.0', url))
    const revokingSequence = BASELINE + 7
    publishSequence(remote, revokingSequence, [entry], ['deepseek'])
    await harness.registry.check()
    expect(definitionIds(harness.registry.snapshot())).not.toContain('deepseek')
    expect(installedRecordOf(harness.registry.snapshot(), 'deepseek')?.['status']).toBe('revoked')

    // The next directory simply does not list the revocation: only the cumulative state.json copy
    // keeps it in force, so emptying that array would resurrect the channel.
    const forgetfulSequence = BASELINE + 8
    publishSequence(remote, forgetfulSequence, [entry], [])
    await harness.registry.check()
    const committed = await readState(dir)
    expect(committed.acceptedSequence).toBe(forgetfulSequence)
    expect(committed.revokedIds).toContain('deepseek')

    // A legal empty array with the previous checksum: an inconsistency, not a revocation amnesty.
    await writeState(dir, { ...committed, revokedIds: [] })

    remote.indexFailure = 'network'
    const restarted = openClient(dir, remote)
    const error = await settle(restarted.registry.start())
    expect(error?.message).toBe('registry_state_corrupt')

    // Nothing was rewritten, and the signed directory on disk still carries no such revocation, so
    // the only thing that could have brought `deepseek` back is the damaged state file itself.
    const after = await readState(dir)
    expect(after.revokedIds).toEqual([])
    expect(after.acceptedSequence).toBe(forgetfulSequence)
  })
})

/* --------------------------------------------------------------------------------------------
 * SPEC 026 §3.1.3.4 — a corrupted rule body with the same version, sha256 and pinned grant
 * fingerprint is repairable from the accepted directory; the next check re-downloads and verifies
 * the exact bytes instead of leaving the channel paused or falling back to a different permission.
 * ------------------------------------------------------------------------------------------ */

describe('corrupted registry object repair', () => {
  it('re-downloads the same version, sha256 and pinned fingerprint on the next check', async () => {
    const dir = await makeDir()
    const remote = createRemote()
    const harness = openClient(dir, remote)

    const url = 'https://api.wallet-repair.example.com/v1/balance'
    const grant = grantFor('wallet-repair', url)
    const pinnedFingerprint = grantFingerprint(grant)
    const rule = buildEntry(walletDefinition('wallet-repair', '1.1.0', url), grant)
    const acceptedSequence = BASELINE + 3
    publishSequence(remote, acceptedSequence, [rule])
    await harness.registry.check()
    await harness.registry.install(installInput(rule, pinnedFingerprint))

    const objectFile = join(dir, 'channels-registry', 'objects', `${rule.entry.sha256}.json`)
    expect(await readFile(objectFile)).toEqual(rule.bytes)

    // Corrupt the stored body without touching the pointer or the installed record.
    await writeFile(objectFile, '{"schemaVersion":1,"id":"wallet-repair",', 'utf8')
    remote.indexFailure = 'network'
    const restarted = openClient(dir, remote)
    await restarted.registry.start()
    const paused = restarted.registry.snapshot()
    expect(definitionIds(paused)).not.toContain('wallet-repair')
    expect(installedRecordOf(paused, 'wallet-repair')?.['status']).toBe('unavailable')
    expect((await readState(dir)).acceptedSequence).toBe(acceptedSequence)

    // Same accepted directory, same version/sha/fingerprint: the next check is allowed to repair.
    remote.indexFailure = null
    await restarted.registry.check()

    const repaired = restarted.registry.snapshot()
    expect(versionOf(repaired, 'wallet-repair')).toBe('1.1.0')
    const record = installedRecordOf(repaired, 'wallet-repair')!
    expect(record['status']).toBe('active')
    expect(record['sha256']).toBe(rule.entry.sha256)
    expect(record['grantFingerprint']).toBe(pinnedFingerprint)
    expect(repaired.grants['wallet-repair']).toEqual(expect.objectContaining({ url }))
    expect(await readFile(objectFile)).toEqual(rule.bytes)
    expect((await readState(dir)).acceptedSequence).toBe(acceptedSequence)
  })

  it('bypasses Chromium HTTP cache when checking the registry index and signature', async () => {
    const dir = await makeDir()
    const remote = createRemote()
    publishSequence(remote, BASELINE + 1, [])
    const baseFetch = createFetch(remote)
    const calls: Array<{ url: string; init: RequestInit | undefined }> = []
    const spyFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      calls.push({ url, init })
      return baseFetch(input, init)
    }) as typeof globalThis.fetch

    const registry = createChannelRegistry({
      userData: dir,
      fetch: spyFetch,
      keys: KEYS,
      appVersion: '0.8.1',
      allowDevRegistry: true,
      now: () => clock,
      onChange: () => {}
    })
    await registry.start()
    await registry.check()

    expect(calls.length).toBeGreaterThanOrEqual(2)
    for (const call of calls) {
      expect(call.init?.cache).toBe('no-store')
      expect(new Headers(call.init?.headers).get('cache-control')).toBe('no-cache')
    }
  })
})

/* --------------------------------------------------------------------------------------------
 * SPEC 030 §2.2 / §4 — plugin icons are verified bytes, never trusted markup: the verifier
 * accepts only a real PNG magic or a passive SVG, and every rejection is the same safe code.
 * ------------------------------------------------------------------------------------------ */

describe('plugin icon verification', () => {
  it('accepts a valid PNG and SVG and rejects oversize, tampered, forged and active payloads', () => {
    const pngMeta = iconMeta(PNG_ICON, 'image/png')
    expect(verifyIcon(PNG_ICON, pngMeta).equals(PNG_ICON)).toBe(true)
    expect(iconToDataUrl(PNG_ICON, 'image/png'))
      .toBe(`data:image/png;base64,${PNG_ICON.toString('base64')}`)

    const svgMeta = iconMeta(SVG_ICON, 'image/svg+xml')
    expect(verifyIcon(SVG_ICON, svgMeta).equals(SVG_ICON)).toBe(true)
    expect(iconToDataUrl(SVG_ICON, 'image/svg+xml'))
      .toBe(`data:image/svg+xml;base64,${SVG_ICON.toString('base64')}`)

    // 1) The hard 32 KiB cap holds even when size and digest are internally consistent.
    const oversized = Buffer.concat([PNG_ICON, Buffer.alloc(MAX_REGISTRY_ICON_BYTES, 0)])
    expect(oversized.length).toBeGreaterThan(MAX_REGISTRY_ICON_BYTES)
    expectInvalidIcon(oversized, iconMeta(oversized, 'image/png'))

    // 2) The advertised size must match the bytes actually verified.
    expectInvalidIcon(PNG_ICON, { ...pngMeta, size: PNG_ICON.length + 1 })

    // 3) A tampered digest (any single swapped byte) is refused.
    expectInvalidIcon(PNG_ICON, { ...pngMeta, sha256: '0'.repeat(64) })

    // 4) A PNG declaration must carry the 8-byte PNG magic, not some other image.
    const fakePng = Buffer.concat([Buffer.from('GIF89a', 'ascii'), PNG_ICON.subarray(8)])
    expectInvalidIcon(fakePng, iconMeta(fakePng, 'image/png'))

    // 5) Active SVG content is refused: no script, no event handler, no remote URL.
    const activeSvgs = [
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><desc>see https://evil.example/icon</desc></svg>',
      '<!doctype svg><svg xmlns="http://www.w3.org/2000/svg"></svg>'
    ]
    for (const markup of activeSvgs) {
      const bytes = Buffer.from(markup, 'utf8')
      expectInvalidIcon(bytes, iconMeta(bytes, 'image/svg+xml'))
    }
  })
})

/* --------------------------------------------------------------------------------------------
 * SPEC 030 §2.3 / §4 — a check also mirrors the directory's icons into `icons/`, exposes them
 * as sandbox-safe `data:` URLs and prunes files nothing references any more.
 * ------------------------------------------------------------------------------------------ */

function iconRequests(remote: Remote): number {
  return remote.requests.filter((url) => url.includes('/icons/')).length
}

describe('registry icon sync', () => {
  it('downloads each icon once, caches it under icons/, exposes data URLs and prunes orphans', async () => {
    const dir = await makeDir()
    const remote = createRemote()
    const harness = openClient(dir, remote)

    const pngEntry = buildEntry(
      walletDefinition('wallet-icon-png', '1.0.0', 'https://api.wallet-png.example.com/v1/balance'),
      undefined,
      { description: '自带 PNG 图标的钱包', icon: publishIcon(remote, PNG_ICON, 'image/png') }
    )
    const svgEntry = buildEntry(
      walletDefinition('wallet-icon-svg', '1.0.0', 'https://api.wallet-svg.example.com/v1/balance'),
      undefined,
      { description: '自带 SVG 图标的钱包', icon: publishIcon(remote, SVG_ICON, 'image/svg+xml') }
    )
    publishSequence(remote, BASELINE + 1, [pngEntry, svgEntry])

    // A leftover icon from an older directory must be swept once nothing references it.
    const { iconsDir } = channelRegistryPaths(dir)
    await mkdir(iconsDir, { recursive: true })
    const orphan = join(iconsDir, `${'a'.repeat(64)}.png`)
    await writeFile(orphan, PNG_ICON)

    await harness.registry.check()

    const pngMeta = pngEntry.entry.icon!
    const svgMeta = svgEntry.entry.icon!
    expect(await readFile(join(iconsDir, `${pngMeta.sha256}.png`))).toEqual(PNG_ICON)
    expect(await readFile(join(iconsDir, `${svgMeta.sha256}.svg`))).toEqual(SVG_ICON)
    expect(await readdir(iconsDir)).not.toContain(`${'a'.repeat(64)}.png`)
    expect(await readFile(orphan).catch(() => null)).toBeNull()

    const snapshot = harness.registry.snapshot()
    expect(snapshot.channelIcons['wallet-icon-png']).toBe(iconToDataUrl(PNG_ICON, 'image/png'))
    expect(snapshot.channelIcons['wallet-icon-svg']).toBe(iconToDataUrl(SVG_ICON, 'image/svg+xml'))
    expect(catalogRecordOf(snapshot, 'wallet-icon-png')?.['description']).toBe('自带 PNG 图标的钱包')
    expect(catalogRecordOf(snapshot, 'wallet-icon-png')?.['status']).toBe('available')
    expect(snapshot.registry.status).toBe('ok')
    expect(iconRequests(remote)).toBe(2)

    // A later check whose icons are already on disk must not hit the network again.
    publishSequence(remote, BASELINE + 2, [pngEntry, svgEntry])
    await harness.registry.check()
    expect(iconRequests(remote)).toBe(2)
    expect(harness.registry.snapshot().channelIcons['wallet-icon-svg'])
      .toBe(iconToDataUrl(SVG_ICON, 'image/svg+xml'))
  })

  it('keeps the check healthy and leaves the row usable when one icon download fails', async () => {
    const dir = await makeDir()
    const remote = createRemote()
    const harness = openClient(dir, remote)

    const good = buildEntry(
      walletDefinition('wallet-icon-good', '1.0.0', 'https://api.wallet-good.example.com/v1/balance'),
      undefined,
      { icon: publishIcon(remote, PNG_ICON, 'image/png') }
    )
    const badIcon = publishIcon(remote, SVG_ICON, 'image/svg+xml')
    remote.failIcons.add(badIcon.sha256)
    const bad = buildEntry(
      walletDefinition('wallet-icon-bad', '1.0.0', 'https://api.wallet-bad.example.com/v1/balance'),
      undefined,
      { icon: badIcon }
    )
    publishSequence(remote, BASELINE + 1, [good, bad])

    await expect(harness.registry.check()).resolves.toBeUndefined()

    const snapshot = harness.registry.snapshot()
    // One unreadable icon is cosmetic: it never sets `lastError` nor hides the channel.
    expect(snapshot.registry.status).toBe('ok')
    expect(snapshot.registry.lastError).toBeNull()
    expect(snapshot.channelIcons['wallet-icon-good']).toBe(iconToDataUrl(PNG_ICON, 'image/png'))
    expect(snapshot.channelIcons['wallet-icon-bad']).toBeUndefined()
    expect(catalogIds(snapshot)).toEqual(expect.arrayContaining(['wallet-icon-good', 'wallet-icon-bad']))
  })

  it('keeps an installed plugin icon after a later signed index stops listing the channel', async () => {
    const dir = await makeDir()
    const remote = createRemote()
    const harness = openClient(dir, remote)

    // A non-preinstalled plugin the user installed on purpose, icon included.
    const url = 'https://api.wallet-icon-durable.example.com/v1/balance'
    const grant = grantFor('wallet-icon-durable', url)
    const icon = publishIcon(remote, PNG_ICON, 'image/png')
    const published = buildEntry(
      walletDefinition('wallet-icon-durable', '1.0.0', url),
      grant,
      { description: '下架后仍保持安装的测试插件', icon }
    )
    publishSequence(remote, BASELINE + 1, [published])
    await harness.registry.check()
    await harness.registry.install(installInput(published, grantFingerprint(grant)))

    const iconsDir = channelRegistryPaths(dir).iconsDir
    const iconFile = join(iconsDir, `${icon.sha256}.png`)
    expect(await readFile(iconFile)).toEqual(PNG_ICON)
    expect(harness.registry.snapshot().channelIcons['wallet-icon-durable'])
      .toBe(iconToDataUrl(PNG_ICON, 'image/png'))

    // The next signed directory simply drops the row: no revocation, no replacement body.
    publishSequence(remote, BASELINE + 2, [])
    await harness.registry.check()

    // SPEC 030 §2.3 — the installed record still resolves its icon from `icons/`, so prune must
    // keep that file even though no catalog row names it any more.
    let snapshot = harness.registry.snapshot()
    expect(installedIds(snapshot)).toContain('wallet-icon-durable')
    expect(definitionIds(snapshot)).toContain('wallet-icon-durable')
    expect(installedRecordOf(snapshot, 'wallet-icon-durable')?.['status']).toBe('active')
    // Prune must keep the file the installed record still uses, not only catalog-referenced ones.
    expect(await readFile(iconFile)).toEqual(PNG_ICON)
    expect(snapshot.channelIcons['wallet-icon-durable']).toBe(iconToDataUrl(PNG_ICON, 'image/png'))

    // The same guarantee holds across an offline restart: its evidence index still authorizes the
    // rule, and the icon stays readable from disk without the directory listing it.
    remote.indexFailure = 'network'
    const restarted = openClient(dir, remote)
    await restarted.registry.start()
    snapshot = restarted.registry.snapshot()
    expect(installedIds(snapshot)).toContain('wallet-icon-durable')
    expect(definitionIds(snapshot)).toContain('wallet-icon-durable')
    expect(snapshot.channelIcons['wallet-icon-durable']).toBe(iconToDataUrl(PNG_ICON, 'image/png'))
    expect(await readFile(iconFile)).toEqual(PNG_ICON)
  })
})

/* --------------------------------------------------------------------------------------------
 * SPEC 030 §2.2 / §4 — the packaged snapshot preinstalls exactly the bundled bodies (never a
 * catalog-only entry such as `opencsg`) and its icons work with no network at all.
 * ------------------------------------------------------------------------------------------ */

describe('packaged plugin icons', () => {
  it('preinstalls only deepseek and aliyun-coupons and serves their icons offline', async () => {
    const dir = await makeDir()
    const remote = createRemote()
    remote.indexFailure = 'network'

    const harness = openClient(dir, remote, { keys: PUBLIC_KEYS })
    await harness.registry.start()

    // SPEC 030 §2.2 pins FIXED_SEQUENCE = 4, so the directory is newer than the v0.8.0 snapshot.
    expect(bundledRegistry.index.sequence).toBeGreaterThanOrEqual(4)
    expect([...PREINSTALLED_CHANNEL_IDS].sort()).toEqual(['aliyun-coupons', 'deepseek'])

    const snapshot = harness.registry.snapshot()
    expect(installedIds(snapshot).sort()).toEqual([...PREINSTALLED_CHANNEL_IDS].sort())
    expect(definitionIds(snapshot).sort()).toEqual([...PREINSTALLED_CHANNEL_IDS].sort())

    // `opencsg` is advertised by the signed directory but its body is not packaged: it must be a
    // marketplace row, never a seeded install.
    expect(bundledRegistry.index.entries.map((entry) => entry.id)).toContain('opencsg')
    expect(installedIds(snapshot)).not.toContain('opencsg')
    expect(definitionIds(snapshot)).not.toContain('opencsg')
    expect(catalogIds(snapshot)).toContain('opencsg')

    for (const id of PREINSTALLED_CHANNEL_IDS) {
      expect(snapshot.channelIcons[id]).toMatch(/^data:image\/(png|svg\+xml);base64,[A-Za-z0-9+/=]+$/)
      const entry = bundledRegistry.index.entries.find((item) => item.id === id)!
      const icon = entry.icon
      expect(icon).toBeDefined()
      const bundledIcon = bundledRegistry.icons[icon!.sha256]
      expect(bundledIcon).toBeDefined()
      expect(bundledIcon!.mime).toBe(icon!.mime)
      expect(sha256(bundledIcon!.bytes)).toBe(icon!.sha256)
    }

    // The offline start performed no icon request; its icons came from the package.
    expect(iconRequests(remote)).toBe(0)
  })
})
