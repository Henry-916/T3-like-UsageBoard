import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test, vi } from 'vitest'
import { createAccountService } from '../src/main/accounts/service'
import { discoverAccounts } from '../src/main/accounts/discovery'
import { readConfig } from '../src/main/configStore'

test('leaves accounts unchanged when directory selection is cancelled', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-accounts-'))
  try {
    const userData = join(home, 'app')
    const service = createAccountService({
      userData, pickDirectory: async () => undefined,
      encrypt: () => { throw new Error('Unexpected encryption') }, decrypt: () => { throw new Error('Unexpected decryption') },
      discover: config => discoverAccounts(config, { home, env: {} })
    })
    const canceled = await service.add({ provider: 'claude', displayName: 'Personal', mode: 'directory' })
    expect(canceled).toBeNull()
    expect((await readConfig(userData)).accounts).toEqual([])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('lists only usable auto credentials, persists hiding, and restores without touching source files', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-accounts-hide-'))
  const env = { OPENCODE_DATA_DIR: join(home, 'opencode') }
  vi.stubEnv('OPENCODE_API_KEY', ' ')
  try {
    const userData = join(home, 'app')
    const files = [
      [join(home, '.gemini', 'antigravity'), 'history.db', 'fixture-history'],
      [join(home, '.gemini', 'antigravity-acp'), 'acp_token.json', '{"fixture":true}'],
      [join(home, '.codex'), 'auth.json', '{"OPENAI_API_KEY":"fixture"}'],
      [join(home, '.claude'), '.credentials.json', '{"claudeAiOauth":{"refreshToken":"fixture"}}'],
      [env.OPENCODE_DATA_DIR, 'auth.json', '{"unrelated":{"key":"fixture"}}']
    ]
    for (const [dir, name, text] of files) {
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, name), text)
    }
    const db = new DatabaseSync(join(env.OPENCODE_DATA_DIR, 'opencode.db'))
    try {
      db.exec('CREATE TABLE credential (id INTEGER PRIMARY KEY, integration_id TEXT, active INTEGER, time_created INTEGER, value TEXT)')
      const insert = db.prepare('INSERT INTO credential VALUES (?, ?, ?, ?, ?)')
      insert.run(1, 'opencode-go', 1, 1, '{"type":"key","key":"fixture","metadata":{"server":""}}')
      insert.run(2, 'opencode-go', 1, 2, '{"type":"key","key":"wrong-server","metadata":{"server":"https://example.test"}}')
    } finally { db.close() }
    const service = createAccountService({
      userData, pickDirectory: async () => files[2][0],
      encrypt: () => { throw new Error('Unexpected encryption') }, decrypt: () => { throw new Error('Unexpected decryption') },
      discover: config => discoverAccounts(config, { home, env })
    })
    const initial = await service.list()
    expect(initial.accounts.map(account => account.provider)).toEqual(['claude', 'opencode', 'antigravity'])
    const claude = initial.accounts[0].id
    await service.update(claude, { displayName: 'Custom' })
    await service.remove(claude)
    expect(await service.remove(claude)).toMatchObject({ hiddenAutoCount: 1 })
    expect((await readConfig(userData)).hiddenAccountIds).toEqual([claude])
    expect((await readConfig(userData)).accountPreferences[claude]).toBeUndefined()
    expect((await service.listInternal()).map(account => account.provider)).toEqual(['opencode', 'antigravity'])
    expect((await service.restoreHidden()).accounts[0].displayName).toBe('正在识别…')
    await expect(service.remove('unknown')).rejects.toThrow('Unknown account')
    const added = await service.add({ provider: 'codex', displayName: 'Imported', mode: 'directory' })
    expect(added!.accounts.map(account => account.provider)).toEqual(['codex', 'claude', 'opencode', 'antigravity'])
    const manual = added!.accounts.find(account => account.origin === 'manual')!
    expect(manual.hasCredential).toBe(false)
    await service.remove(manual.id)
    for (const [dir, name, text] of files) expect(await readFile(join(dir, name), 'utf8')).toBe(text)
  } finally {
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  }
})

