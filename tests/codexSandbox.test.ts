import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  readCodexOAuthSource, withCodexAuthSandbox, type CodexOAuthSource, type CodexSandboxHandle
} from '../src/main/limits/probes/codexSandbox'
import type { DiscoveredAccount } from '../src/shared/types'

const auth = { tokens: { access_token: 'old-access', refresh_token: 'old-refresh', account_id: 'fixture-account' },
  last_refresh: '2026-01-01T00:00:00Z' }
const rotated = { ...auth, tokens: { ...auth.tokens, access_token: 'new-access' }, last_refresh: '2026-02-02T00:00:00Z' }

let root: string

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'codex-sandbox-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

async function credentialFile(name: string, value: unknown) {
  const path = join(root, name, 'auth.json')
  await mkdir(join(root, name), { recursive: true })
  await writeFile(path, JSON.stringify(value))
  return path
}

function account(credentialPaths: string[] = [], currentCredential?: Buffer): DiscoveredAccount {
  return { id: 'codex', provider: 'codex', origin: 'native', displayName: 'Codex', enabled: true,
    credentialPaths, ...(currentCredential ? { currentCredential } : {}) }
}

const reader = async (path: string) => JSON.parse(await readFile(path, 'utf8')) as unknown
const source = (path: string): CodexOAuthSource => ({ path, raw: JSON.stringify(auth), auth })

async function expectGone(path: string) {
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
}

it('reads the first usable OAuth candidate and reports an API-key-only account', async () => {
  const keyPath = await credentialFile('key', { OPENAI_API_KEY: 'sk-fixture' })
  const oauthPath = await credentialFile('oauth', auth)
  const found = await readCodexOAuthSource(account([keyPath, oauthPath]), reader)
  expect(found).toMatchObject({ apiKeyOnly: false,
    source: { path: oauthPath, raw: JSON.stringify(auth), accountId: 'fixture-account' } })

  expect(await readCodexOAuthSource(account([keyPath]), reader)).toEqual({ apiKeyOnly: true })
  expect(await readCodexOAuthSource(account([oauthPath]), reader)).toEqual({
    source: { path: oauthPath, raw: JSON.stringify(auth), auth, accountId: 'fixture-account' },
    apiKeyOnly: false
  })
})

it('falls back to the in-memory credential slot and never reads an unsafe candidate', async () => {
  const slot = await readCodexOAuthSource(account([], Buffer.from(JSON.stringify(auth))), reader)
  expect(slot.source).toEqual({ raw: JSON.stringify(auth), auth, accountId: 'fixture-account' })
  expect(slot.source).not.toHaveProperty('path')

  const read = vi.fn(reader)
  expect(await readCodexOAuthSource(account([join(root, 'missing', 'auth.json')]), read)).toEqual({ apiKeyOnly: false })
  expect(read).not.toHaveBeenCalled()
})

it('seeds an isolated CODEX_HOME with file auth and scrubs it afterwards', async () => {
  const path = await credentialFile('native', auth)
  let seen: CodexSandboxHandle | undefined
  const result = await withCodexAuthSandbox(source(path), {}, async handle => {
    seen = handle
    expect(await readFile(join(handle.sandboxDir, 'auth.json'), 'utf8')).toBe(JSON.stringify(auth))
    expect(await readFile(join(handle.sandboxDir, 'config.toml'), 'utf8'))
      .toBe('cli_auth_credentials_store = "file"\n')
    expect(handle.cwd).toBe(handle.sandboxDir)
    expect(handle.env).toMatchObject({ CODEX_HOME: handle.sandboxDir,
      HOME: handle.sandboxDir, USERPROFILE: handle.sandboxDir })
    expect(handle.env).not.toHaveProperty('OPENAI_API_KEY')
    return 'done'
  })
  expect(result).toBe('done')
  expect(seen?.sandboxDir).toContain('usage-codex-sandbox-')
  await expectGone(seen!.sandboxDir)
})

it('runs in an empty working directory when asked', async () => {
  const path = await credentialFile('native', auth)
  await withCodexAuthSandbox(source(path), { withEmptyCwd: true }, async ({ sandboxDir, cwd }) => {
    expect(cwd).toBe(join(sandboxDir, 'empty-cwd'))
    expect((await stat(cwd)).isDirectory()).toBe(true)
  })
})

it('writes a refreshed sandbox auth.json back through compare-and-swap', async () => {
  const path = await credentialFile('native', auth)
  const update = vi.fn(async () => true)
  await withCodexAuthSandbox(source(path), { updateCredential: update }, async ({ sandboxDir }) => {
    await writeFile(join(sandboxDir, 'auth.json'), JSON.stringify(rotated))
  })
  expect(update).toHaveBeenCalledTimes(1)
  expect(update).toHaveBeenCalledWith(path, JSON.stringify(auth), JSON.stringify(rotated))
})

it('treats a rotation timestamp alone as a refresh and ignores an unchanged credential', async () => {
  const path = await credentialFile('native', auth)
  const update = vi.fn(async () => true)
  await withCodexAuthSandbox(source(path), { updateCredential: update }, async ({ sandboxDir }) => {
    await writeFile(join(sandboxDir, 'auth.json'), JSON.stringify({ ...auth, last_refresh: '2026-03-03T00:00:00Z' }))
  })
  expect(update).toHaveBeenCalledTimes(1)

  update.mockClear()
  await withCodexAuthSandbox(source(path), { updateCredential: update }, async () => undefined)
  expect(update).not.toHaveBeenCalled()
})

it('never writes back without a source path, without a callback, or for an invalid credential', async () => {
  const update = vi.fn(async () => true)
  await withCodexAuthSandbox({ raw: JSON.stringify(auth), auth }, { updateCredential: update },
    async ({ sandboxDir }) => { await writeFile(join(sandboxDir, 'auth.json'), JSON.stringify(rotated)) })
  expect(update).not.toHaveBeenCalled()

  const path = await credentialFile('native', auth)
  await withCodexAuthSandbox(source(path), {}, async ({ sandboxDir }) => {
    await writeFile(join(sandboxDir, 'auth.json'), JSON.stringify(rotated))
  })
  expect(update).not.toHaveBeenCalled()

  await withCodexAuthSandbox(source(path), { updateCredential: update }, async ({ sandboxDir }) => {
    await writeFile(join(sandboxDir, 'auth.json'), 'not json')
  })
  expect(update).not.toHaveBeenCalled()
})

it('still writes back after a failed run and always scrubs the sandbox', async () => {
  const path = await credentialFile('native', auth)
  const update = vi.fn(async () => { throw new Error('refused') })
  let sandboxDir = ''
  await expect(withCodexAuthSandbox(source(path), { updateCredential: update }, async handle => {
    sandboxDir = handle.sandboxDir
    await writeFile(join(handle.sandboxDir, 'auth.json'), JSON.stringify(rotated))
    throw new Error('child failed')
  })).rejects.toThrow('child failed')
  expect(update).toHaveBeenCalledWith(path, JSON.stringify(auth), JSON.stringify(rotated))
  await expectGone(sandboxDir)
  await expectGone(join(sandboxDir, 'auth.json'))
})
