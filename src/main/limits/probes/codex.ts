import type { LimitsProbeContext, LimitsProbeResult, LimitWindow } from '../../../shared/limitsTypes'
import type { DiscoveredAccount } from '../../../shared/types'
import { APP_VERSION } from '../../../shared/version'
import { clamp, cliEnvironment, exchangeCli, fingerprint, iso, number, record, resolveProbeCli, safeCliHome, text } from './cli'
import { codexAppServerArgs } from './codexLaunch'
import { CODEX_APP_SERVER_ARGS, readCodexOAuthSource, withCodexAuthSandbox } from './codexSandbox'

const WEEK = 7 * 24 * 60
const MONTH = 30 * 24 * 60

const PLANS = new Map([
  ['free', 'Free'], ['go', 'Go'], ['plus', 'Plus'], ['pro', 'Pro 200'],
  ['prolite', 'Pro 100'], ['promax', 'Pro 500'], ['self_serve_business_prolite', 'Business Premium'],
  ['team', 'Business'], ['self_serve_business_usage_based', 'Business'], ['business', 'Business'],
  ['ent26', 'Enterprise'], ['enterprise_cbp_automation', 'Enterprise'],
  ['enterprise_cbp_usage_based', 'Enterprise'], ['enterprise', 'Enterprise'],
  ['edu', 'Edu'], ['edu_plus', 'Edu'], ['edu_pro', 'Edu']
])

export function codexPlanLabel(planType: string | undefined): string | undefined {
  if (!planType?.trim()) return
  if (planType === 'unknown') return 'ChatGPT Subscription'
  const name = PLANS.get(planType)
  return name ? `ChatGPT ${name} Subscription` : planType
}

export function codexResetCredits(value: unknown, cli: boolean) {
  if (!Array.isArray(value)) return
  const now = Date.now()
  const available = value.flatMap(raw => {
    const credit = record(raw)
    if (credit?.status !== 'available' ||
        credit[cli ? 'resetType' : 'reset_type'] !== (cli ? 'codexRateLimits' : 'codex_rate_limits')) return []
    const expires = cli ? (number(credit.expiresAt) ?? 0) * 1000 : Date.parse(text(credit.expires_at) ?? '')
    return expires > now && iso(expires) ? [{ expires, id: text(credit.id) }] : []
  }).sort((a, b) => a.expires - b.expires)
  const first = available[0]
  return { resetCredits: available.length,
    ...(first ? { resetCreditsExpiresAt: iso(first.expires) } : {}),
    ...(first?.id ? { nextResetCreditId: first.id } : {}) }
}

function epoch(value: unknown): string | undefined {
  const seconds = number(value)
  if (seconds !== undefined && seconds > 0) return iso(seconds * 1000)
}

function window(id: string, raw: unknown, fallbackMins: number, cli: boolean): LimitWindow | undefined {
  const row = record(raw)
  const used = number(cli ? row?.usedPercent : row?.used_percent)
  if (used === undefined) return
  const minutes = cli ? number(row?.windowDurationMins) : (number(row?.limit_window_seconds) ?? 0) / 60
  const windowDurationMins = minutes && minutes > 0 ? minutes : fallbackMins
  const kind = windowDurationMins >= MONTH ? 'monthly' : windowDurationMins >= WEEK ? 'weekly' : 'session'
  const resetsAt = epoch(cli ? row?.resetsAt : row?.reset_at)
  return { id, kind, label: kind === 'monthly' ? 'Monthly' : kind === 'weekly' ? 'Weekly' : '5-Hour',
    usedPercent: clamp(used), windowDurationMins, ...(resetsAt ? { resetsAt } : {}) }
}

function windowsFrom(snapshot: Record<string, unknown>, plan: string | undefined, cli: boolean): LimitWindow[] {
  const windows = [
    window('primary', snapshot[cli ? 'primary' : 'primary_window'], plan === 'free' || plan === 'go' ? MONTH : 300, cli),
    window('secondary', snapshot[cli ? 'secondary' : 'secondary_window'], WEEK, cli)
  ].filter((row): row is LimitWindow => !!row)
  const individual = record(snapshot.individualLimit)
  const remaining = number(individual?.remainingPercent)
  if (cli && remaining !== undefined) {
    const resetsAt = epoch(individual?.resetsAt)
    windows.push({ id: 'individual', kind: 'monthly', label: 'Monthly credit limit',
      usedPercent: clamp(100 - remaining), ...(resetsAt ? { resetsAt } : {}) })
  }
  return windows
}

