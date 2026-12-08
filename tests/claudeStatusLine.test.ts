import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  claudeDirHash, claudeStatusLinePaths, createClaudeStatusLineService, type ClaudeStatusLineEntry
} from '../src/main/accounts/claudeStatusLine'

const cleanups: string[] = []
async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function readJson(file: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
}

const posix = (value: string): string => value.replace(/\\/g, '/')

describe('Claude StatusLine service', () => {
  it('wraps an existing HUD without nesting, then restores every other settings key on disable', async () => {
    const userData = await tempDir('usage-statusline-')
    const configDir = await tempDir('usage-claude-config-')
    const settings = join(configDir, 'settings.json')
    const hud = 'node "C:/Users/test/.claude/hud/omc-hud.mjs"'
    await writeFile(settings, JSON.stringify({ theme: 'dark', statusLine: { type: 'command', command: hud } }))
    const service = createClaudeStatusLineService({ userData })
    const hash = claudeDirHash(configDir)
    const command = `node "${posix(claudeStatusLinePaths(userData).bridge)}" "${hash}"`

    expect(await service.enable(configDir)).toMatchObject({
      state: 'active', configDir, hasUpstream: true, hasSnapshot: false
    })
    expect(await readJson(settings)).toEqual({ theme: 'dark', statusLine: { type: 'command', command } })
    expect(await readFile(service.paths.bridge, 'utf8')).toContain('rate_limits')

    // Re-enabling keeps the user HUD as upstream instead of wrapping the bridge into itself.
    await service.enable(configDir)
    const registry = await readJson(service.paths.registry) as { entries: ClaudeStatusLineEntry[] }
    expect(registry.entries).toHaveLength(1)
    expect(registry.entries[0]).toMatchObject({
      dirHash: hash, configDir, installedCommand: command, previousStatusLine: { type: 'command', command: hud }
    })

    expect(await service.disable(configDir)).toMatchObject({ state: 'not_configured', hasUpstream: false })
    expect(await readJson(settings)).toEqual({ theme: 'dark', statusLine: { type: 'command', command: hud } })
    expect((await readJson(service.paths.registry) as { entries: unknown[] }).entries).toHaveLength(0)
  })

  it('deletes the statusLine key when there was none and never clobbers a manual override', async () => {
    const userData = await tempDir('usage-statusline-')
    const configDir = await tempDir('usage-claude-config-')
    const settings = join(configDir, 'settings.json')
    await writeFile(settings, JSON.stringify({ env: { A: '1' } }))
    const service = createClaudeStatusLineService({ userData })

    expect(await service.enable(configDir)).toMatchObject({ state: 'active', hasUpstream: false })
    expect(await service.disable(configDir)).toMatchObject({ state: 'not_configured' })
    expect(await readJson(settings)).toEqual({ env: { A: '1' } })

    await service.enable(configDir)
    const override = { env: { A: '1' }, statusLine: { type: 'command', command: 'node other-hud.mjs' } }
    await writeFile(settings, JSON.stringify(override))
    expect(await service.getStatus(configDir)).toMatchObject({ state: 'overridden' })
    expect(await service.disable(configDir)).toMatchObject({ state: 'not_configured' })
    expect(await readJson(settings)).toEqual(override)
  })

  it('never rewrites an invalid settings.json', async () => {
    const userData = await tempDir('usage-statusline-')
    const configDir = await tempDir('usage-claude-config-')
    const settings = join(configDir, 'settings.json')
    await writeFile(settings, '{ not json')
    const service = createClaudeStatusLineService({ userData })
    await expect(service.enable(configDir)).rejects.toThrow(/settings\.json 格式无效/)
    expect(await readFile(settings, 'utf8')).toBe('{ not json')
  })

  it('captures a snapshot and passes stdin through to the upstream HUD', async () => {
    const userData = await tempDir('usage-statusline-')
    const configDir = await tempDir('usage-claude-config-')
    const received = join(configDir, 'received.json')
    const hud = join(configDir, 'hud.cjs')
    await writeFile(hud, [
      "const fs = require('node:fs')",
      'const chunks = []',
      "process.stdin.on('data', (chunk) => chunks.push(chunk))",
      `process.stdin.on('end', () => { fs.writeFileSync(${JSON.stringify(received)}, Buffer.concat(chunks)); process.exit(3) })`
    ].join('\n'))
    await writeFile(join(configDir, 'settings.json'),
      JSON.stringify({ statusLine: { type: 'command', command: `node "${posix(hud)}"` } }))
    const service = createClaudeStatusLineService({ userData })
    await service.enable(configDir)

    const payload = JSON.stringify({
      rate_limits: {
        five_hour: { used_percentage: 42.5, resets_at: 1900000000 },
        seven_day: { used_percentage: 10 },
        spend_limit: { used_usd: 3, limit_usd: 12, period: 'monthly' }
      },
      model: { display_name: 'Opus 4.6' }
    })
    const result = spawnSync(process.execPath, [service.paths.bridge, claudeDirHash(configDir)],
      { input: payload, encoding: 'utf8', windowsHide: true })

    // The HUD exit code and its exact bytes both pass straight through the bridge.
    expect(result.status).toBe(3)
    expect(result.stderr).toBe('')
    expect(await readFile(received, 'utf8')).toBe(payload)

    expect(await service.readSnapshot(configDir)).toMatchObject({
      version: 1,
      dirHash: claudeDirHash(configDir),
      configDir,
      model: 'Opus 4.6',
      rateLimits: {
        five_hour: { used_percentage: 42.5, resets_at: 1900000000 },
        seven_day: { used_percentage: 10 },
        spend_limit: { used_usd: 3, limit_usd: 12, period: 'monthly' }
      }
    })
    expect((await service.getStatus(configDir))).toMatchObject({ state: 'active', hasSnapshot: true })
  })

  it('watches a fresh snapshots directory and fires for the first write and later overwrites', async () => {
    const userData = await tempDir('usage-statusline-')
    const configDir = await tempDir('usage-claude-config-')
    const service = createClaudeStatusLineService({ userData })
    const snapshotFile = join(service.paths.snapshots, `${claudeDirHash(configDir)}.json`)
    let changes = 0
    // Started before snapshots/ exists: the watcher must create the directory itself and still
    // see both the initial capture and a later atomic overwrite.
    const unwatch = service.watchSnapshots(() => { changes += 1 })
    try {
      const write = (payload: object) => writeFile(snapshotFile, JSON.stringify(payload))
      await write({ version: 1, rateLimits: { five_hour: { used_percentage: 1 } } })
      await vi.waitFor(() => expect(changes).toBeGreaterThanOrEqual(1), { timeout: 5000 })
      const before = changes
      await write({ version: 1, rateLimits: { five_hour: { used_percentage: 2 } } })
      await vi.waitFor(() => expect(changes).toBeGreaterThan(before), { timeout: 5000 })
    } finally { unwatch() }
  })

  it('stays silent and successful for a payload without rate limits or an upstream command', async () => {
    const userData = await tempDir('usage-statusline-')
    const configDir = await tempDir('usage-claude-config-')
    const service = createClaudeStatusLineService({ userData })
    await service.enable(configDir)

    const result = spawnSync(process.execPath, [service.paths.bridge, claudeDirHash(configDir)],
      { input: '{ not json', encoding: 'utf8', windowsHide: true })
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('')
    expect(await service.readSnapshot(configDir)).toBeUndefined()
  })
})
