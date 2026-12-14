#!/usr/bin/env node
/**
 * SPEC 026 §2.2 / §3.1 — sync the signed external-channel registry into
 * `src/main/channels/bundledSnapshot.json`, then re-verify it offline.
 *
 *   pnpm channels:sync-snapshot     # fetch the fixed Pages source, verify, write, re-read and verify
 *   pnpm channels:verify-snapshot   # offline: no network, verifies the committed file
 *
 * §1/§2.1 make the distribution source and the rule-library commit fixed parts of
 * the release contract, so this script has no source/commit/sequence overrides
 * and no way to skip provenance. The signed index stays the root of trust; the
 * GitHub commit check additionally proves the published bytes really came from
 * the locked rule-library commit.
 *
 * Verification is delegated to the real runtime modules — `registry/verify.ts`
 * (which loads `registry/publicKeys.ts`) — through a one-off Vite SSR module
 * load (`configFile: false`, middleware mode, no watcher, dependency discovery
 * off). The script itself only handles transport limits, snapshot packaging and
 * the provenance gate; it never keeps a second copy of the schema or keys.
 */
import { createHash } from 'node:crypto'
import { readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SNAPSHOT_FILE = resolve(ROOT, 'src/main/channels/bundledSnapshot.json')

/** SPEC 026 §2.1 — the only allowed distribution source. */
const REGISTRY_URL = 'https://henry-916.github.io/T3-like-UsageBoard-Channels/v1/'
const REGISTRY_REPOSITORY = 'Henry-916/T3-like-UsageBoard-Channels'
/** `sequence: 2` — minAppVersion corrected to 0.8.0; both first-party definitions unchanged. */
const FIXED_SEQUENCE = 2
/** The rule-library commit whose `channels/<id>/definition.json` files hash to the published objects. */
const FIXED_COMMIT = 'e6f5b8ce60a62ff36ffc35a586197199ab8653dc'

const LIMITS = {
  indexBytes: 1024 * 1024,
  entryBytes: 64 * 1024,
  signatureBytes: 4096,
  metadataBytes: 1024 * 1024,
  concurrency: 3,
  timeoutMs: 10_000
}

const BASE64_64_BYTES_MAX_CHARS = 128

/* --------------------------------------------------------------------------------------------
 * Small helpers
 * ------------------------------------------------------------------------------------------ */

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function base64(bytes) {
  return Buffer.from(bytes).toString('base64')
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function expectString(value, label, max = 4096) {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new Error(`${label} 必须是 1..${max} 字符的字符串`)
  }
  return value
}

function parseArgs(argv) {
  const args = { verifyOnly: false }
  for (const arg of argv) {
    if (arg === '--verify-only') args.verifyOnly = true
    else if (arg === '--help' || arg === '-h') args.help = true
    else throw new Error(`不支持的参数：${arg}（分发源与固定提交已锁定）`)
  }
  return args
}

function printUsage() {
  console.log(`用法：
  node scripts/sync-channels-snapshot.mjs                 从固定 Pages 源同步并离线复验快照
  node scripts/sync-channels-snapshot.mjs --verify-only   仅离线复验已提交的快照（不联网）

锁定项（SPEC 026 §1/§2.1，不可覆盖）：
  分发源      ${REGISTRY_URL}
  规则库      ${REGISTRY_REPOSITORY}@${FIXED_COMMIT}
  sequence    ${FIXED_SEQUENCE}`)
}

/* --------------------------------------------------------------------------------------------
 * Real verifier via one-off Vite SSR (no config file, no server listen, no dep scan)
 * ------------------------------------------------------------------------------------------ */

async function loadRegistryVerifier() {
  const { createServer } = await import('vite')
  const server = await createServer({
    configFile: false,
    root: ROOT,
    appType: 'custom',
    logLevel: 'error',
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, watch: null }
  })
  try {
    const verifyModule = await server.ssrLoadModule('/src/main/channels/registry/verify.ts')
    const keysModule = await server.ssrLoadModule('/src/main/channels/registry/publicKeys.ts')
    if (typeof verifyModule.verifyIndex !== 'function' || typeof verifyModule.verifyDefinition !== 'function') {
      throw new Error('registry/verify.ts 未导出 verifyIndex/verifyDefinition')
    }
    const publicKeys = keysModule.PUBLIC_KEYS
    if (!isPlainObject(publicKeys) || Object.keys(publicKeys).length === 0) {
      throw new Error('registry/publicKeys.ts 未导出 PUBLIC_KEYS')
    }
    return {
      verifyIndex: verifyModule.verifyIndex,
      verifyDefinition: verifyModule.verifyDefinition,
      publicKeys
    }
  } finally {
    await server.close()
  }
}

