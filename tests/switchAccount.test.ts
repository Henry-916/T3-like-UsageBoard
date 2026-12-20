import { lstat, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { assertSwitchPath, prepareAntigravitySwitch, prepareCodexSwitch, readSwitchTarget, runAccountSwitch } from '../src/main/accounts/switchAccount'
import type { AntigravityCredentialSlot } from '../src/main/accounts/antigravityToken'
import type { WindowsCredential } from '../src/main/accounts/windowsCredentials'

const codex = (email: string) => Buffer.from(JSON.stringify({ tokens: {
  id_token: `header.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.signature`,
  access_token: 'fixture'
} }))
const ag = (email: string) => Buffer.from(JSON.stringify({
  token: { access_token: 'fixture', refresh_token: 'fixture', expiry: '2030-01-01T00:00:00Z' },
  auth_method: 'consumer', id_token_email: email
}))
const agUnified = (email: string) => Buffer.from(JSON.stringify({
  token: { access_token: 'fixture-unified', refresh_token: 'fixture-unified', expiry: '2030-01-01T00:00:00Z' },
  auth_method: 'consumer', unified: true, id_token_email: email
}))
const entry = (blob: Buffer, userName = 'antigravity'): WindowsCredential =>
  ({ userName, persist: 2, comment: 'fixture', blob })
const originalEmail = 'first@example.com'
const expectedEmail = 'next@example.com'
let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'switch-fixture-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

/** In-memory stand-in for the two CredMan slots plus the marker file on disk. */
function credentialSlots(slots: Partial<Record<AntigravityCredentialSlot, WindowsCredential>> = {}) {
  const entries: Record<AntigravityCredentialSlot, WindowsCredential | undefined> = {
    legacy: slots.legacy, unified: slots.unified
  }
  const calls: string[] = []
  return {
    entries, calls,
    store: {
      flagPath: join(root, 'antigravity-unified-session'),
      async read(slot: AntigravityCredentialSlot) {
        calls.push(`read:${slot}`)
        return entries[slot]
      },
      async compareWrite(slot: AntigravityCredentialSlot, expected: Buffer, next: Buffer) {
        calls.push(`compare:${slot}`)
        const current = entries[slot]
        if (!current || !current.blob.equals(expected)) return false
        entries[slot] = { ...current, blob: next }
        return true
      },
      async write(slot: AntigravityCredentialSlot, value: WindowsCredential) {
        calls.push(`write:${slot}`)
        entries[slot] = value
      },
      async remove(slot: AntigravityCredentialSlot) {
        calls.push(`remove:${slot}`)
        entries[slot] = undefined
      }
    }
  }
}

describe('account switch transaction', () => {
  it('snapshots the current account before applying and prunes only old Codex backups', async () => {
    const original = codex(originalEmail)
    const target = codex(expectedEmail)
    const file = join(root, 'auth.json')
    await writeFile(file, original)
    for (const stamp of ['2001', '2002', '2003']) await writeFile(`${file}.bak-usageboard-${stamp}`, original)
    await writeFile(`${file}.other`, original)
    await runAccountSwitch({
      provider: 'codex', target, expectedEmail,
      stop: async () => async () => { expect(await readFile(file)).toEqual(target) },
      prepare: bytes => prepareCodexSwitch(file, bytes),
      snapshot: async text => {
        expect(Buffer.from(text)).toEqual(original)
        expect(await readFile(file)).toEqual(original)
      }
    })
    expect(await readFile(file)).toEqual(target)
    expect((await readdir(root)).filter(name => name.startsWith('auth.json.bak-usageboard-'))).toHaveLength(3)
    expect(await readFile(`${file}.other`)).toEqual(original)
  })
  it('restores Codex before attempting to restart a second time', async () => {
    const original = codex(originalEmail)
    const file = join(root, 'auth.json')
    await writeFile(file, original)
    const restart = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('fixture')).mockResolvedValue(undefined)
    await expect(runAccountSwitch({
      provider: 'codex', target: codex(expectedEmail), expectedEmail, stop: async () => restart,
      prepare: bytes => prepareCodexSwitch(file, bytes), snapshot: async () => undefined
    })).rejects.toThrow('已恢复原账号')
    expect(await readFile(file)).toEqual(original)
    expect(restart).toHaveBeenCalledTimes(2)
  })
  it('restores Windows credentials and the project cache when Antigravity cannot relaunch', async () => {
    const original = entry(ag(originalEmail))
    const { entries, store } = credentialSlots({ legacy: original })
    const cache = join(root, 'default_project_id.txt')
    await writeFile(cache, 'fixture-project')
    const restart = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('fixture')).mockResolvedValue(undefined)
    await expect(runAccountSwitch({
      provider: 'antigravity', target: ag(expectedEmail), expectedEmail, stop: async () => restart,
      prepare: bytes => prepareAntigravitySwitch(bytes, [cache], store),
      snapshot: async () => undefined
    })).rejects.toThrow('已恢复原账号')
    expect(entries.legacy).toEqual(original)
    expect(await readFile(cache, 'utf8')).toBe('fixture-project')
  })
  it('switches unified → unified in place without touching the marker file', async () => {
    const original = entry(agUnified(originalEmail), 'antigravity-unified')
    const { entries, store } = credentialSlots({ unified: original })
    await writeFile(store.flagPath, '')
    const cache = join(root, 'default_project_id.txt')
    await writeFile(cache, 'fixture-project')
    await runAccountSwitch({
      provider: 'antigravity', target: agUnified(expectedEmail), expectedEmail,
      stop: async () => async () => undefined,
      prepare: bytes => prepareAntigravitySwitch(bytes, [cache], store),
      snapshot: async () => undefined
    })
    expect(entries.unified).toEqual({ ...original, blob: agUnified(expectedEmail) })
    expect(entries.legacy).toBeUndefined()
    // The same slot keeps its marker: only the blob changes.
    expect((await lstat(store.flagPath)).isFile()).toBe(true)
    await expect(lstat(cache)).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('rolls unified → legacy back to the marker file and removes the created legacy entry', async () => {
    const original = entry(agUnified(originalEmail), 'antigravity-unified')
    const marker = Buffer.from('')
    const { entries, store } = credentialSlots({ unified: original })
    await writeFile(store.flagPath, marker)
    const cache = join(root, 'default_project_id.txt')
    await writeFile(cache, 'fixture-project')
    const restart = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('fixture')).mockResolvedValue(undefined)
    await expect(runAccountSwitch({
      provider: 'antigravity', target: ag(expectedEmail), expectedEmail, stop: async () => restart,
      prepare: bytes => prepareAntigravitySwitch(bytes, [cache], store),
      snapshot: async () => undefined
    })).rejects.toThrow('已恢复原账号')
    // The marker file is restored first, so the legacy entry is removed under the right slot.
    expect(entries.unified).toEqual(original)
    expect(entries.legacy).toBeUndefined()
    expect(await readFile(store.flagPath)).toEqual(marker)
    expect(await readFile(cache, 'utf8')).toBe('fixture-project')
  })
  it('switches legacy → unified and keeps the previous unified metadata on rollback', async () => {
    const previous = entry(agUnified(expectedEmail), 'antigravity-unified')
    const { entries, store } = credentialSlots({ legacy: entry(ag(originalEmail)), unified: previous })
    await runAccountSwitch({
      provider: 'antigravity', target: agUnified(expectedEmail), expectedEmail,
      stop: async () => async () => undefined,
      prepare: bytes => prepareAntigravitySwitch(bytes, [], store),
      snapshot: async () => undefined
    })
    // The legacy entry is left untouched; the unified slot takes the target and its metadata.
    expect(entries.legacy).toEqual(entry(ag(originalEmail)))
    expect(entries.unified).toEqual({ ...previous, blob: agUnified(expectedEmail) })
    expect((await lstat(store.flagPath)).isFile()).toBe(true)

    const failing = credentialSlots({ legacy: entry(ag(originalEmail)), unified: previous })
    await rm(failing.store.flagPath)
    const restart = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('fixture')).mockResolvedValue(undefined)
    await expect(runAccountSwitch({
      provider: 'antigravity', target: agUnified(expectedEmail), expectedEmail,
      stop: async () => restart, prepare: bytes => prepareAntigravitySwitch(bytes, [], failing.store),
      snapshot: async () => undefined
    })).rejects.toThrow('已恢复原账号')
    // The pre-existing unified entry is restored and the marker file is removed again.
    expect(failing.entries.unified).toEqual(previous)
    expect(failing.entries.legacy).toEqual(entry(ag(originalEmail)))
    await expect(lstat(failing.store.flagPath)).rejects.toMatchObject({ code: 'ENOENT' })

    // If the target-slot write fails before the marker is created, rollback stays idempotent (no SwitchRollbackError).
    const writeFailing = credentialSlots({ legacy: entry(ag(originalEmail)) })
    const failingStore = {
      ...writeFailing.store,
      write: vi.fn(async () => { throw new Error('write failed') })
    }
    await expect(runAccountSwitch({
      provider: 'antigravity', target: agUnified(expectedEmail), expectedEmail,
      stop: async () => async () => undefined,
      prepare: bytes => prepareAntigravitySwitch(bytes, [], failingStore),
      snapshot: async () => undefined
    })).rejects.toThrow('无法写入新凭证，已恢复原账号。')
    expect(writeFailing.entries.legacy).toEqual(entry(ag(originalEmail)))
    await expect(lstat(writeFailing.store.flagPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('refuses a junction pointing into the protected T3 tree before writing', async () => {
    await mkdir(join(root, '.t3'))
    await symlink(join(root, '.t3'), join(root, 'alias'), 'junction')
    await expect(assertSwitchPath(join(root, 'alias', 'auth.json'), root)).rejects.toThrow('路径不安全')
  })
  it('uses an inactive account’s latest rotated token without rewriting its source file', async () => {
    const file = join(root, 'antigravity-oauth-token')
    const before = ag(expectedEmail)
    await writeFile(file, before)
    const target = await readSwitchTarget({
      id: 'manual-example', provider: 'antigravity', enabled: true, origin: 'manual',
      displayName: expectedEmail, credentialPaths: [file]
    }, async () => JSON.parse(before.toString()), {
      getEntry: async () => ({
        refreshToken: 'new-fixture', accessToken: 'new-access-fixture',
        expiry: '2027-01-01T00:00:00Z', updatedAt: Date.now()
      })
    })
    expect(JSON.parse(target.toString()).token.refresh_token).toBe('new-fixture')
    expect(await readFile(file)).toEqual(before)
  })
})
