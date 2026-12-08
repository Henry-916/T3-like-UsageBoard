import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ClaudeStatusLineSnapshot } from '../src/main/accounts/claudeStatusLine'
import { claudeDirHash } from '../src/main/accounts/claudeStatusLine'
import { createClaudeProbe } from '../src/main/limits/probes/claude'
import type { LimitsProbeContext } from '../src/shared/limitsTypes'
import type { DiscoveredAccount } from '../src/shared/types'

const now = Date.parse('2026-12-08T00:00:00Z')
const dirs: string[] = []

async function claudeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'usage-claude-probe-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function account(dataDir?: string): DiscoveredAccount {
  return { id: 'claude', provider: 'claude', origin: 'native', displayName: 'Claude', enabled: true,
    ...(dataDir ? { dataDir, credentialPaths: [join(dataDir, '.credentials.json')] } : {}) }
}

function context(credentials: unknown = {
  claudeAiOauth: { subscriptionType: 'max', accountUuid: 'uuid-1', emailAddress: 'claude@example.com' }
}) {
  return {
    signal: new AbortController().signal,
    readCredential: vi.fn<LimitsProbeContext['readCredential']>(async (path: string) =>
      path.endsWith('.credentials.json') ? credentials : undefined),
    fetch: vi.fn<LimitsProbeContext['fetch']>(),
    reportEmail: vi.fn<(email: string) => Promise<void>>(async () => undefined)
  }
}

function snapshot(rateLimits: ClaudeStatusLineSnapshot['rateLimits']): ClaudeStatusLineSnapshot {
  return { version: 1, dirHash: 'hash', configDir: 'dir', capturedAt: new Date(now).toISOString(), rateLimits }
}

function statusLine(state: 'active' | 'not_configured' | 'overridden' = 'active', snap?: ClaudeStatusLineSnapshot) {
  return {
    getStatus: vi.fn(async (configDir: string) => ({
      state, configDir, hasUpstream: false, hasSnapshot: Boolean(snap),
      ...(snap ? { capturedAt: snap.capturedAt } : {})
    })),
    readSnapshot: vi.fn(async () => snap)
  }
}

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex')

describe('Claude usage probe', () => {
  it('maps the local snapshot windows without any network request', async () => {
    const dir = await claudeDir()
    const ctx = context()
    const snap = snapshot({
      five_hour: { used_percentage: 15, resets_at: 1900000000 },
      // Milliseconds resets are tolerated alongside the usual seconds form.
      seven_day: { used_percentage: 27, resets_at: 1900000000000 },
      spend_limit: { used_usd: 10, limit_usd: 40 }
    })
    const result = await createClaudeProbe({ statusLine: statusLine('active', snap), now: () => now })(account(dir), ctx)

    expect(result).toMatchObject({
      kind: 'ok',
      plan: 'max',
      fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      windows: [
        { id: 'five_hour', kind: 'session', label: '5-Hour', usedPercent: 15,
          resetsAt: new Date(1_900_000_000_000).toISOString(), windowDurationMins: 300 },
        { id: 'seven_day', kind: 'weekly', label: 'Weekly', usedPercent: 27,
          resetsAt: new Date(1_900_000_000_000).toISOString(), windowDurationMins: 10080 },
        { id: 'monthly_spend', kind: 'monthly', label: 'Monthly spend', usedPercent: 25 }
      ]
    })
    expect(ctx.fetch).not.toHaveBeenCalled()
    expect(ctx.reportEmail).toHaveBeenCalledWith('claude@example.com')
  })

  it('zeroes a window locally once its reset has passed and drops the stale reset time', async () => {
    const dir = await claudeDir()
    const snap = snapshot({ five_hour: { used_percentage: 88, resets_at: 1_700_000_000 } })
    const result = await createClaudeProbe({ statusLine: statusLine('active', snap), now: () => now })(account(dir), context())

    expect(result.kind).toBe('ok')
    const windows = result.kind === 'ok' ? result.windows : []
    expect(windows).toHaveLength(1)
    expect(windows[0]).toMatchObject({ id: 'five_hour', usedPercent: 0 })
    expect(windows[0]).not.toHaveProperty('resetsAt')
  })

  it('distinguishes a waiting StatusLine from one that is not configured', async () => {
    const dir = await claudeDir()
    const probe = (state: 'active' | 'not_configured' | 'overridden') =>
      createClaudeProbe({ statusLine: statusLine(state), now: () => now })(account(dir), context())

    await expect(probe('active')).resolves.toEqual({ kind: 'failed', reason: 'statusline_waiting' })
    await expect(probe('not_configured')).resolves.toEqual({ kind: 'failed', reason: 'statusline_unconfigured' })
    await expect(probe('overridden')).resolves.toEqual({ kind: 'failed', reason: 'statusline_unconfigured' })
  })

  it('needs a local Claude config directory and skips a snapshot without usable windows', async () => {
    expect(await createClaudeProbe({ statusLine: statusLine() })(account(), context()))
      .toEqual({ kind: 'unsupported' })
    const dir = await claudeDir()
    const missing = join(dir, 'missing')
    expect(await createClaudeProbe({ statusLine: statusLine() })(account(missing), context()))
      .toEqual({ kind: 'unsupported' })

    const snap = snapshot({ five_hour: { used_percentage: Number.NaN as unknown as number } })
    expect(await createClaudeProbe({ statusLine: statusLine('active', snap), now: () => now })(account(dir), context()))
      .toEqual({ kind: 'failed', reason: 'statusline_waiting' })
  })

  it('falls back to the directory hash for the fingerprint and omits an unknown plan', async () => {
    const dir = await claudeDir()
    const snap = snapshot({ seven_day: { used_percentage: 5 } })
    const result = await createClaudeProbe({ statusLine: statusLine('active', snap), now: () => now })(
      account(dir), context(null)
    )
    expect(result).toMatchObject({ kind: 'ok', fingerprint: sha256(claudeDirHash(dir)) })
    expect(result).not.toHaveProperty('plan')
  })
})