/* --------------------------------------------------------------------------------------------
 * Network: streaming reads with hard byte limits
 * ------------------------------------------------------------------------------------------ */

async function fetchLimited(url, maxBytes, label, { headers = {}, allowNotFound = false } = {}) {
  const response = await fetch(url, {
    redirect: 'error',
    credentials: 'omit',
    cache: 'no-store',
    headers: { accept: '*/*', 'accept-encoding': 'identity', ...headers },
    signal: AbortSignal.timeout(LIMITS.timeoutMs)
  })
  if (allowNotFound && response.status === 404) return null
  if (!response.ok) throw new Error(`${label} 下载失败：HTTP ${response.status} ${url}`)

  const declared = Number(response.headers.get('content-length') ?? NaN)
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`${label} 超限：Content-Length ${declared} > ${maxBytes} 字节`)
  }

  if (!response.body) {
    const bytes = Buffer.from(await response.arrayBuffer())
    if (bytes.length > maxBytes) throw new Error(`${label} 超限：${bytes.length} > ${maxBytes} 字节`)
    return bytes
  }

  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) throw new Error(`${label} 超限：已读取超过 ${maxBytes} 字节`)
      chunks.push(Buffer.from(value))
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  }
  return Buffer.concat(chunks, total)
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length)
  let cursor = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

/* --------------------------------------------------------------------------------------------
 * Provenance: the published bytes must come from the locked commit
 * ------------------------------------------------------------------------------------------ */

async function collectProvenance(entries) {
  const commitDate = await fetchCommitDate()

  const rawDefinitions = {}
  for (const entry of entries) {
    let matched = null
    for (const path of [`channels/${entry.id}/definition.json`, `grants/${entry.id}.json`]) {
      const bytes = await fetchLimited(
        `https://raw.githubusercontent.com/${REGISTRY_REPOSITORY}/${FIXED_COMMIT}/${path}`,
        LIMITS.entryBytes,
        `固定提交的 ${path}`,
        { headers: { accept: 'application/json' }, allowNotFound: true }
      )
      if (bytes === null) continue
      const digest = sha256Hex(bytes)
      if (digest !== entry.sha256) {
        throw new Error(`固定提交 ${FIXED_COMMIT} 的 ${path} 摘要 ${digest} 与目录条目 ${entry.id} 不一致`)
      }
      matched = path
      break
    }
    if (matched === null) {
      throw new Error(`固定提交 ${FIXED_COMMIT} 中找不到 ${entry.id} 的来源文件，拒绝生成快照`)
    }
    rawDefinitions[entry.id] = matched
  }
  return { commitDate, rawDefinitions }
}

/**
 * Read the commit's own metadata from its immutable `.patch` document. Unlike the
 * REST API this has no unauthenticated rate limit, and the `From <sha>` header
 * plus the commit-pinned raw files together prove the exact commit.
 */
async function fetchCommitDate() {
  const bytes = await fetchLimited(
    `https://github.com/${REGISTRY_REPOSITORY}/commit/${FIXED_COMMIT}.patch`,
    LIMITS.metadataBytes,
    '固定提交元数据',
    { headers: { accept: 'text/plain', 'user-agent': 't3-usageboard-snapshot-sync' } }
  )
  const head = bytes.subarray(0, 4096).toString('utf8')
  const from = /^From ([0-9a-f]{40}) /m.exec(head)
  if (!from || from[1] !== FIXED_COMMIT) throw new Error('固定提交元数据 SHA 不一致')
  const date = /^Date: (.+)$/m.exec(head)
  const parsed = new Date(date?.[1] ?? '')
  if (!Number.isFinite(parsed.valueOf())) throw new Error('固定提交元数据缺少可解析的日期')
  return parsed.toISOString().replace(/\.000Z$/, 'Z')
}