/**
 * One `codex app-server` exchange: initialize, announce readiness, then read the Codex rate
 * limits. `unavailable` is what a missing subscription reads as for this account shape.
 */
async function readRateLimits(
  executable: string, args: readonly string[], env: NodeJS.ProcessEnv, ctx: LimitsProbeContext, unavailable: LimitsProbeResult,
  cwd?: string, accountId?: string
): Promise<LimitsProbeResult> {
  let step = 1
  return await exchangeCli<LimitsProbeResult>(
    executable, args, env, ctx.signal,
    { id: 1, method: 'initialize', params: { clientInfo: { name: 't3-like-usageboard', version: APP_VERSION } } },
    (frame, send) => {
      if (frame.id !== step) return
      const result = record(frame.result)
      if (!result || frame.error) return { kind: 'failed' }
      if (step === 1) {
        step = 2
        send({ method: 'initialized' })
        send({ id: 2, method: 'account/rateLimits/read', params: null })
        return
      }
      const snapshot = record(record(result.rateLimitsByLimitId)?.codex) ?? record(result.rateLimits)
      if (!snapshot) return { kind: 'failed' }
      if (snapshot.limitId && snapshot.limitId !== 'codex') return unavailable
      const plan = text(snapshot.planType)
      const windows = windowsFrom(snapshot, plan, true)
      if (!windows.length) return snapshot.primary != null || snapshot.secondary != null
        ? { kind: 'failed' } : unavailable
      const hash = fingerprint(text(result.accountId) ?? accountId)
      const summary = record(result.rateLimitResetCredits)
      const advertised = number(summary?.availableCount)
      const credits = codexResetCredits(summary?.credits ?? result.rateLimitResetCredits, true)
      const label = codexPlanLabel(plan)
      return { kind: 'ok', windows, ...(label ? { plan: label } : {}), ...(hash ? { fingerprint: hash } : {}),
        ...(credits ?? (advertised !== undefined ? { resetCredits: Math.max(0, Math.floor(advertised)) } : {})) }
    },
    // Let app-server flush a refreshed auth.json before the sandbox is torn down.
    { ...(cwd ? { cwd } : {}), gracefulCloseMs: 1500 }
  ) ?? { kind: 'failed' }
}

export async function probeCodex(account: DiscoveredAccount, ctx: LimitsProbeContext): Promise<LimitsProbeResult> {
  try {
    const { source, apiKeyOnly } = await readCodexOAuthSource(account, ctx.readCredential)
    if (!source && (apiKeyOnly || ctx.manualApiKey)) return { kind: 'unsupported' }
    if (ctx.signal.aborted) return { kind: 'failed' }
    const unavailable: LimitsProbeResult = source ? { kind: 'failed' } : { kind: 'unsupported' }
    const executable = await resolveProbeCli('codex')
    if (!executable) return unavailable
    if (source) {
      // Every local OAuth shape (native, profiles, manual directory, encrypted snapshot) runs in
      // an isolated CODEX_HOME and CAS-writes any refreshed auth.json back to its source file.
      return await withCodexAuthSandbox(source, { updateCredential: ctx.updateCredential },
        ({ cwd, env }) => readRateLimits(executable, CODEX_APP_SERVER_ARGS, env, ctx, unavailable, cwd, source.accountId))
    }
    // No local file token (e.g. an OS-keyring login): only the account's own CODEX_HOME may be used,
    // and its own credential store applies — never force the file store flag.
    const dataDir = await safeCliHome(account)
    if (!dataDir) return { kind: 'unsupported' }
    return await readRateLimits(executable, codexAppServerArgs({ fileTokenStore: false }),
      cliEnvironment('CODEX_HOME', dataDir), ctx, unavailable)
  } catch { return { kind: 'failed' } }
}
