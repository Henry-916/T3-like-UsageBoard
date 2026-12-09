import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { resetModelsDevState } from '../src/main/usage/modelsDev'
import { createUsageService } from '../src/main/usage/service'
import { readConfig, writeConfig } from '../src/main/configStore'

const cleanups: (() => Promise<void>)[] = []
const query = { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'UTC' }

beforeEach(() => {
  resetModelsDevState()
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  resetModelsDevState()
  vi.unstubAllGlobals()
})

test('dedupes one transcript reached through a linked branch root', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
  const home = await mkdtemp(join(tmpdir(), 'usage-root-integrity-'))
  cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }))
  const userData = join(home, 'app')
  const store = join(home, 'store')
  const realProjects = join(store, 'projects')
  const linkedRoot = join(home, 'claude-link')
  const linkedProjects = join(linkedRoot, 'projects')
  await mkdir(realProjects, { recursive: true })
  await mkdir(linkedRoot, { recursive: true })
  await writeFile(join(realProjects, 'session.jsonl'), JSON.stringify({
    type: 'assistant', timestamp: '2026-11-22T11:00:00Z', requestId: 'req-1', sessionId: 'sess',
    message: { id: 'msg-1', model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: 10 } },
  }) + '\n')
  try {
    // `projects` is entered directly by path, so this junction is invisible to
    // walk's own dirent check: the fixed branch must verify itself.
    await symlink(realProjects, linkedProjects, process.platform === 'win32' ? 'junction' : 'dir')
  } catch {
    // Link creation may be refused on locked-down hosts; the rest of the suite
    // still covers plain-root discovery.
    return
  }

  const config = await readConfig(userData)
  config.accounts = [
    // Same physical transcript reached directly and through the linked root.
    { id: 'linked', provider: 'claude', displayName: 'Linked', dataDir: linkedRoot },
    { id: 'direct', provider: 'claude', displayName: 'Direct', dataDir: store },
  ]
  await writeConfig(userData, config)

  const summary = await createUsageService({
    home, env: {}, userData, now: () => Date.parse('2026-11-24T00:00:00Z'),
    bundledSnapshot: resolve('resources/models-dev-snapshot.json'),
  }).getSummary(query, true)

  expect(summary.buckets.find(bucket => bucket.provider === 'claude')?.records).toBe(1)
  // The retained inventory sums provider rows without dedupe, so a second copy
  // would double these tokens even though the bucket itself deduped.
  expect(summary.seenModelTokens).toEqual({ 'claude-sonnet-4-6': 110 })
  expect(summary.sources.find(source => source.provider === 'claude')).toMatchObject({
    scannedFiles: 1, skippedFiles: 0,
  })
})