/* --------------------------------------------------------------------------------------------
 * Snapshot assembly / verification
 * ------------------------------------------------------------------------------------------ */

function computePayloadSha256(snapshot) {
  const canonical = JSON.stringify({
    formatVersion: snapshot.formatVersion,
    source: {
      repository: snapshot.source.repository,
      commit: snapshot.source.commit,
      commitDate: snapshot.source.commitDate,
      sequence: snapshot.source.sequence,
      keyId: snapshot.source.keyId,
      issuedAt: snapshot.source.issuedAt,
      provenance: {
        verified: snapshot.source.provenance?.verified ?? false
      }
    },
    indexSha256: snapshot.index.sha256,
    signature: snapshot.signature,
    objects: Object.keys(snapshot.objects)
      .sort()
      .map(sha => ({ sha256: sha, size: snapshot.objects[sha].size }))
  })
  return sha256Hex(Buffer.from(canonical, 'utf8'))
}

function buildSnapshot({ index, indexBytes, signatureText, objects, provenance }) {
  const snapshot = {
    formatVersion: 1,
    source: {
      repository: REGISTRY_REPOSITORY,
      commit: FIXED_COMMIT,
      commitDate: provenance.commitDate,
      registryUrl: REGISTRY_URL,
      sequence: FIXED_SEQUENCE,
      keyId: index.keyId,
      issuedAt: index.issuedAt,
      provenance: {
        verified: true,
        rawDefinitions: provenance.rawDefinitions
      }
    },
    index: {
      sha256: sha256Hex(indexBytes),
      size: indexBytes.length,
      bytesBase64: base64(indexBytes)
    },
    signature: signatureText,
    signatureSha256: sha256Hex(Buffer.from(signatureText, 'base64')),
    objects,
    digest: { payloadSha256: '' }
  }
  snapshot.digest.payloadSha256 = computePayloadSha256(snapshot)
  return snapshot
}

/**
 * Offline verification. Rejects any snapshot that is not traceable to the locked
 * Pages source, sequence and commit, then re-runs the real Ed25519 + Zod checks
 * on the stored bytes. No network access happens here.
 */
