import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { accountProviderOrder, type AccountChanges, type AccountsReport, type AddManualAccount } from '../../shared/limitsTypes'
import type { AccountConfig, DiscoveredAccount, UsageProviderKind } from '../../shared/types'
import { readConfig, updateConfig, type AppConfig } from '../configStore'
import { hasOpenCodeDbCredential } from '../limits/probes/opencode'
import { discoverAccounts, pathKey, providerNames } from './discovery'
import { createIdentityStore, credentialEmail, field, identityKey, normalizeEmail } from './identities'
import { cliToken } from './antigravityToken'
import { createAntigravityCredentialSource } from './windowsCredentials'
import { credentialCandidates } from '../limits/probes/cli'
import { assertSwitchPath } from './switchAccount'

interface AccountServiceOptions {
  userData: string
  pickDirectory: () => Promise<string | undefined>
  encrypt: (text: string) => Buffer | Promise<Buffer>
  decrypt: (value: Buffer) => string | Promise<string>
  discover?: typeof discoverAccounts
  readAntigravityCredential?: () => Promise<{ blob: Buffer } | undefined>
  /** True when a Claude StatusLine snapshot already exists for this config directory. */
  hasClaudeStatusLineSnapshot?: (dataDir: string) => Promise<boolean>
  onAccountRemoved?: (account: AccountConfig) => Promise<void> | void
  /** Injectable clock for the short-lived AccountsReport cache (tests). */
  now?: () => number
}

const MAX_CREDENTIAL_BYTES = 512 * 1024
/** How long a discovered AccountsReport stays reusable (metadata only, no credentials). */
const ACCOUNT_REPORT_TTL_MS = 30_000
const manualId = /^manual-[a-f0-9-]{36}$/
const isNonempty = (value: unknown): boolean => typeof value === 'string' && Boolean(value.trim())
const antigravityCredential = (name: string): boolean =>
  name === 'acp_token.json' || name === 'antigravity-oauth-token' || name === 'antigravity-oauth-token-unified'

/** Controls CredMan read reuse for one discovery pass (SPEC 019 §2.2.2). */
export interface AccountDiscoveryOptions {
  /** Shared by every discovery pass of one `limits.refresh()` cycle. */
  credentialScope?: object
  /** Account switch: bypass scope reuse and in-flight coalescing to read the live credential. */
  freshCredential?: boolean
  /** Bypass and replace the 30s AccountsReport cache (manual refresh, post-write reads). */
  fresh?: boolean
  /**
   * Restrict discovery to these providers (Claude statusLine lookups). A scoped pass never reads
   * the Antigravity CredMan slot, never warms the full AccountsReport cache, and keeps identity merging.
   */
  providers?: readonly UsageProviderKind[]
}

async function readSmallFile(path: string): Promise<Buffer> {
  await assertSwitchPath(path)
  const info = await stat(path)
  if (!info.isFile() || info.size > MAX_CREDENTIAL_BYTES) throw new Error('Invalid credential file')
  const bytes = await readFile(path)
  if (bytes.byteLength > MAX_CREDENTIAL_BYTES) throw new Error('Invalid credential file')
  return bytes
}

