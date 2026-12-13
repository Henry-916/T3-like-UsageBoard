import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { readConfig, readWhatsNewStatus, updateConfig } from '../src/main/configStore'
import { createAutomationStateStore, DEFAULT_HISTORY_LIMIT, emptyAutomationState } from '../src/main/automation/stateStore'
import {
  automationSettingsSchema, WAKEUP_FAILURE_FALLBACK, wakeupFailureSummary
} from '../src/shared/automationTypes'
import type { AutomationHistoryEntry, PersistedCreditState } from '../src/shared/automationTypes'
import { APP_VERSION } from '../src/shared/version'

const dirs: string[] = []
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'automation-config-fixture-'))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

test('legacy config parses with automation off and does not make a fresh install look upgraded', async () => {
  const userData = await fixture()
  const file = join(userData, 'config.json')
  const settings = {
    resetWakeup: { providers: { codex: false }, excludedAccountIds: [] },
    codexAutoRedeem: { enabled: false, leadMinutes: 180, excludedAccountIds: [] }
  }
  await writeFile(file, '{}')
  expect((await readConfig(userData)).automation).toEqual(settings)
  expect(await readWhatsNewStatus(userData)).toEqual({ version: APP_VERSION, shouldShow: false })
  await writeFile(file, JSON.stringify({ automation: settings }))
  expect(await readWhatsNewStatus(userData)).toEqual({ version: APP_VERSION, shouldShow: false })
  await writeFile(file, JSON.stringify({ preferences: { lastSeenVersion: '0.6.1' } }))
  expect(await readWhatsNewStatus(userData)).toEqual({ version: APP_VERSION, shouldShow: true })
})

test('non-default automation counts as prior configuration and round-trips with other preferences', async () => {
  const userData = await fixture()
  const automation = automationSettingsSchema.parse({
    resetWakeup: { providers: { codex: true }, excludedAccountIds: [' account-fixture '] },
    codexAutoRedeem: { leadMinutes: 30 }
  })
  await updateConfig(userData, config => ({ ...config, automation, preferences: { launchAtLogin: false } }))
  expect(await readConfig(userData)).toMatchObject({ automation, preferences: { launchAtLogin: false } })
  expect(automation.resetWakeup.excludedAccountIds).toEqual(['account-fixture'])
  expect(await readWhatsNewStatus(userData)).toEqual({ version: APP_VERSION, shouldShow: true })
  const automationOnly = await fixture()
  await writeFile(join(automationOnly, 'config.json'), JSON.stringify({ automation }))
  expect(await readWhatsNewStatus(automationOnly)).toEqual({ version: APP_VERSION, shouldShow: true })
  expect(automationSettingsSchema.safeParse({ codexAutoRedeem: { leadMinutes: 45 } }).success).toBe(false)
})

test('drops legacy antigravity and claude wakeup keys without losing the surrounding settings', async () => {
  const userData = await fixture()
  const file = join(userData, 'config.json')
  // SPEC 018 §2.2.4 / SPEC 023 §2.1.1: an upgrade from a build that still had Claude or
  // Antigravity wakeups must parse cleanly and silently keep only the Codex switch.
  await writeFile(file, JSON.stringify({
    automation: {
      resetWakeup: {
        providers: { antigravity: true, codex: true, claude: true },
        excludedAccountIds: [' account-fixture ']
      },
      codexAutoRedeem: { enabled: true, leadMinutes: 60, excludedAccountIds: [] }
    }
  }))
  const automation = (await readConfig(userData)).automation
  expect(automation.resetWakeup.providers).toEqual({ codex: true })
  expect(automation.resetWakeup).not.toHaveProperty('providers.antigravity')
  expect(automation.resetWakeup).not.toHaveProperty('providers.claude')
  expect(automation.resetWakeup.excludedAccountIds).toEqual(['account-fixture'])
  expect(automation.codexAutoRedeem).toMatchObject({ enabled: true, leadMinutes: 60 })
  expect(automationSettingsSchema.safeParse({
    resetWakeup: { providers: { antigravity: true, claude: true } }
  }).success).toBe(true)
})

test('keeps legacy claude history and cooldown rows readable in automation state', async () => {
  const userData = await fixture()
  const now = Date.parse('2030-02-01T00:00:00Z')
  await writeFile(join(userData, 'automation-state.json'), JSON.stringify({
    wakeupCooldowns: {
      'claude:account-fixture:session': { lastAttemptAt: now - 1_000, nextAllowedAt: now + 1_000, consecutiveFailures: 0 }
    },
    creditStates: {},
    history: [{
      id: 'claude-entry', timestamp: new Date(now).toISOString(), kind: 'wakeup',
      provider: 'claude', displayName: 'fixture@example.com', targetLabel: 'Claude Code', outcome: 'failed'
    }]
  }))
  const state = await createAutomationStateStore({ userData, now: () => now }).load()
  expect(state.wakeupCooldowns['claude:account-fixture:session']).toMatchObject({ consecutiveFailures: 0 })
  expect(state.history).toHaveLength(1)
  expect(state.history[0]).toMatchObject({ provider: 'claude', outcome: 'failed' })
})

test('accepts the 「无」 lead option (0) while keeping 180 minutes as the default', async () => {
  expect(automationSettingsSchema.parse({}).codexAutoRedeem).toEqual({
    enabled: false, leadMinutes: 180, excludedAccountIds: []
  })
  expect(automationSettingsSchema.parse({ codexAutoRedeem: { leadMinutes: 0 } }).codexAutoRedeem)
    .toMatchObject({ leadMinutes: 0 })
  expect(automationSettingsSchema.safeParse({ codexAutoRedeem: { leadMinutes: 15 } }).success).toBe(false)

  const userData = await fixture()
  const automation = automationSettingsSchema.parse({ codexAutoRedeem: { enabled: true, leadMinutes: 0 } })
  await updateConfig(userData, config => ({ ...config, automation }))
  expect((await readConfig(userData)).automation.codexAutoRedeem.leadMinutes).toBe(0)
})

