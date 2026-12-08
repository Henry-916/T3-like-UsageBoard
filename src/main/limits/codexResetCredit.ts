import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type { ConsumeResetCreditOutcome, LimitsProbeContext } from '../../shared/limitsTypes'
import type { DiscoveredAccount } from '../../shared/types'
import { APP_VERSION } from '../../shared/version'
import { cliEnvironment, exchangeCli, record, resolveCli, safeCliHome, text } from './probes/cli'
import { codexAppServerArgs } from './probes/codexLaunch'
import {
  CODEX_APP_SERVER_ARGS, readCodexOAuthSource, withCodexAuthSandbox
} from './probes/codexSandbox'
import { codexResetCredits } from './probes/codex'

const TIMEOUT = 20_000
const FAILED = '暂时无法确认 Codex 重置券结果，请稍后重试。'
const LOGIN = 'Codex 登录凭证已过期，请在 T3 Code 中重新登录后重试'
const OUTCOMES = new Map<unknown, ConsumeResetCreditOutcome>([
  ['reset', 'reset'], ['nothing_to_reset', 'nothingToReset'],
  ['no_credit', 'noCredit'], ['already_redeemed', 'alreadyRedeemed']
])

type Attempt = {
  /** Idempotency key pinned before the first consume, replayed verbatim on an ambiguous retry. */
  key: string
  creditId: string
  accountId?: string
}

async function pathKey(path: string) {
  const full = resolve(path)
  const canonical = await realpath(full).catch(() => full)
  return `path:${process.platform === 'win32' ? canonical.toLowerCase() : canonical}`
}

const signalFor = (ctx: LimitsProbeContext) => AbortSignal.any([ctx.signal, AbortSignal.timeout(TIMEOUT)])

export function createCodexResetCreditConsumer() {
  const tails = new Map<string, Promise<unknown>>()
  const pending = new Map<string, Attempt>()

  return async (account: DiscoveredAccount, ctx: LimitsProbeContext, creditId?: string, exact = false): Promise<ConsumeResetCreditOutcome> => {
    if (account.provider !== 'codex' || !account.enabled) throw new Error('Codex 账号不可用。')
    ctx.signal.throwIfAborted()
    const { source } = await readCodexOAuthSource(account, ctx.readCredential)
    const credential = source?.path ?? account.credentialPaths?.[0]
    const directories = [credential ? dirname(credential) : undefined, account.dataDir]
    const paths = await Promise.all(directories.flatMap(dir => dir ? [pathKey(dir)] : []))
    const keys = [...new Set([
      ...(source?.accountId ? [`oauth:${source.accountId}`] : []),
      ...paths, `account:${account.id}`
    ])]

    // Register all aliases synchronously, so overlapping identities wait without nested locks.
    const wait = Promise.all(keys.map(key => tails.get(key)?.catch(() => undefined)))
    const operation = wait.then(async () => {
      ctx.signal.throwIfAborted()
      const attempts = new Set(keys.flatMap(key => pending.has(key) ? [pending.get(key)!] : []))
      const previous = attempts.values().next().value
      if (attempts.size > 1 ||
          (previous?.accountId && source?.accountId && previous.accountId !== source.accountId)) {
        throw new Error(FAILED)
      }
      // Background use must never replay a different, ambiguous manual attempt.
      if (exact && (!text(creditId) || (previous && previous.creditId !== creditId))) throw new Error(FAILED)
      const forget = (attempt: Attempt) => {
        for (const [key, saved] of pending) if (saved === attempt) pending.delete(key)
      }
      const save = (attempt: Attempt) => {
        for (const key of keys) pending.set(key, attempt)
      }
      const make = (id: string): Attempt => ({ key: randomUUID(), creditId: id,
        ...(source?.accountId ? { accountId: source.accountId } : {}) })
      let selected = previous?.creditId ?? text(creditId)
      let attempt = previous

      // Every local OAuth shape runs in an isolated CODEX_HOME seeded from its own credential.
      let dataDir: string | undefined
      if (!source) {
        dataDir = await safeCliHome(account)
        if (!dataDir) throw new Error(LOGIN, { cause: 'auth_expired' })
      }
      const executable = await resolveCli('codex')
      if (!executable) throw new Error('未找到 Codex CLI。')
      let step = 1
      let requestTimedOut = false
      const submit = async (env: NodeJS.ProcessEnv, args: readonly string[], cwd?: string) => {
        const requestSignal = signalFor(ctx)
        const result = await exchangeCli<ConsumeResetCreditOutcome | false>(
          executable, args, env, requestSignal,
          { id: 1, method: 'initialize', params: { clientInfo: { name: 't3-like-usageboard', version: APP_VERSION } } },
          (frame, send) => {
            if (frame.id !== step) return
            const result = record(frame.result)
            if (!result || frame.error) return false
            if (step === 2) {
              const outcome = result.outcome
              return OUTCOMES.get(outcome) ?? false
            }
            if (step === 1) {
              send({ method: 'initialized' })
              // Resolve an exact ticket before any write, including on keyring accounts.
              if (!selected) {
                step = 3
                send({ id: 3, method: 'account/rateLimits/read', params: null })
                return
              }
            } else {
              const summary = result.rateLimitResetCredits
              const credits = codexResetCredits(record(summary)?.credits ?? summary, true)
              if (credits?.resetCredits === 0) return 'noCredit'
              selected = credits?.nextResetCreditId
              if (!selected) return false
            }
            attempt ??= make(selected)
            save(attempt)
            step = 2
            send({ id: 2, method: 'account/rateLimitResetCredit/consume',
              params: { idempotencyKey: attempt.key, creditId: attempt.creditId } })
          },
          // app-server flushes a refreshed/rotated auth.json before the sandbox cleans up.
          { ...(cwd ? { cwd } : {}), gracefulCloseMs: 1500 }
        )
        requestTimedOut = !result && requestSignal.reason?.name === 'TimeoutError'
        return result
      }
      const outcome = source
        ? await withCodexAuthSandbox(source, { updateCredential: ctx.updateCredential },
            ({ cwd, env }) => submit(env, CODEX_APP_SERVER_ARGS, cwd))
        : // An OS-keyring login uses its own credential store — never force the file store flag.
          await submit(cliEnvironment('CODEX_HOME', dataDir!), codexAppServerArgs({ fileTokenStore: false }))
      if (!outcome) throw new Error(FAILED, {
        cause: requestTimedOut ? 'timeout' : undefined
      })
      if (attempt) forget(attempt)
      return outcome
    })
    for (const key of keys) tails.set(key, operation)
    try {
      return await operation
    } finally {
      for (const key of keys) if (tails.get(key) === operation) tails.delete(key)
    }
  }
}