export function createAccountService({
  userData, pickDirectory, encrypt, decrypt, discover = discoverAccounts, onAccountRemoved,
  readAntigravityCredential, hasClaudeStatusLineSnapshot, now = Date.now
}: AccountServiceOptions) {
  const credentialRoot = join(userData, 'accounts')
  const profileRoot = join(userData, 'profiles')
  const identities = createIdentityStore(userData)
  const attempted = new Set<string>()
  const accountKeys = new WeakMap<DiscoveredAccount, { key: string; offlineEmail?: string }>()
  const slot = readAntigravityCredential ? createAntigravityCredentialSource(readAntigravityCredential) : undefined

  // Only the renderer-facing AccountsReport survives here: never a credential blob or a
  // DiscoveredAccount (SPEC 019 §2.3 memory budget).
  let reportCache: { report: AccountsReport; expiresAt: number } | undefined
  let reportGeneration = 0
  let reportInFlight: { generation: number; promise: Promise<AccountsReport> } | undefined

  /** Drops cached metadata. Every write bumps the generation so an older discovery cannot republish. */
  function invalidate(): void {
    reportGeneration += 1
    reportCache = undefined
  }

  function rememberReport(report: AccountsReport, generation: number): AccountsReport {
    if (generation === reportGeneration) reportCache = { report, expiresAt: now() + ACCOUNT_REPORT_TTL_MS }
    return report
  }

  async function discoverSources(
    config: AppConfig, options: AccountDiscoveryOptions = {}
  ): Promise<{ accounts: DiscoveredAccount[]; complete: boolean }> {
    const providers = options.providers
    // File discovery and the CredMan read have no data dependency (SPEC 020 §2.2.1): start both,
    // then await discovery first so a discovery failure never blocks a pending credential read.
    const discovered = discover(config)
    // A Claude-only pass must not spawn the Antigravity CredMan read at all.
    const canReadSlot = Boolean(slot) && !(providers && !providers.includes('antigravity'))
    // The CredMan error is captured on its own: it only hides this pass's active Antigravity slot.
    const slotRead = canReadSlot && slot ? slot.read({
      ...(options.credentialScope ? { scope: options.credentialScope } : {}),
      ...(options.freshCredential ? { fresh: true } : {})
    }).then(read => ({ ok: true as const, blob: read?.blob }), () => {
      console.warn('T3-like UsageBoard: failed to read Antigravity Windows credential.')
      return { ok: false as const, blob: undefined }
    }) : undefined
    const found = await discovered
    const accounts = providers ? found.filter(account => providers.includes(account.provider)) : found
    if (!slotRead) return { accounts, complete: true }
    const current = await slotRead
    // Nothing about this pass describes the real active account, so it must not be cached.
    if (!current.ok) return { accounts, complete: false }
    if (current.blob) {
      if (parseSlot(current.blob)) {
        const id = 'native:antigravity:credman'
        return {
          complete: true,
          accounts: [...accounts, {
            id, provider: 'antigravity', origin: 'native', displayName: providerNames.antigravity,
            enabled: config.accountPreferences[id]?.enabled ?? true, current: true, currentCredential: current.blob
          }]
        }
      }
      console.warn('T3-like UsageBoard: unrecognized Antigravity Windows credential format.')
    }
    return { accounts, complete: true }
  }

  function parseSlot(blob: Buffer) {
    try {
      const result = cliToken.safeParse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(blob)))
      return result.success ? result.data : undefined
    } catch { return undefined }
  }

  async function hasDetectedCredential(account: DiscoveredAccount): Promise<boolean> {
    const { origin, provider } = account
    const credentialPaths = provider === 'antigravity' ? account.credentialPaths ?? [] : credentialCandidates(account)
    if (account.currentCredential) return true
    if (provider === 'antigravity') {
      for (const path of credentialPaths) {
        const info = await assertSwitchPath(path).then(() => stat(path)).catch(() => undefined)
        if (info?.isFile() && info.size > 2) return true
      }
      return false
    }
    if (provider === 'opencode') {
      if (origin === 'manual' && manualId.test(account.id)
        && (await stat(storePath(account.id, 'opencode-go-key')).catch(() => undefined))?.isFile()) return true
      if (origin === 'native' && isNonempty(process.env.OPENCODE_API_KEY)) return true
      if (hasOpenCodeDbCredential(account.dataDir)) return true
    }
    for (const path of credentialPaths) {
      const credential = await readCredential(path).catch(() => undefined)
      if (provider === 'codex') {
        const tokens = field(credential, 'tokens')
        if (isNonempty(field(tokens, 'access_token')) || isNonempty(field(tokens, 'refresh_token'))) return true
      } else if (provider === 'claude') {
        const oauth = field(credential, 'claudeAiOauth')
        if (isNonempty(field(oauth, 'accessToken')) || isNonempty(field(oauth, 'refreshToken'))) return true
      } else if (isNonempty(field(field(credential, 'opencode-go'), 'key'))) return true
    }
    if (provider === 'claude' && account.dataDir) {
      // A native Claude Code install may have no stored OAuth snapshot yet, but its settings.json
      // or an already captured StatusLine snapshot still proves the local directory is in use.
      if ((await stat(join(account.dataDir, 'settings.json')).catch(() => undefined))?.isFile()) return true
      if (await hasClaudeStatusLineSnapshot?.(account.dataDir)) return true
    }
    return false
  }

  async function identify(account: DiscoveredAccount): Promise<{ email?: string; offlineEmail?: string; key: string; switchSource?: DiscoveredAccount }> {
    let bind = ''
    let email: string | undefined
    let selectedPath: string | undefined
    let switchSource: DiscoveredAccount | undefined
    const inspect = (value: unknown, path?: string): void => {
      const isCli = account.provider === 'antigravity' && cliToken.safeParse(value).success
      const tokens = field(value, 'tokens')
      const codex = account.provider === 'codex' && (isNonempty(field(tokens, 'access_token')) || isNonempty(field(tokens, 'refresh_token')))
      if ((isCli || codex) && !switchSource && path) switchSource = { ...account, credentialPaths: [path] }
      email ??= credentialEmail(account.provider, value)
      if (!selectedPath) selectedPath = path
      if (account.current) {
        const token = account.provider === 'codex' ? tokens : field(value, 'token')
        const secret = field(token, 'refresh_token') || field(token, 'access_token')
        if (typeof secret === 'string') bind = identityKey(secret)
      }
    }
    if (account.currentCredential) inspect(parseSlot(account.currentCredential))
    else if (account.provider !== 'opencode') {
      const paths = account.provider === 'antigravity' ? account.credentialPaths ?? [] : credentialCandidates(account)
      for (const path of paths) {
        const value = await readCredential(path).catch(() => undefined)
        if (value !== undefined) inspect(value, path)
      }
      if (!email && account.provider === 'claude' && account.dataDir) {
        email = credentialEmail('claude', await readCredential(join(account.dataDir, '.claude.json')).catch(() => undefined))
      }
    }
    const path = selectedPath ?? account.credentialPath ?? account.dataDir
    const resolved = path ? await realpath(path).catch(() => resolve(path)) : ''
    const key = identityKey(account.id, pathKey(resolved), bind)
    if (email) await identities.set(key, email).catch(() => undefined)
    return { email: email ?? await identities.get(key), offlineEmail: email, key, switchSource }
  }

  async function visibleAccounts(config: AppConfig, options: AccountDiscoveryOptions = {}) {
    const hidden = new Set(config.hiddenAccountIds)
    const discovery = await discoverSources(config, options)
    const detected = await Promise.all(discovery.accounts.map(async account => ({
      account, hasCredential: await hasDetectedCredential(account)
    })))
    const candidates = detected.filter(({ account, hasCredential }) => account.origin === 'manual' || hasCredential)
    const isHidden = ({ account }: (typeof candidates)[number]) => account.origin !== 'manual' && hidden.has(account.id)
    const groups = new Map<string, Array<(typeof candidates)[number] & Awaited<ReturnType<typeof identify>>>>()
    for (const item of await Promise.all(candidates.map(async item => ({ ...item, ...await identify(item.account) })))) {
      const key = item.email ? `${item.account.provider}:${item.email}` : item.account.id
      const group = groups.get(key) ?? []
      group.push(item)
      groups.set(key, group)
    }
    const visible = [...groups.values()].flatMap(group => {
      const available = group.filter(item => !isHidden(item))
      const item = available.find(({ account }) => account.origin === 'manual')
        ?? available.find(({ account }) => account.current) ?? available[0]
      if (!item) return []
      const active = group.find(({ account }) => account.current)
      const source = active ?? (item.hasCredential ? item : available.find(entry => entry.hasCredential)) ?? item
      const switchSource = active ? undefined : item.switchSource ?? available.find(entry => entry.switchSource)?.switchSource
      const { account, email } = item
      const representative: DiscoveredAccount = {
        ...account, email, current: active ? true : undefined,
        displayName: account.provider === 'opencode' ? 'OpenCode Go' : email ?? (attempted.has(source.key) ? '未知账号' : '正在识别…'),
        canSwitch: switchSource ? true : undefined, switchSource,
        credentialSource: source.account === account ? undefined : source.account
      }
      accountKeys.set(representative, { key: source.key, offlineEmail: source.offlineEmail })
      return [{ account: representative, hasCredential: Boolean(source.hasCredential) }]
    })
    visible.sort((a, b) =>
      accountProviderOrder.indexOf(a.account.provider) - accountProviderOrder.indexOf(b.account.provider) ||
      Number(Boolean(b.account.current)) - Number(Boolean(a.account.current)) ||
      a.account.displayName.localeCompare(b.account.displayName, 'zh-CN'))
    return { visible, hiddenAutoCount: candidates.filter(isHidden).length, complete: discovery.complete }
  }

  type VisibleAccount = Awaited<ReturnType<typeof visibleAccounts>>['visible'][number]

  /** The renderer-facing projection: metadata only, no credential material. */
  function toReport(visible: VisibleAccount[], hiddenAutoCount: number): AccountsReport {
    return {
      hiddenAutoCount,
      accounts: visible.map(({ account, hasCredential }) => ({
        id: account.id, provider: account.provider, displayName: account.displayName, origin: account.origin,
        enabled: account.enabled, current: account.current, canSwitch: account.canSwitch,
        hasCredential
      }))
    }
  }

  /**
   * `listInternal` pays for discovery during a limits refresh, so its rows seed the 30s cache a
   * later `list()` reuses. It never reads the cache itself.
   */
  const listInternal = async (options: AccountDiscoveryOptions = {}): Promise<DiscoveredAccount[]> => {
    // A switch or manual refresh must not reuse rows warmed before its write. A provider-scoped
    // pass is only a fragment, so it leaves the shared cache alone.
    if (!options.providers && (options.fresh || options.freshCredential)) invalidate()
    const generation = reportGeneration
    const config = await readConfig(userData)
    const { visible, hiddenAutoCount, complete } = await visibleAccounts(config, options)
    // A provider-scoped pass is a fragment: it must not replace the full report the renderer reads.
    if (complete && !options.providers) rememberReport(toReport(visible, hiddenAutoCount), generation)
    return visible.map(({ account }) => account)
  }

  async function list(options: AccountDiscoveryOptions = {}): Promise<AccountsReport> {
    const live = Boolean(options.fresh || options.freshCredential || options.credentialScope)
    // A provider-scoped list is a fragment: it neither reads nor replaces the shared report.
    const scoped = Boolean(options.providers)
    if (live && !scoped) invalidate()
    else if (!scoped) {
      const cached = reportCache
      if (cached && cached.expiresAt > now()) return cached.report
      if (reportInFlight && reportInFlight.generation === reportGeneration) return reportInFlight.promise
    }
    const generation = reportGeneration
    const job = (async () => {
      const config = await readConfig(userData)
      const { visible, hiddenAutoCount, complete } = await visibleAccounts(config, options)
      const report = toReport(visible, hiddenAutoCount)
      // A discovery that overlaps a write no longer describes the disk, so it is returned but never cached.
      return complete && !scoped ? rememberReport(report, generation) : report
    })()
    if (live || scoped) return job
    reportInFlight = { generation, promise: job }
    try {
      return await job
    } finally {
      if (reportInFlight?.promise === job) reportInFlight = undefined
    }
  }

  function storePath(id: string, name: string): string {
    if (!manualId.test(id)) throw new Error('Invalid manual account')
    return join(credentialRoot, id, name)
  }

  async function assertOwnedDirectory(root: string, dir: string): Promise<void> {
    const expected = join(await realpath(userData), basename(root), basename(dir))
    if (!(await lstat(dir)).isDirectory() || pathKey(await realpath(dir)) !== pathKey(expected)) {
      throw new Error('Invalid account directory')
    }
  }

  async function writeEncrypted(id: string, filename: string, text: string): Promise<string> {
    const bytes = await encrypt(text)
    const file = storePath(id, filename)
    const dir = join(credentialRoot, id)
    await mkdir(credentialRoot, { recursive: true })
    if (!(await lstat(credentialRoot)).isDirectory()) throw new Error('Invalid account directory')
    await mkdir(dir, { recursive: true })
    await assertOwnedDirectory(credentialRoot, dir)
    await writeFile(file, bytes, { flag: 'wx', mode: 0o600 })
    return file
  }

  async function readCredential(file: string): Promise<unknown> {
    const rel = relative(resolve(credentialRoot), resolve(file))
    const stored = rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
    const bytes = await readSmallFile(file)
    const payload = (stored ? await decrypt(bytes) : bytes.toString('utf8')).replace(/^\uFEFF/, '').trim()
    if (!payload) throw new Error('Empty credential')
    try { return JSON.parse(payload) as unknown } catch { return payload }
  }

  function withinCredentialRoot(file: string): boolean {
    const rel = relative(resolve(credentialRoot), resolve(file))
    return Boolean(rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  }

  /** Canonical JSON text: key order and whitespace independent, so CAS compares semantics. */
  function canonicalJson(value: unknown): string {
    if (value === null || typeof value !== 'object') return JSON.stringify(value)
    if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`
  }

  function parseJsonText(raw: string): unknown | undefined {
    try { return JSON.parse(raw.replace(/^\uFEFF/, '').trim()) as unknown } catch { return undefined }
  }

  /** Extracts a stable account identifier so a credential never lands in a sibling slot. */
  function credentialAccountId(raw: string): string | undefined {
    const value = parseJsonText(raw)
    if (value === undefined) return
    const tokens = field(value, 'tokens')
    const id = field(tokens, 'account_id') ?? field(tokens, 'chatgpt_account_id')
    if (isNonempty(id)) return `account:${id}`
    const email = credentialEmail('codex', value)
    return email ? `email:${email}` : undefined
  }

  const updateQueues = new Map<string, Promise<unknown>>()

  /**
   * Compare-and-swap write-back for a managed credential (SPEC 018 §2.1.1). The disk content is
   * compared semantically against `expectedRaw` (the CLI re-serializes JSON), so an external
   * writer — account switch or external Codex client — always wins and the write is silently skipped.
   */
  async function updateCredential(filePath: string, expectedRaw: string, nextRaw: string): Promise<boolean> {
    await assertSwitchPath(filePath)
    const next = parseJsonText(nextRaw)
    const nextTokens = field(next, 'tokens')
    if (!isNonempty(field(nextTokens, 'access_token')) && !isNonempty(field(nextTokens, 'refresh_token'))) {
      return false
    }
    const expectedId = credentialAccountId(expectedRaw)
    const nextId = credentialAccountId(nextRaw)
    if (expectedId && nextId && expectedId !== nextId) return false
    const key = pathKey(resolve(filePath))
    const previous = updateQueues.get(key) ?? Promise.resolve()
    const job = previous.catch(() => undefined).then(async (): Promise<boolean> => {
      const stored = withinCredentialRoot(filePath)
      const bytes = await readSmallFile(filePath)
      const currentRaw = (stored ? await decrypt(bytes) : bytes.toString('utf8')).replace(/^\uFEFF/, '').trim()
      const current = parseJsonText(currentRaw)
      const expected = parseJsonText(expectedRaw)
      const matches = current !== undefined && expected !== undefined
        ? canonicalJson(current) === canonicalJson(expected)
        : currentRaw === expectedRaw
      if (!matches) return false
      const tmp = `${filePath}.${randomUUID()}.tmp`
      try {
        await writeFile(tmp, stored ? await encrypt(nextRaw) : nextRaw, { flag: 'wx', mode: 0o600 })
        await rename(tmp, filePath)
      } finally {
        await rm(tmp, { force: true }).catch(() => undefined)
      }
      return true
    })
    updateQueues.set(key, job)
    try { return await job } finally {
      if (updateQueues.get(key) === job) updateQueues.delete(key)
    }
  }

  async function snapshotCurrentCredential(provider: 'codex' | 'antigravity', text: string): Promise<void> {
    if (Buffer.byteLength(text) > MAX_CREDENTIAL_BYTES) throw new Error('无法保存当前账号凭证。')
    let value: unknown
    try { value = JSON.parse(text.replace(/^\uFEFF/, '')) } catch { throw new Error('无法读取当前账号凭证。') }
    let email = credentialEmail(provider, value)
    const tokens = field(value, 'tokens')
    if ((provider === 'antigravity' && !cliToken.safeParse(value).success)
      || (provider === 'codex' && !isNonempty(field(tokens, 'access_token')) && !isNonempty(field(tokens, 'refresh_token')))) {
      throw new Error('无法读取当前账号凭证。')
    }
    await updateConfig(userData, async config => {
      const accounts = !email && provider === 'antigravity'
        ? (await discoverSources(config)).accounts : await discover(config)
      const fileName = provider === 'codex' ? 'auth.json' : 'antigravity-oauth-token'
      if (!email) {
        const active = accounts.find(account => account.provider === provider && account.current)
        if (active) {
          const blob = active.currentCredential ?? (active.credentialPaths?.[0]
            ? await readSmallFile(active.credentialPaths[0]).catch(() => undefined) : undefined)
          if (blob?.equals(Buffer.from(text))) email = (await identify(active)).email
        }
      }
      for (const account of accounts) {
        if (account.provider !== provider || account.origin !== 'manual' || !manualId.test(account.id)) continue
        const encryptedPath = join(credentialRoot, account.id, fileName)
        const encrypted = Boolean(account.credentialPath && pathKey(resolve(account.credentialPath)) === pathKey(resolve(encryptedPath)))
        const root = encrypted ? credentialRoot : profileRoot
        const dir = join(root, account.id)
        const path = join(dir, fileName)
        if (!encrypted && (provider !== 'codex' || !account.dataDir || pathKey(resolve(account.dataDir)) !== pathKey(resolve(dir)))) continue
        await assertOwnedDirectory(root, dir)
        const before = await readCredential(path).catch(() => undefined)
        if (email ? (await identify(account)).email !== email
          : before === undefined || JSON.stringify(before) !== JSON.stringify(value)) continue
        const tmp = `${path}.${randomUUID()}.tmp`
        try {
          await writeFile(tmp, encrypted ? await encrypt(text) : text, { flag: 'wx', mode: 0o600 })
          await rename(tmp, path)
        } finally { await rm(tmp, { force: true }).catch(() => undefined) }
        return config
      }
      const id = `manual-${randomUUID()}`
      const account: AccountConfig = { id, provider, displayName: providerNames[provider],
        credentialPath: await writeEncrypted(id, fileName, text) }
      if (email) {
        const path = account.credentialPath!
        const resolved = await realpath(path).catch(() => resolve(path))
        await identities.set(identityKey(id, pathKey(resolved), ''), email).catch(() => undefined)
      }
      return { ...config, accounts: [account, ...config.accounts] }
    })
    invalidate()
  }

  return {
    list,
    listInternal,
    /** Drops the cached report so the next read re-discovers (Claude statusLine toggles, external writes). */
    invalidate,
    readCredential,
    updateCredential,
    snapshotCurrentCredential,
    async recordIdentity(account: DiscoveredAccount, email?: string): Promise<void> {
      const binding = accountKeys.get(account)
      if (!binding) return
      const { key, offlineEmail } = binding
      attempted.add(key)
      const canonical = normalizeEmail(email)
      // The key includes the captured active token binding: a late result cannot label a replacement slot.
      if (canonical && !offlineEmail) await identities.set(key, canonical).catch(() => undefined)
      // The label or the "identified" state just moved, so cached rows are no longer authoritative.
      invalidate()
    },
    async getManualApiKey(account: DiscoveredAccount): Promise<string | undefined> {
      if (account.origin !== 'manual' || account.provider !== 'opencode' || !manualId.test(account.id)) return undefined
      try {
        return await decrypt(await readSmallFile(storePath(account.id, 'opencode-go-key')))
      } catch { return undefined }
    },
    async add(input: AddManualAccount): Promise<AccountsReport | null> {
      const account: AccountConfig = { id: `manual-${randomUUID()}`, provider: input.provider, displayName: providerNames[input.provider] }
      try {
        if (input.mode === 'directory') {
          const picked = await pickDirectory()
          if (!picked) return null
          account.dataDir = await realpath(picked)
          if (!(await stat(account.dataDir)).isDirectory()) throw new Error('Invalid account directory')
        } else {
          account.credentialPath = await writeEncrypted(account.id, 'opencode-go-key', input.apiKey!)
        }
        await updateConfig(userData, config => ({ ...config, accounts: [...config.accounts, account] }))
      } catch {
        if (account.credentialPath) {
          await rm(join(credentialRoot, account.id), { recursive: true, force: true }).catch(() => undefined)
        }
        throw new Error('Unable to add account')
      }
      invalidate()
      return list()
    },
    async addManagedAccount(
      account: { id: string; provider: UsageProviderKind; displayName?: string; dataDir?: string },
      credential?: { filename: string; text: string }
    ): Promise<AccountsReport> {
      const { id, provider, dataDir } = account
      if (!manualId.test(id)) throw new Error('Invalid manual account')
      let profileDir: string | undefined
      if (provider === 'codex') {
        profileDir = resolve(profileRoot, id)
        if (!dataDir || credential || pathKey(resolve(dataDir)) !== pathKey(profileDir)) {
          throw new Error('Invalid account directory')
        }
        await assertOwnedDirectory(profileRoot, profileDir)
      } else if (dataDir || !credential || !isNonempty(credential.text)
        || Buffer.byteLength(credential.text) > MAX_CREDENTIAL_BYTES
        || !(provider === 'antigravity' ? antigravityCredential(credential.filename) : credential.filename === 'opencode-go-key')) {
        throw new Error('Invalid credential file')
      }

      let credentialPath: string | undefined
      try {
        await updateConfig(userData, async config => {
          if (config.accounts.some(account => account.id === id)) throw new Error('Account already exists')
          const displayName = providerNames[provider]
          if (credential) credentialPath = await writeEncrypted(id, credential.filename, credential.text)
          return { ...config, accounts: [...config.accounts, { id, provider, displayName, dataDir: profileDir, credentialPath }] }
        })
      } catch (error) {
        if (credentialPath) await rm(credentialPath, { force: true }).catch(() => undefined)
        throw error
      }
      invalidate()
      return list()
    },
    async update(id: string, changes: AccountChanges): Promise<AccountsReport> {
      if (!(await listInternal()).some(account => account.id === id)) throw new Error('Unknown account')
      await updateConfig(userData, config => ({
        ...config,
        accountPreferences: { ...config.accountPreferences, [id]: { ...config.accountPreferences[id], enabled: changes.enabled ?? config.accountPreferences[id]?.enabled } }
      }))
      invalidate()
      return list()
    },
    async remove(id: string): Promise<AccountsReport> {
      let removed: AccountConfig | undefined
      await updateConfig(userData, async config => {
        removed = config.accounts.find(account => account.id === id)
        const { [id]: _removed, ...accountPreferences } = config.accountPreferences
        if (removed) return { ...config, accountPreferences, accounts: config.accounts.filter(account => account.id !== id) }
        if (!(await discoverSources(config)).accounts.some(account => account.id === id && account.origin !== 'manual')) {
          throw new Error('Unknown account')
        }
        return { ...config, accountPreferences, hiddenAccountIds: [...new Set([...config.hiddenAccountIds, id])] }
      })
      // The config no longer names this account, so a discovery started before the write must not republish it.
      invalidate()
      if (removed) {
        try { await onAccountRemoved?.(removed) } catch { /* Cache cleanup must not prevent credential deletion. */ }
        if (manualId.test(id)) {
          for (const root of [credentialRoot, profileRoot]) {
            if ((await lstat(root).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== 'ENOENT') throw error
            }))?.isDirectory()) await rm(join(root, id), { recursive: true, force: true })
          }
        }
      }
      return list()
    },
    async restoreHidden(): Promise<AccountsReport> {
      await updateConfig(userData, config => ({ ...config, hiddenAccountIds: [] }))
      invalidate()
      return list()
    }
  }
}