test('atomically replaces automation state and prunes only old terminal entries and excess history', async () => {
  const userData = await fixture()
  const now = Date.parse('2030-02-01T00:00:00Z')
  const old = now - 31 * 24 * 60 * 60_000
  const store = createAutomationStateStore({ userData, now: () => now })
  expect(await store.load()).toEqual(emptyAutomationState())
  const credit = (creditId: string, status: PersistedCreditState['status'], updatedAt: number,
    expiresAt = now + 600_000): PersistedCreditState => ({
    status, accountId: 'account-fixture', creditId, displayName: '账号',
    expiresAt: new Date(expiresAt).toISOString(), autoRedeemAt: new Date(expiresAt - 300_000).toISOString(), updatedAt
  })
  const history: AutomationHistoryEntry[] = Array.from({ length: 25 }, (_, i) => ({
    id: `entry-${i}`, timestamp: new Date(now - (25 - i) * 1_000).toISOString(), kind: 'wakeup',
    provider: 'codex', displayName: '账号', targetLabel: '5-Hour', outcome: 'ok'
  }))
  await store.commit({
    wakeupCooldowns: { 'codex:account-fixture:session': { lastAttemptAt: now, nextAllowedAt: now + 1, consecutiveFailures: 0 } },
    creditStates: {
      'account-fixture:old': credit('old', 'cancelled', old, old + 600_000),
      'account-fixture:valid': credit('valid', 'cancelled', old),
      'account-fixture:pending': credit('pending', 'reminded', old),
      'account-fixture:recent': credit('recent', 'redeemed', now)
    },
    history
  })
  const path = join(userData, 'automation-state.json')
  const disk = JSON.parse(await readFile(path, 'utf8'))
  expect(Object.keys(disk.creditStates)).toEqual(['account-fixture:valid', 'account-fixture:pending', 'account-fixture:recent'])
  expect(disk.history.map(({ id }: AutomationHistoryEntry) => id)).toEqual(history.slice().reverse().map(row => row.id))
  expect(await createAutomationStateStore({ userData, now: () => now }).load()).toEqual(disk)
  await store.update(state => ({ ...state, history: [] }))
  expect(JSON.parse(await readFile(path, 'utf8')).history).toEqual([])
  expect(await readdir(userData)).toEqual(['automation-state.json'])
})

test('raises the history cap to 100 entries', () => {
  expect(DEFAULT_HISTORY_LIMIT).toBe(100)
})

test('never resolves inherited object keys to a failure summary', () => {
  for (const code of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    expect(wakeupFailureSummary(code)).toBe(WAKEUP_FAILURE_FALLBACK)
  }
  expect(wakeupFailureSummary('send_timeout')).toBe('发送消息超时')
})

test('whitelists the new history fields, normalizes values and drops everything else', async () => {
  const userData = await fixture()
  const now = Date.parse('2030-02-01T00:00:00Z')
  await writeFile(join(userData, 'automation-state.json'), JSON.stringify({
    wakeupCooldowns: {},
    creditStates: {},
    history: [{
      id: 'typed-entry', timestamp: new Date(now).toISOString(), kind: 'wakeup', provider: 'antigravity',
      displayName: 'u***@example.com', targetLabel: '额度重置自动发消息', outcome: 'failed',
      detail: '发送消息超时', windowLabel: 'Claude & GPT · 5h', trigger: 'retry',
      model: 'openrouter/anthropic/claude-3', durationMs: 1234, nextRetryAt: '2030-02-01T00:05:00Z',
      failureCount: 2, stdout: 'raw-token sk-secret', token: 'sk-secret'
    }, {
      id: 'invalid-entry', timestamp: new Date(now - 1_000).toISOString(), kind: 'wakeup', provider: 'codex',
      displayName: 'u***@example.com', targetLabel: '5-Hour', outcome: 'ok',
      detail: 'sk-rawsecret123456', windowLabel: 'C:\\Users\\me\\.t3', trigger: 'manual',
      model: 'https://evil.example/model', durationMs: 1234.6, nextRetryAt: '12', failureCount: 2.9
    }]
  }))
  const state = await createAutomationStateStore({ userData, now: () => now }).load()

  expect(state.history[0]).toEqual({
    id: 'typed-entry', timestamp: new Date(now).toISOString(), kind: 'wakeup', provider: 'antigravity',
    displayName: 'u***@example.com', targetLabel: '额度重置自动发消息', outcome: 'failed',
    detail: '发送消息超时', windowLabel: 'Claude & GPT · 5h', trigger: 'retry',
    model: 'openrouter/anthropic/claude-3', durationMs: 1234, nextRetryAt: '2030-02-01T00:05:00.000Z',
    failureCount: 2
  })
  expect(state.history[1]).toEqual({
    id: 'invalid-entry', timestamp: new Date(now - 1_000).toISOString(), kind: 'wakeup', provider: 'codex',
    displayName: 'u***@example.com', targetLabel: '5-Hour', outcome: 'ok'
  })
  const persisted = JSON.stringify(state.history)
  expect(persisted).not.toContain('sk-secret')
  expect(persisted).not.toContain('raw-token')
  expect(persisted).not.toContain('sk-rawsecret')
  expect(persisted).not.toContain('evil.example')
  expect(persisted).not.toContain('C:\\\\Users')
  expect(persisted).not.toContain('stdout')
})
