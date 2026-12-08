import { join } from 'node:path'
import type { ClaudeStatusLineSnapshot, ClaudeStatusLineService } from '../../accounts/claudeStatusLine'
import { claudeDirHash } from '../../accounts/claudeStatusLine'
import { credentialEmail } from '../../accounts/identities'
import type { LimitsProbeContext, LimitsProbeResult, LimitWindow } from '../../../shared/limitsTypes'
import type { DiscoveredAccount } from '../../../shared/types'
import { clamp, fingerprint, number, record, safeCliHome, text } from './cli'

/**
 * Pure-local Claude Code usage probe (SPEC 018 §2.2.2): no network, no CLI launch. It reads the
 * latest StatusLine snapshot the bridge captured and zeroes windows whose reset already passed.
 */

type StatusLineSource = Pick<ClaudeStatusLineService, 'getStatus' | 'readSnapshot'>

export interface ClaudeProbeDeps {
  statusLine?: StatusLineSource
  now?: () => number
}

interface WindowSeed extends Omit<LimitWindow, 'usedPercent' | 'resetsAt'> {
  usedPercent: number
  resetsAtMs?: number
}

function resetsAtMs(value: unknown): number | undefined {
  const seconds = number(value)
  if (seconds === undefined || seconds <= 0) return undefined
  return seconds > 1e12 ? seconds : seconds * 1000
}

function addWindow(windows: LimitWindow[], { resetsAtMs: reset, ...seed }: WindowSeed, now: number): void {
  const expired = reset !== undefined && reset <= now
  windows.push({
    ...seed,
    usedPercent: expired ? 0 : clamp(seed.usedPercent),
    ...(!expired && reset !== undefined ? { resetsAt: new Date(reset).toISOString() } : {})
  })
}

function snapshotWindows(snapshot: ClaudeStatusLineSnapshot, now: number): LimitWindow[] {
  const limits = snapshot.rateLimits ?? {}
  const windows: LimitWindow[] = []
  const fiveHour = record(limits.five_hour)
  const session = number(fiveHour?.used_percentage)
  if (session !== undefined) {
    addWindow(windows, {
      id: 'five_hour', kind: 'session', label: '5-Hour', usedPercent: session,
      resetsAtMs: resetsAtMs(fiveHour?.resets_at), windowDurationMins: 300
    }, now)
  }
  const sevenDay = record(limits.seven_day)
  const weekly = number(sevenDay?.used_percentage)
  if (weekly !== undefined) {
    addWindow(windows, {
      id: 'seven_day', kind: 'weekly', label: 'Weekly', usedPercent: weekly,
      resetsAtMs: resetsAtMs(sevenDay?.resets_at), windowDurationMins: 10080
    }, now)
  }
  const spend = record(limits.spend_limit)
  if (spend) {
    const usedUsd = number(spend.used_usd)
    const limitUsd = number(spend.limit_usd)
    const percent = number(spend.used_percentage) ?? (usedUsd !== undefined && limitUsd !== undefined && limitUsd > 0
      ? usedUsd / limitUsd * 100
      : undefined)
    if (percent !== undefined) {
      addWindow(windows, {
        id: 'monthly_spend', kind: 'monthly', label: 'Monthly spend', usedPercent: percent,
        resetsAtMs: resetsAtMs(spend.resets_at)
      }, now)
    }
  }
  return windows
}

/** Reads the account identity and plan from local Claude files only; never touches the network. */
async function localAccount(
  ctx: LimitsProbeContext, dataDir: string
): Promise<{ identity?: string; plan?: string }> {
  const credential = await ctx.readCredential(join(dataDir, '.credentials.json')).catch(() => undefined)
  const row = record(credential)
  const oauth = record(row?.claudeAiOauth)
  let email = credentialEmail('claude', credential)
  if (!email) {
    const profile = await ctx.readCredential(join(dataDir, '.claude.json')).catch(() => undefined)
    email = credentialEmail('claude', profile)
  }
  if (email) await ctx.reportEmail?.(email)
  return {
    identity: text(oauth?.accountUuid) ?? text(row?.accountUuid) ?? text(oauth?.emailAddress)?.toLowerCase(),
    plan: text(oauth?.subscriptionType)
  }
}

async function probe(
  account: DiscoveredAccount, ctx: LimitsProbeContext, statusLine: StatusLineSource | undefined, now: () => number
): Promise<LimitsProbeResult> {
  try {
    ctx.signal.throwIfAborted()
    const dataDir = await safeCliHome(account)
    if (!dataDir) return { kind: 'unsupported' }
    const local = await localAccount(ctx, dataDir)
    const status = statusLine ? await statusLine.getStatus(dataDir) : undefined
    const snapshot = statusLine ? await statusLine.readSnapshot(dataDir) : undefined
    const windows = snapshot ? snapshotWindows(snapshot, now()) : []
    if (windows.length) {
      const hash = fingerprint(local.identity ?? claudeDirHash(dataDir))
      return { kind: 'ok', windows, ...(hash ? { fingerprint: hash } : {}), ...(local.plan ? { plan: local.plan } : {}) }
    }
    return { kind: 'failed', reason: status?.state === 'active' ? 'statusline_waiting' : 'statusline_unconfigured' }
  } catch {
    return { kind: 'failed' }
  }
}

export function createClaudeProbe(deps: ClaudeProbeDeps = {}) {
  const now = deps.now ?? Date.now
  return (account: DiscoveredAccount, ctx: LimitsProbeContext): Promise<LimitsProbeResult> =>
    probe(account, ctx, deps.statusLine, now)
}

export const probeClaude = createClaudeProbe()