test('accepts a unified-slot Antigravity credential and discovers it', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-accounts-unified-'))
  try {
    const userData = join(home, 'app')
    const id = 'manual-00000000-0000-0000-0000-00000000000a'
    const service = createAccountService({
      userData, pickDirectory: async () => undefined,
      encrypt: text => Buffer.from(`encrypted:${text}`), decrypt: bytes => bytes.toString().slice('encrypted:'.length),
      discover: config => discoverAccounts(config, { home, env: {} })
    })
    const credential = {
      filename: 'antigravity-oauth-token-unified',
      text: '{"token":{"access_token":"fixture"},"unified":true}'
    }
    const report = await service.addManagedAccount({ id, provider: 'antigravity' }, credential)
    expect(report.accounts).toMatchObject([{ id, provider: 'antigravity', hasCredential: true }])
    const stored = join(userData, 'accounts', id, credential.filename)
    expect(await service.readCredential(stored)).toEqual(JSON.parse(credential.text))

    // Discovery looks for both slot files, never only the legacy name.
    const dataDir = join(home, '.gemini', 'antigravity-cli')
    await mkdir(dataDir, { recursive: true })
    await writeFile(join(dataDir, credential.filename), credential.text)
    const discovered = await discoverAccounts(await readConfig(userData), { home, env: {} })
    const native = discovered.find(account => account.provider === 'antigravity' && account.origin === 'native')!
    expect(native.credentialPaths?.slice(0, 3)).toEqual([
      join(dataDir, 'antigravity-oauth-token-unified'),
      join(dataDir, 'antigravity-oauth-token'),
      join(dataDir, 'acp_token.json')
    ])
    expect((await service.list()).accounts.some(account => account.provider === 'antigravity')).toBe(true)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('managed accounts validate ownership, use canonical labels, and clean up after the removal callback', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-accounts-managed-'))
  try {
    const userData = join(home, 'app')
    const id = (n: number) => `manual-00000000-0000-0000-0000-00000000000${n}`
    const profile = join(userData, 'profiles', id(3))
    const external = join(home, 'external')
    let callbackSnapshot: { hasAccount: boolean; credential: string } | undefined
    const callback = vi.fn(async account => {
      if (account.credentialPath) {
        callbackSnapshot = {
          hasAccount: (await readConfig(userData)).accounts.some(item => item.id === account.id),
          credential: await readFile(account.credentialPath, 'utf8')
        }
        throw new Error('cache unavailable')
      }
    })
    const service = createAccountService({
      userData, pickDirectory: async () => undefined,
      encrypt: text => Buffer.from(`encrypted:${text}`), decrypt: bytes => bytes.toString().slice('encrypted:'.length),
      discover: config => discoverAccounts(config, { home, env: {} }), onAccountRemoved: callback
    })
    const credential = { filename: 'antigravity-oauth-token', text: 'fixture' }
    await Promise.all([1, 2].map(n => service.addManagedAccount({ id: id(n), provider: 'antigravity' }, credential)))
    expect((await service.list()).accounts.map(account => account.displayName)).toEqual(['正在识别…', '正在识别…'])
    await expect(service.addManagedAccount({ id: id(4), provider: 'antigravity' }, {
      ...credential, filename: '../antigravity-oauth-token'
    })).rejects.toThrow('Invalid credential file')
    const stored = join(userData, 'accounts', id(1), credential.filename)
    expect(await service.readCredential(stored)).toBe('fixture')
    await service.remove(id(1))
    expect(callback).toHaveBeenCalledOnce()
    expect(callbackSnapshot).toEqual({ hasAccount: false, credential: 'encrypted:fixture' })
    await expect(readFile(stored)).rejects.toMatchObject({ code: 'ENOENT' })
    await mkdir(external)
    await mkdir(join(userData, 'profiles'))
    await symlink(external, profile, 'junction')
    await expect(service.addManagedAccount({ id: id(3), provider: 'codex', dataDir: external })).rejects.toThrow('Invalid account directory')
    await expect(service.addManagedAccount({ id: id(3), provider: 'codex', dataDir: profile })).rejects.toThrow('Invalid account directory')
    await rm(profile)
    await mkdir(profile)
    const auth = join(profile, 'auth.json')
    await writeFile(auth, '{"tokens":{"access_token":"fixture"}}')
    const report = await service.addManagedAccount({ id: id(3), provider: 'codex', dataDir: profile })
    expect(report.accounts.find(account => account.id === id(3))?.hasCredential).toBe(true)
    await service.remove(id(3))
    await expect(readFile(auth)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('manual OpenCode keys stay out of config and renderer data', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-accounts-key-'))
  try {
    await mkdir(join(home, 'app'))
    const service = createAccountService({
      userData: join(home, 'app'), pickDirectory: async () => undefined,
      encrypt: text => Buffer.from(Buffer.from(text, 'utf8').map(byte => byte ^ 0x55)),
      decrypt: bytes => Buffer.from(bytes.map(byte => byte ^ 0x55)).toString('utf8'),
      discover: config => discoverAccounts(config, { home, env: {} })
    })
    const key = 'test-fixture-key'
    const view = await service.add({ provider: 'opencode', displayName: 'Go', mode: 'apiKey', apiKey: key })
    expect(JSON.stringify(view)).not.toContain(key)
    expect(await readFile(join(home, 'app', 'config.json'), 'utf8')).not.toContain(key)
    expect(await service.getManualApiKey((await service.listInternal())[0])).toBe(key)
    await service.add({ provider: 'opencode', displayName: 'OpenCode', mode: 'apiKey', apiKey: key })
    await Promise.all(['', '   '].map(displayName =>
      service.add({ provider: 'opencode', displayName, mode: 'apiKey', apiKey: key })))
    const names = (await service.list()).accounts.map(account => account.displayName)
    expect(names).toEqual(Array(4).fill('OpenCode Go'))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('merges normalized manual and current identities while routing reads to the active slot and snapshots safely', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-accounts-current-'))
  try {
    const userData = join(home, 'app')
    const cli = (email: string, marker: string) => JSON.stringify({
      id_token_email: email, token: { access_token: marker, refresh_token: marker }
    })
    let current = Buffer.from(cli(' SAME@Example.COM ', 'active-fixture'))
    const service = createAccountService({
      userData, pickDirectory: async () => undefined,
      encrypt: text => Buffer.from(`encrypted:${text}`),
      decrypt: bytes => bytes.toString().slice('encrypted:'.length),
      discover: config => discoverAccounts(config, { home, env: {} }),
      readAntigravityCredential: async () => ({ blob: current })
    })
    const id = 'manual-00000000-0000-0000-0000-000000000006'
    const filename = 'antigravity-oauth-token'
    const initial = await service.addManagedAccount({ id, provider: 'antigravity' }, { filename, text: cli('same@example.com', 'old-fixture') })
    expect(initial.accounts).toMatchObject([{ id, displayName: 'same@example.com', current: true }])
    expect(JSON.stringify(initial)).not.toContain('active-fixture')
    const [representative] = await service.listInternal()
    expect(representative.credentialSource?.currentCredential).toEqual(current)
    expect(representative.canSwitch).toBeUndefined()
    expect(await readFile(representative.credentialPath!, 'utf8')).toContain('old-fixture')
    await service.snapshotCurrentCredential('antigravity', current.toString())
    expect(await readFile(representative.credentialPath!, 'utf8')).toBe(`encrypted:${current.toString()}`)
    expect((await readConfig(userData)).accounts).toHaveLength(1)
    current = Buffer.from(cli('different@example.com', 'new-fixture'))
    // The active account is hoisted to the first row of its provider group.
    expect((await service.list()).accounts).toMatchObject([
      { id: 'native:antigravity:credman', current: true, displayName: 'different@example.com' },
      { id, canSwitch: true }
    ])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('caches learned email across service restarts and reads nested Codex JWT email offline', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-accounts-identities-'))
  try {
    const dir = join(home, 'codex-override')
    await mkdir(dir)
    const jwt = Buffer.from(JSON.stringify({ 'https://api.openai.com/profile': { email: 'EXAMPLE@example.com' } })).toString('base64url')
    await writeFile(join(dir, 'auth.json'), JSON.stringify({ tokens: { id_token: `x.${jwt}.x`, access_token: 'fixture' } }))
    const options = {
      userData: join(home, 'app'), pickDirectory: async () => undefined,
      encrypt: (text: string) => Buffer.from(text), decrypt: (bytes: Buffer) => bytes.toString(),
      discover: (config: Parameters<typeof discoverAccounts>[0]) => discoverAccounts(config, { home, env: { CODEX_HOME: dir } })
    }
    const service = createAccountService(options)
    expect((await service.list()).accounts).toMatchObject([{ provider: 'codex', displayName: 'example@example.com', current: true }])
    const report = await service.addManagedAccount({ id: 'manual-00000000-0000-0000-0000-000000000007', provider: 'antigravity' },
      { filename: 'acp_token.json', text: '{"fixture":true}' })
    const id = report.accounts.find(account => account.provider === 'antigravity')!.id
    const account = (await service.listInternal()).find(account => account.id === id)!
    await service.recordIdentity(account)
    expect((await service.list()).accounts.find(account => account.id === id)?.displayName).toBe('未知账号')
    await service.recordIdentity(account, ' LEARNED@example.com ')
    expect((await createAccountService(options).list()).accounts.find(account => account.id === id)?.displayName).toBe('learned@example.com')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('encrypts new automatic Codex snapshots and updates existing managed profiles in place', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-codex-snapshot-'))
  try {
    const userData = join(home, 'app')
    const auth = (email: string, marker: string) => JSON.stringify({
      tokens: { access_token: marker, id_token: `x.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.x` }
    })
    const service = createAccountService({
      userData, pickDirectory: async () => undefined,
      encrypt: text => Buffer.from(Buffer.from(text).map(byte => byte ^ 0x55)),
      decrypt: bytes => Buffer.from(bytes.map(byte => byte ^ 0x55)).toString(),
      discover: config => discoverAccounts(config, { home, env: {} })
    })
    await service.snapshotCurrentCredential('codex', auth('auto@example.com', 'before-fixture'))
    await service.snapshotCurrentCredential('codex', auth('AUTO@example.com', 'rotated-fixture'))
    const [auto] = await service.listInternal()
    const encrypted = auto.switchSource?.credentialPaths?.[0]
    expect(encrypted).toBe(join(userData, 'accounts', auto.id, 'auth.json'))
    expect(auto.dataDir).toBeUndefined()
    expect(await service.readCredential(encrypted!)).toEqual(JSON.parse(auth('AUTO@example.com', 'rotated-fixture')))
    expect(await readFile(encrypted!, 'utf8')).not.toContain('rotated-fixture')
    const managed = 'manual-00000000-0000-0000-0000-000000000008'
    const profile = join(userData, 'profiles', managed)
    await mkdir(profile, { recursive: true })
    await writeFile(join(profile, 'auth.json'), auth('managed@example.com', 'original-fixture'))
    await service.addManagedAccount({ id: managed, provider: 'codex', dataDir: profile })
    await service.snapshotCurrentCredential('codex', auth('managed@example.com', 'updated-fixture'))
    expect(await readFile(join(profile, 'auth.json'), 'utf8')).toBe(auth('managed@example.com', 'updated-fixture'))
    expect((await readConfig(userData)).accounts).toHaveLength(2)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('updateCredential performs a semantic CAS write-back and skips externally changed files', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-codex-cas-'))
  try {
    const userData = join(home, 'app')
    const service = createAccountService({
      userData, pickDirectory: async () => undefined,
      encrypt: text => Buffer.from(Buffer.from(text).map(byte => byte ^ 0x55)),
      decrypt: bytes => Buffer.from(bytes.map(byte => byte ^ 0x55)).toString(),
      discover: config => discoverAccounts(config, { home, env: {} })
    })
    const auth = (marker: string) => JSON.stringify({ tokens: { access_token: marker, refresh_token: `r-${marker}`, account_id: 'me' } })
    await service.snapshotCurrentCredential('codex', auth('before'))
    const [auto] = await service.listInternal()
    const encryptedPath = auto.switchSource?.credentialPaths?.[0]!
    // A differently formatted but semantically identical expectedRaw must still CAS-hit.
    const reformatted = JSON.stringify(JSON.parse(auth('before')), null, 2)
    const rotated = JSON.stringify({ tokens: { access_token: 'after', refresh_token: 'r-after', account_id: 'me' } })
    expect(await service.updateCredential(encryptedPath, reformatted, rotated)).toBe(true)
    expect(await service.readCredential(encryptedPath)).toEqual(JSON.parse(rotated))
    expect(await readFile(encryptedPath, 'utf8')).not.toContain('r-after')
    // The disk moved on: a stale expectation must be rejected without overwriting.
    expect(await service.updateCredential(encryptedPath, auth('before'), auth('newer'))).toBe(false)
    expect(await service.readCredential(encryptedPath)).toEqual(JSON.parse(rotated))
    // A next payload without usable tokens is refused.
    expect(await service.updateCredential(encryptedPath, rotated, '{"tokens":{}}')).toBe(false)
    // A sibling account identity must never receive a foreign credential.
    const foreign = JSON.stringify({ tokens: { access_token: 'x', refresh_token: 'y', account_id: 'other-account' } })
    expect(await service.updateCredential(encryptedPath, rotated, foreign)).toBe(false)
    // Unsafe paths (~/.t3 and aliases) are rejected outright.
    await expect(service.updateCredential(join(homedir(), '.t3', 'auth.json'), rotated, rotated)).rejects.toThrow()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('reuses one CredMan snapshot per refresh scope and isolates read failures', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-accounts-credman-'))
  try {
    const userData = join(home, 'app')
    const slot = (email: string) => Buffer.from(JSON.stringify({
      id_token_email: email, token: { access_token: 'fixture-access', refresh_token: 'fixture-refresh' }
    }))
    const read = vi.fn(async () => ({ blob: slot('active@example.com') }))
    const codex = {
      id: 'codex', provider: 'codex' as const, origin: 'native' as const, displayName: 'Codex',
      enabled: true,
      currentCredential: Buffer.from(JSON.stringify({ tokens: { access_token: 'codex-token' } }))
    }
    const service = createAccountService({
      userData, pickDirectory: async () => undefined,
      encrypt: text => Buffer.from(text), decrypt: bytes => bytes.toString(),
      discover: async () => [codex],
      readAntigravityCredential: read
    })
    const scope = {}
    expect((await service.listInternal({ credentialScope: scope })).map(account => account.provider))
      .toEqual(['codex', 'antigravity'])
    expect((await service.listInternal({ credentialScope: scope })).map(account => account.provider))
      .toEqual(['codex', 'antigravity'])
    expect(read).toHaveBeenCalledTimes(1)

    // A switch forces one live read even inside an already populated scope.
    await service.listInternal({ credentialScope: scope, freshCredential: true })
    expect(read).toHaveBeenCalledTimes(2)
    await service.list({ credentialScope: scope })
    expect(read).toHaveBeenCalledTimes(2)
    await service.listInternal({ credentialScope: {} })
    expect(read).toHaveBeenCalledTimes(3)
    await service.listInternal()
    expect(read).toHaveBeenCalledTimes(4)

    // A CredMan failure hides only the active Antigravity slot; Codex discovery still lands.
    read.mockRejectedValueOnce(new Error('powershell failed'))
    expect((await service.listInternal({ freshCredential: true })).map(account => account.provider))
      .toEqual(['codex'])
    // The next read recovers; the failure left no poisoned snapshot behind.
    expect((await service.list()).accounts.map(account => account.provider))
      .toEqual(['codex', 'antigravity'])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('warns without leaking credential details on CredMan read failure or malformed format', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-accounts-credman-warn-'))
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const secret = 'secret-token-bytes@example.com'
    const common = {
      pickDirectory: async () => undefined,
      encrypt: (text: string) => Buffer.from(text), decrypt: (bytes: Buffer) => bytes.toString(),
      discover: async () => []
    }
    const failing = createAccountService({
      ...common, userData: join(home, 'app-fail'),
      readAntigravityCredential: async () => { throw new Error(`powershell failed: ${secret}`) }
    })
    await failing.listInternal()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenLastCalledWith('T3-like UsageBoard: failed to read Antigravity Windows credential.')

    const malformed = createAccountService({
      ...common, userData: join(home, 'app-malformed'),
      readAntigravityCredential: async () => ({ blob: Buffer.from(JSON.stringify({ secret })) })
    })
    await malformed.listInternal()
    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenLastCalledWith('T3-like UsageBoard: unrecognized Antigravity Windows credential format.')
    expect(warn.mock.calls.flat().join(' ')).not.toContain(secret)
  } finally {
    warn.mockRestore()
    await rm(home, { recursive: true, force: true })
  }
})

test('starts the CredMan read alongside file discovery instead of after it', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-accounts-parallel-'))
  try {
    const userData = join(home, 'app')
    const slot = Buffer.from(JSON.stringify({
      id_token_email: 'active@example.com', token: { access_token: 'fixture', refresh_token: 'fixture' }
    }))
    const order: string[] = []
    const discover = vi.fn(async () => {
      order.push('discover-start')
      await new Promise(resolve => setTimeout(resolve, 25))
      order.push('discover-end')
      return [{
        id: 'codex', provider: 'codex' as const, origin: 'native' as const, displayName: 'Codex', enabled: true,
        currentCredential: Buffer.from(JSON.stringify({ tokens: { access_token: 'codex-token' } }))
      }]
    })
    const read = vi.fn(async () => {
      order.push('read')
      return { blob: slot }
    })
    const service = createAccountService({
      userData, pickDirectory: async () => undefined,
      encrypt: text => Buffer.from(text), decrypt: bytes => bytes.toString(),
      discover, readAntigravityCredential: read
    })
    expect((await service.list()).accounts.map(account => account.provider)).toEqual(['codex', 'antigravity'])
    // The read starts while discovery is still running, not after it settles.
    expect(order[0]).toBe('discover-start')
    expect(order.indexOf('read')).toBeLessThan(order.indexOf('discover-end'))
    expect(order.filter(step => step === 'read')).toHaveLength(1)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('a CredMan failure in the parallel pass still returns file-discovered accounts', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-accounts-parallel-fail-'))
  try {
    const userData = join(home, 'app')
    const read = vi.fn(async () => { throw new Error('powershell failed') })
    const service = createAccountService({
      userData, pickDirectory: async () => undefined,
      encrypt: text => Buffer.from(text), decrypt: bytes => bytes.toString(),
      discover: async () => [{
        id: 'codex', provider: 'codex' as const, origin: 'native' as const, displayName: 'Codex', enabled: true,
        currentCredential: Buffer.from(JSON.stringify({ tokens: { access_token: 'codex-token' } }))
      }],
      readAntigravityCredential: read
    })
    expect((await service.list()).accounts.map(account => account.provider)).toEqual(['codex'])
    expect(read).toHaveBeenCalledOnce()
    // The incomplete pass is never cached: the next call reads the credential again.
    await service.list()
    expect(read).toHaveBeenCalledTimes(2)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('a forced switch read runs while the coalesced discovery read is still in flight', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-accounts-credman-fresh-'))
  try {
    const userData = join(home, 'app')
    const slot = (marker: string, email: string) => Buffer.from(JSON.stringify({
      id_token_email: email, token: { access_token: marker, refresh_token: marker }
    }))
    let release!: (value: { blob: Buffer }) => void
    const pending = new Promise<{ blob: Buffer }>(resolve => { release = resolve })
    const read = vi.fn()
      .mockImplementationOnce(() => pending)
      .mockResolvedValueOnce({ blob: slot('switched', 'switched@example.com') })
    const service = createAccountService({
      userData, pickDirectory: async () => undefined,
      encrypt: text => Buffer.from(text), decrypt: bytes => bytes.toString(),
      discover: async () => [],
      readAntigravityCredential: read
    })
    const background = service.listInternal()
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))
    const switched = await service.listInternal({ freshCredential: true })
    expect(read).toHaveBeenCalledTimes(2)
    expect(switched).toMatchObject([{ displayName: 'switched@example.com', current: true }])
    release({ blob: slot('stale', 'stale@example.com') })
    expect(await background).toMatchObject([{ displayName: 'stale@example.com' }])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('serves AccountView metadata from a 30-second cache without rereading credentials', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-accounts-cache-'))
  try {
    const userData = join(home, 'app')
    let clock = 1_700_000_000_000
    const secret = 'fixture-secret-access'
    const read = vi.fn(async () => ({
      blob: Buffer.from(JSON.stringify({
        id_token_email: 'active@example.com', token: { access_token: secret, refresh_token: secret }
      }))
    }))
    const codex = {
      id: 'codex', provider: 'codex' as const, origin: 'native' as const, displayName: 'Codex', enabled: true,
      currentCredential: Buffer.from(JSON.stringify({ tokens: { access_token: secret, refresh_token: secret } }))
    }
    const service = createAccountService({
      userData, pickDirectory: async () => undefined,
      encrypt: text => Buffer.from(text), decrypt: bytes => bytes.toString(),
      discover: async () => [codex], readAntigravityCredential: read, now: () => clock
    })
    const first = await service.list()
    expect(first.accounts.map(account => account.provider)).toEqual(['codex', 'antigravity'])
    expect(read).toHaveBeenCalledTimes(1)
    // The cached projection is metadata only: no blob, path, email binding or token reaches the renderer.
    expect(JSON.stringify(first)).not.toContain(secret)
    expect(Object.keys(first.accounts[0]).sort()).toEqual([
      'canSwitch', 'current', 'displayName', 'enabled', 'hasCredential', 'id', 'origin', 'provider'
    ])
    expect(await service.list()).toStrictEqual(first)
    expect(read).toHaveBeenCalledTimes(1)
    clock += 29_999
    expect(await service.list()).toStrictEqual(first)
    expect(read).toHaveBeenCalledTimes(1)
    clock += 1
    await service.list()
    expect(read).toHaveBeenCalledTimes(2)
    await service.list()
    expect(read).toHaveBeenCalledTimes(2)
    // An explicit refresh bypasses the cache and its result becomes the new authoritative snapshot.
    await service.list({ fresh: true })
    expect(read).toHaveBeenCalledTimes(3)
    await service.list()
    expect(read).toHaveBeenCalledTimes(3)
    // A limits refresh pays for its own discovery, so its rows answer the next accounts read.
    await service.listInternal()
    expect(read).toHaveBeenCalledTimes(4)
    await service.list()
    expect(read).toHaveBeenCalledTimes(4)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('drops the cached report on a write and never republishes a discovery that lost the race', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-accounts-cache-write-'))
  try {
    const userData = join(home, 'app')
    const credential = (email: string) => Buffer.from(JSON.stringify({
      id_token_email: email, token: { access_token: 'fixture', refresh_token: 'fixture' }
    }))
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let pass = 0
    const discover = vi.fn(async (config: Parameters<typeof discoverAccounts>[0]) => {
      pass += 1
      const email = `pass${pass}@example.com`
      if (pass === 1) await gate
      return [{
        id: 'native:antigravity:file', provider: 'antigravity' as const, origin: 'native' as const,
        displayName: 'Antigravity', current: true,
        enabled: config.accountPreferences['native:antigravity:file']?.enabled ?? true,
        currentCredential: credential(email)
      }]
    })
    const service = createAccountService({
      userData, pickDirectory: async () => undefined,
      encrypt: text => Buffer.from(text), decrypt: bytes => bytes.toString(), discover
    })
    const stale = service.list()
    await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(1))
    // The write validates, writes, invalidates, then re-discovers at a newer generation.
    const updated = await service.update('native:antigravity:file', { enabled: false })
    expect(updated.accounts).toMatchObject([
      { id: 'native:antigravity:file', enabled: false, displayName: 'pass3@example.com' }
    ])
    release()
    // The pre-write discovery still answers its own (already superseded) caller, but cannot overwrite the cache.
    expect(await stale).toMatchObject({ accounts: [{ displayName: 'pass1@example.com', enabled: true }] })
    expect((await service.list()).accounts[0].displayName).toBe('pass3@example.com')
    expect(discover).toHaveBeenCalledTimes(3)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('a switch refresh replaces the warmed report instead of serving pre-switch rows', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-accounts-cache-switch-'))
  try {
    const userData = join(home, 'app')
    const slot = (email: string, marker: string) => Buffer.from(JSON.stringify({
      id_token_email: email, token: { access_token: marker, refresh_token: marker }
    }))
    let current = slot('before@example.com', 'before-fixture')
    const read = vi.fn(async () => ({ blob: current }))
    const service = createAccountService({
      userData, pickDirectory: async () => undefined,
      encrypt: text => Buffer.from(text), decrypt: bytes => bytes.toString(),
      discover: async () => [], readAntigravityCredential: read
    })
    expect((await service.list()).accounts).toMatchObject([{ displayName: 'before@example.com', current: true }])
    expect(read).toHaveBeenCalledTimes(1)
    current = slot('after@example.com', 'after-fixture')
    // The switch path reads the live credential, and those rows become the new authoritative snapshot.
    expect(await service.listInternal({ freshCredential: true })).toMatchObject([{ displayName: 'after@example.com' }])
    expect(read).toHaveBeenCalledTimes(2)
    expect((await service.list()).accounts).toMatchObject([{ displayName: 'after@example.com' }])
    expect(read).toHaveBeenCalledTimes(2)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('Claude status lookups scope discovery without reading CredMan or replacing the shared report', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-accounts-claude-scope-'))
  try {
    const userData = join(home, 'app')
    const dataDir = join(home, '.claude')
    await mkdir(dataDir, { recursive: true })
    const read = vi.fn(async () => ({
      blob: Buffer.from(JSON.stringify({
        id_token_email: 'active@example.com', token: { access_token: 'fixture', refresh_token: 'fixture' }
      }))
    }))
    const statusSnapshot = vi.fn(async () => true)
    const service = createAccountService({
      userData, pickDirectory: async () => undefined,
      encrypt: text => Buffer.from(text), decrypt: bytes => bytes.toString(),
      discover: async () => [
        { id: 'native:claude', provider: 'claude', origin: 'native', displayName: 'Claude Code', enabled: true, dataDir },
        {
          id: 'native:codex', provider: 'codex', origin: 'native', displayName: 'Codex', enabled: true,
          currentCredential: Buffer.from(JSON.stringify({ tokens: { access_token: 'fixture' } }))
        }
      ],
      readAntigravityCredential: read,
      hasClaudeStatusLineSnapshot: statusSnapshot
    })
    const full = await service.list()
    expect(full.accounts.map(account => account.provider)).toEqual(['codex', 'claude', 'antigravity'])
    expect(read).toHaveBeenCalledTimes(1)
    // Opening the accounts page resolves a Claude row's directory without another PowerShell read.
    expect(await service.listInternal({ providers: ['claude'] })).toMatchObject([{ id: 'native:claude' }])
    expect(read).toHaveBeenCalledTimes(1)
    // The StatusLine bridge still proves a native Claude directory is in use.
    expect(statusSnapshot).toHaveBeenCalledWith(dataDir)
    // A scoped fragment neither invalidates nor replaces the cached full report.
    expect(await service.list()).toStrictEqual(full)
    expect(read).toHaveBeenCalledTimes(1)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
