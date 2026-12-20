import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import {
  AGY_FILE_UNIFIED_FLAG_RELATIVE_PATH, AGY_NATIVE_UNIFIED_FLAG_RELATIVE_PATH, AGY_TOKEN_RELATIVE_PATH,
  AGY_UNIFIED_TOKEN_RELATIVE_PATH, agyAuthMethod, agyEnvironment, createAgyScratch, readAgyScratchToken,
  removeAgyScratch, unlinkAgyScratchToken, UnsupportedAgyAuthMethodError
} from '../src/main/accounts/antigravityCli'

const credential = {
  auth_method: 'consumer',
  extra: 'fixture-extra',
  token: { access_token: 'fixture-access', refresh_token: 'fixture-refresh', expiry: '2030-01-01T00:00:00Z' }
}

test('native auth isolates the profile without forcing file storage or inheriting host secrets', () => {
  const saved = {
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
    SSH_CONNECTION: process.env.SSH_CONNECTION,
    SSH_CLIENT: process.env.SSH_CLIENT,
    SSH_TTY: process.env.SSH_TTY,
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,
    AGY_ACP_FORCE_FILE_STORAGE: process.env.AGY_ACP_FORCE_FILE_STORAGE,
    AGY_CLI_DISABLE_AUTO_UPDATE: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
    HTTPS_PROXY: process.env.HTTPS_PROXY
  }
  process.env.GEMINI_API_KEY = 'host-secret'
  process.env.GOOGLE_API_KEY = 'host-secret'
  process.env.SSH_CONNECTION = '10.0.0.1 1 10.0.0.2 22'
  process.env.SSH_CLIENT = '10.0.0.1 1 22'
  process.env.SSH_TTY = '/dev/pts/0'
  process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1'
  process.env.AGY_ACP_FORCE_FILE_STORAGE = '1'
  process.env.AGY_CLI_DISABLE_AUTO_UPDATE = '1'
  process.env.HTTPS_PROXY = 'http://proxy.fixture:8080'
  try {
    const root = join('C:', 'fixture', 'scratch')
    const env = agyEnvironment(root, 'native')
    expect(env).toMatchObject({
      USERPROFILE: root,
      HOME: root,
      APPDATA: root,
      LOCALAPPDATA: root,
      GEMINI_HOME: root,
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      HTTPS_PROXY: 'http://proxy.fixture:8080'
    })
    expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined()
    expect(env.AGY_ACP_FORCE_FILE_STORAGE).toBeUndefined()
    for (const key of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY']) {
      expect(env[key]).toBeUndefined()
    }
    if (process.platform === 'win32') {
      expect(env.HOMEDRIVE).toBe('C:')
      expect(env.HOMEPATH).toBe(root.slice(2))
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('file auth forces the real token-storage switch and the exact auto-update string', () => {
  const env = agyEnvironment(join('C:', 'fixture', 'scratch'), 'file')
  expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1')
  expect(env.AGY_ACP_FORCE_FILE_STORAGE).toBeUndefined()
  expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
})

test('maps only the unambiguous legacy auth method alias and refuses to guess', () => {
  expect(agyAuthMethod('consumer')).toBe('consumer')
  expect(agyAuthMethod('gcp')).toBe('gcp')
  expect(agyAuthMethod('oauth-personal')).toBe('consumer')
  for (const value of ['oauth-business', 'oauth-enterprise', undefined, null, '']) {
    expect(() => agyAuthMethod(value)).toThrow(UnsupportedAgyAuthMethodError)
  }
  try {
    agyAuthMethod('oauth-business')
  } catch (error) {
    expect(error).toMatchObject({ code: 'unsupported_auth_method' })
  }
})

test('seeds the standard CLI token path, converts the legacy alias and cleans everything', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'agy-cli-test-'))
  try {
    const legacy = { ...credential, auth_method: 'oauth-personal' }
    const scratch = await createAgyScratch({ mode: 'file', credential: legacy, tempRoot })
    const tokenPath = join(scratch.root, AGY_TOKEN_RELATIVE_PATH)
    expect(scratch.tokenPath).toBe(tokenPath)
    expect(scratch.cwd).toBe(join(scratch.root, 'cwd'))
    expect((await stat(scratch.cwd)).isDirectory()).toBe(true)
    expect(JSON.parse(await readFile(tokenPath, 'utf8'))).toEqual({ ...legacy, auth_method: 'consumer' })
    // Neither the login flow's directory nor a settings file is created for the standard CLI.
    await expect(stat(join(scratch.root, 'antigravity-acp'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readAgyScratchToken(scratch)).toEqual(credential.token)

    expect(await removeAgyScratch(scratch)).toBe(true)
    await expect(stat(scratch.root)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('native scratch has no token file but still yields an empty, isolated cwd', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'agy-cli-native-'))
  try {
    const scratch = await createAgyScratch({ mode: 'native', tempRoot })
    expect(scratch.tokenPath).toBeUndefined()
    expect(scratch.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined()
    await expect(stat(join(scratch.root, '.gemini'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await removeAgyScratch(scratch)).toBe(true)
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('a native unified scratch carries the marker file the 2.42.0 binary checks', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'agy-cli-native-unified-'))
  try {
    const scratch = await createAgyScratch({ mode: 'native', unified: true, tempRoot })
    const flag = join(scratch.root, AGY_NATIVE_UNIFIED_FLAG_RELATIVE_PATH)
    expect((await stat(flag)).isFile()).toBe(true)
    expect(await readFile(flag, 'utf8')).toBe('')
    // No token file: the slot only affects which CredMan target the CLI reads.
    expect(scratch.tokenPath).toBeUndefined()
    expect(await removeAgyScratch(scratch)).toBe(true)
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('a unified file scratch seeds the unified token path, its marker, and reads it back', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'agy-cli-file-unified-'))
  try {
    const unified = { ...credential, unified: true }
    const scratch = await createAgyScratch({ mode: 'file', credential: unified, tempRoot })
    expect(scratch.tokenPath).toBe(join(scratch.root, AGY_UNIFIED_TOKEN_RELATIVE_PATH))
    expect(await readFile(scratch.tokenPath!, 'utf8')).toBe(`${JSON.stringify(unified)}\n`)
    expect((await stat(join(scratch.root, AGY_FILE_UNIFIED_FLAG_RELATIVE_PATH))).isFile()).toBe(true)
    // The legacy path stays untouched so the two slots never alias each other.
    await expect(stat(join(scratch.root, AGY_TOKEN_RELATIVE_PATH))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readAgyScratchToken(scratch)).toEqual(credential.token)
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('cleaning a scratch removes either token path, even one the CLI upgraded to unified', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'agy-cli-file-upgrade-'))
  try {
    // Seeded as legacy, then `agy` refreshes the login into the unified slot.
    const scratch = await createAgyScratch({ mode: 'file', credential, tempRoot })
    const unifiedPath = join(scratch.root, AGY_UNIFIED_TOKEN_RELATIVE_PATH)
    await writeFile(unifiedPath, `${JSON.stringify({ ...credential, unified: true })}\n`)
    expect(await readAgyScratchToken(scratch)).toEqual(credential.token)
    expect(await unlinkAgyScratchToken(scratch)).toBe(true)
    await expect(stat(scratch.tokenPath!)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(unifiedPath)).rejects.toMatchObject({ code: 'ENOENT' })
    // Idempotent: both paths already absent still counts as clean.
    expect(await unlinkAgyScratchToken(scratch)).toBe(true)
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('reports a cleanup failure instead of claiming the sandbox is gone', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'agy-cli-cleanup-'))
  try {
    const scratch = await createAgyScratch({ mode: 'file', credential, tempRoot })
    const remove = vi.fn(async () => { throw Object.assign(new Error('locked'), { code: 'EBUSY' }) })
    expect(await removeAgyScratch(scratch, remove)).toBe(false)
    // The secret is still scrubbed before the failed directory removal.
    await expect(stat(scratch.tokenPath!)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(remove).toHaveBeenCalledWith(scratch.root)
    expect(await removeAgyScratch(scratch)).toBe(true)
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('an unsupported auth method never gets seeded, and a failed seed leaves no directory', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'agy-cli-unsupported-'))
  try {
    await expect(createAgyScratch({
      mode: 'file', credential: { ...credential, auth_method: 'oauth-business' }, tempRoot
    })).rejects.toMatchObject({ code: 'unsupported_auth_method' })
    await expect(createAgyScratch({
      mode: 'file', tempRoot, credential: { ...credential, auth_method: undefined }
    })).rejects.toMatchObject({ code: 'unsupported_auth_method' })
    // A rejected seed removes the scratch root it had just created.
    expect(await readdir(tempRoot)).toEqual([])
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('keeps allowlisted TEMP/TMP from the host and falls back to the scratch root', () => {
  const saved: Record<string, string | undefined> = {}
  const hostTemp = process.env.TEMP
  const env = agyEnvironment(join('C:', 'fixture', 'scratch'), 'native')
  expect(env.TEMP).toBe(hostTemp ?? join('C:', 'fixture', 'scratch'))
  for (const key of ['TEMP', 'TMP', 'TMPDIR', 'Temp', 'Tmp']) {
    saved[key] = process.env[key]
    delete process.env[key]
  }
  try {
    const fallback = agyEnvironment(join('C:', 'fixture', 'scratch'), 'native')
    expect(fallback.TEMP).toBe(join('C:', 'fixture', 'scratch'))
    expect(fallback.TMP).toBe(join('C:', 'fixture', 'scratch'))
    expect(fallback.TMPDIR).toBe(join('C:', 'fixture', 'scratch'))
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('an aborted seed scrubs a partial token file and the scratch root', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'agy-cli-abort-'))
  try {
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    await expect(createAgyScratch({
      mode: 'file', credential, tempRoot, signal: controller.signal
    })).rejects.toBeDefined()
    expect(await readdir(tempRoot)).toEqual([])
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})