function verifySnapshot(snapshot, verifier) {
  if (!isPlainObject(snapshot)) throw new Error('快照必须是 JSON 对象')
  if (snapshot.formatVersion !== 1) throw new Error(`快照 formatVersion 不支持：${snapshot.formatVersion}`)

  const source = snapshot.source
  if (!isPlainObject(source)) throw new Error('快照缺少 source')
  if (source.repository !== REGISTRY_REPOSITORY) throw new Error(`快照仓库来源异常：${source.repository}`)
  if (source.registryUrl !== REGISTRY_URL) throw new Error(`快照分发源异常：${source.registryUrl}`)
  if (source.commit !== FIXED_COMMIT) {
    throw new Error(`快照固定提交 ${source.commit} 与锁定提交 ${FIXED_COMMIT} 不一致`)
  }
  if (source.sequence !== FIXED_SEQUENCE) {
    throw new Error(`快照 sequence=${source.sequence}，锁定 sequence=${FIXED_SEQUENCE}`)
  }
  expectString(source.commitDate, 'snapshot.source.commitDate', 64)
  if (!Number.isFinite(Date.parse(source.commitDate))) throw new Error('snapshot.source.commitDate 不可解析')
  expectString(source.keyId, 'snapshot.source.keyId', 120)
  expectString(source.issuedAt, 'snapshot.source.issuedAt', 64)

  const provenance = source.provenance
  if (!isPlainObject(provenance) || provenance.verified !== true) {
    throw new Error('快照未核验固定提交，拒绝通过离线复验')
  }
  if (!isPlainObject(provenance.rawDefinitions)) throw new Error('快照缺少固定提交来源文件记录')

  if (!isPlainObject(snapshot.index)) throw new Error('快照缺少 index')
  const base64Text = expectString(snapshot.index.bytesBase64, 'snapshot.index.bytesBase64', 2_000_000)
  const indexBytes = Buffer.from(base64Text, 'base64')
  if (indexBytes.length > LIMITS.indexBytes) throw new Error('快照 index 超限')
  if (indexBytes.length !== snapshot.index.size) {
    throw new Error(`快照 index.size 不一致：${snapshot.index.size} ≠ ${indexBytes.length}`)
  }
  if (sha256Hex(indexBytes) !== snapshot.index.sha256) throw new Error('快照 index.sha256 不一致')

  const signatureText = expectString(snapshot.signature, 'snapshot.signature', BASE64_64_BYTES_MAX_CHARS)
  if (snapshot.signatureSha256 !== sha256Hex(Buffer.from(signatureText, 'base64'))) {
    throw new Error('快照 signatureSha256 不一致')
  }

  // Real checks: Ed25519 over the exact stored bytes + channelTypes Zod + grant rules.
  const index = verifier.verifyIndex(indexBytes, signatureText, verifier.publicKeys)
  if (index.sequence !== FIXED_SEQUENCE) throw new Error('目录 sequence 与锁定 sequence 不一致')
  if (index.keyId !== source.keyId) throw new Error('快照 keyId 与目录不一致')
  if (index.issuedAt !== source.issuedAt) throw new Error('快照 issuedAt 与目录不一致')
  if (Date.parse(source.commitDate) > Date.parse(index.issuedAt)) {
    throw new Error('固定提交时间晚于目录签发时间')
  }
  if (index.entries.length === 0) throw new Error('目录没有任何渠道条目')

  if (!isPlainObject(snapshot.objects)) throw new Error('快照缺少 objects')
  const objectShas = Object.keys(snapshot.objects).sort()
  const entryShas = index.entries.map(entry => entry.sha256).sort()
  if (objectShas.join(',') !== entryShas.join(',')) {
    throw new Error('快照 objects 与目录条目集合不一致')
  }

  for (const entry of index.entries) {
    const object = snapshot.objects[entry.sha256]
    if (!isPlainObject(object)) throw new Error(`快照缺少 ${entry.id} 的规则正文`)
    if (object.id !== entry.id || object.version !== entry.version) {
      throw new Error(`快照 ${entry.id} 的规则元数据与目录不一致`)
    }
    if (object.size !== entry.size) throw new Error(`快照 ${entry.id} 的规则大小与目录不一致`)
    const objectBase64 = expectString(object.bytesBase64, `${entry.id} 规则正文`, 90_000)
    const bytes = Buffer.from(objectBase64, 'base64')
    // Real checks: size + sha256 + id/version + Zod schema + grant consistency.
    verifier.verifyDefinition(bytes, entry)
    const rawPath = expectString(provenance.rawDefinitions[entry.id], `${entry.id} 固定提交来源文件`, 256)
    if (rawPath !== `channels/${entry.id}/definition.json` && rawPath !== `grants/${entry.id}.json`) {
      throw new Error(`快照 ${entry.id} 的固定提交来源文件记录不合法：${rawPath}`)
    }
  }

  if (!isPlainObject(snapshot.digest)) throw new Error('快照缺少 digest')
  const payloadSha256 = computePayloadSha256(snapshot)
  if (snapshot.digest.payloadSha256 !== payloadSha256) {
    throw new Error(`快照 payloadSha256 不一致：${snapshot.digest.payloadSha256} ≠ ${payloadSha256}`)
  }
  return { index, objectCount: objectShas.length, payloadSha256 }
}

/* --------------------------------------------------------------------------------------------
 * Commands
 * ------------------------------------------------------------------------------------------ */

function reportVerified(snapshot, verified, label) {
  console.log(
    `[channels:snapshot] ✓ ${label}通过：sequence=${snapshot.source.sequence} keyId=${snapshot.source.keyId} ` +
      `commit=${snapshot.source.commit}`
  )
  console.log(
    `[channels:snapshot]   indexSha256=${snapshot.index.sha256} signatureSha256=${snapshot.signatureSha256} ` +
      `payloadSha256=${verified.payloadSha256}`
  )
  for (const entry of verified.index.entries) {
    console.log(`[channels:snapshot]   - ${entry.id}@${entry.version} ${entry.size} B sha256=${entry.sha256}`)
  }
}

async function readSnapshotFile() {
  const text = await readFile(SNAPSHOT_FILE, 'utf8')
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`快照不是合法 JSON：${SNAPSHOT_FILE}`)
  }
}

async function runVerifyOnly() {
  const verifier = await loadRegistryVerifier()
  const snapshot = await readSnapshotFile()
  const verified = verifySnapshot(snapshot, verifier)
  reportVerified(snapshot, verified, '离线复验')
}

async function runSync() {
  const verifier = await loadRegistryVerifier()
  console.log(
    `[channels:snapshot] 固定同步源：${REGISTRY_URL}（sequence=${FIXED_SEQUENCE}，commit=${FIXED_COMMIT}）`
  )

  const indexBytes = await fetchLimited(`${REGISTRY_URL}index.json`, LIMITS.indexBytes, 'index.json')
  const signatureText = (
    await fetchLimited(`${REGISTRY_URL}index.sig`, LIMITS.signatureBytes, 'index.sig')
  )
    .toString('utf8')
    .trim()
  const index = verifier.verifyIndex(indexBytes, signatureText, verifier.publicKeys)
  if (index.sequence !== FIXED_SEQUENCE) {
    throw new Error(`目录 sequence=${index.sequence}，锁定 sequence=${FIXED_SEQUENCE}`)
  }
  if (index.entries.length === 0) throw new Error('目录没有任何渠道条目')
  console.log(`[channels:snapshot] ✓ Ed25519 验签通过 keyId=${index.keyId}，目录 ${indexBytes.length} 字节`)

  const downloaded = await mapLimit(index.entries, LIMITS.concurrency, async entry => {
    const bytes = await fetchLimited(
      `${REGISTRY_URL}sha256/${entry.sha256}.json`,
      LIMITS.entryBytes,
      `${entry.id} 规则正文`
    )
    // Real size + sha256 + id/version + Zod + grant checks.
    verifier.verifyDefinition(bytes, entry)
    return { entry, bytes }
  })

  const objects = {}
  for (const { entry, bytes } of downloaded) {
    objects[entry.sha256] = {
      id: entry.id,
      version: entry.version,
      size: bytes.length,
      bytesBase64: base64(bytes)
    }
  }

  const provenance = await collectProvenance(index.entries)
  console.log(`[channels:snapshot] ✓ 固定提交溯源：${FIXED_COMMIT} @ ${provenance.commitDate}`)

  const snapshot = buildSnapshot({ index, indexBytes, signatureText, objects, provenance })

  // Prove the in-memory snapshot before touching the committed file.
  verifySnapshot(snapshot, verifier)
  await writeFileAtomic(SNAPSHOT_FILE, `${JSON.stringify(snapshot, null, 2)}\n`)

  // Re-read from disk and verify again, still without network.
  const written = await readSnapshotFile()
  const verified = verifySnapshot(written, verifier)
  reportVerified(written, verified, '写入后离线复验')
  console.log(`[channels:snapshot] 快照：${SNAPSHOT_FILE}`)
}

async function writeFileAtomic(path, content) {
  const temp = `${path}.tmp-${process.pid}`
  await writeFile(temp, content, 'utf8')
  try {
    await rename(temp, path)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    printUsage()
    return
  }
  if (args.verifyOnly) {
    await runVerifyOnly()
    return
  }
  await runSync()
}

main().catch(error => {
  console.error(`[channels:snapshot] ✗ ${error.message}`)
  if (process.env.CHANNELS_SNAPSHOT_DEBUG) console.error(error)
  process.exitCode = 1
})
