import { useState, type ReactNode } from 'react'
import type { AutomationHistoryEntry, PendingAutoRedeem } from '../../shared/automationTypes'
import { automationPendingKey } from '../automationPresentation'

/**
 * Dev-only example data for the automation history page. This module is
 * reached exclusively through a statically folded `import.meta.env.DEV`
 * branch, so production builds drop it (and these fixtures) entirely.
 */

export interface AutomationPreviewFeed {
  pending: PendingAutoRedeem[]
  history: AutomationHistoryEntry[]
}

const minute = 60_000
const iso = (value: number) => new Date(value).toISOString()

/** One pending credit and six runs covering every action and outcome. */
export function exampleAutomationFeed(now = Date.now()): AutomationPreviewFeed {
  return {
    pending: [{
      accountId: 'example-codex',
      accountKey: 'codex:preview@example.com',
      displayName: 'preview@example.com',
      creditId: 'example-credit',
      expiresAt: iso(now + 58 * minute),
      autoRedeemAt: iso(now + 53 * minute)
    }],
    history: [
      {
        id: 'example-wakeup-ok', timestamp: iso(now - 2 * minute), kind: 'wakeup', provider: 'antigravity',
        displayName: 'preview@example.com', targetLabel: 'Antigravity', outcome: 'ok'
      },
      {
        id: 'example-remind-ok', timestamp: iso(now - 34 * minute), kind: 'codex_credit_remind', provider: 'codex',
        displayName: 'team@example.com', targetLabel: 'Codex 5-Hour', outcome: 'ok'
      },
      {
        id: 'example-redeem-skipped', timestamp: iso(now - 41 * minute), kind: 'codex_credit_redeem', provider: 'codex',
        displayName: 'ops@example.com', targetLabel: 'Codex 5-Hour', outcome: 'skipped'
      },
      {
        id: 'example-redeem-ok', timestamp: iso(now - 3 * 60 * minute), kind: 'codex_credit_redeem', provider: 'codex',
        displayName: 'preview@example.com', targetLabel: 'Codex Weekly', outcome: 'ok'
      },
      {
        id: 'example-wakeup-failed', timestamp: iso(now - 5 * 60 * minute), kind: 'wakeup', provider: 'claude',
        displayName: 'team@example.com', targetLabel: 'Claude Code', outcome: 'failed'
      },
      {
        id: 'example-cancel', timestamp: iso(now - 26 * 60 * minute), kind: 'codex_credit_cancel', provider: 'codex',
        displayName: 'ops@example.com', targetLabel: 'Codex 5-Hour', outcome: 'cancelled'
      }
    ]
  }
}

/** Local-only cancellation: drop the example credit and append a cancelled run. */
export function cancelExampleCredit(
  feed: AutomationPreviewFeed,
  credit: PendingAutoRedeem,
  now = Date.now()
): AutomationPreviewFeed {
  const key = automationPendingKey(credit)
  // A repeat (or stale) click must not append a second cancelled row.
  if (!feed.pending.some((entry) => automationPendingKey(entry) === key)) return feed
  const cancelled: AutomationHistoryEntry = {
    id: `example-cancel-${now}`,
    timestamp: iso(now),
    kind: 'codex_credit_cancel',
    provider: 'codex',
    displayName: credit.displayName,
    targetLabel: 'Codex 5-Hour',
    outcome: 'cancelled'
  }
  return {
    pending: feed.pending.filter((entry) => automationPendingKey(entry) !== key),
    history: [cancelled, ...feed.history].slice(0, 20)
  }
}

/**
 * Wraps the history page with a local sample-data toggle. Everything here is
 * component state; no IPC, persistence or scheduler call is ever made.
 */
export function AutomationHistoryPreview({ renderExample, children }: {
  renderExample: (feed: AutomationPreviewFeed, cancel: (credit: PendingAutoRedeem) => void) => ReactNode
  children?: ReactNode
}) {
  const [previewing, setPreviewing] = useState(false)
  const [feed, setFeed] = useState(exampleAutomationFeed)

  function toggle() {
    if (!previewing) setFeed(exampleAutomationFeed())
    setPreviewing(!previewing)
  }

  const cancel = (credit: PendingAutoRedeem) => setFeed((current) => cancelExampleCredit(current, credit))

  return (
    <>
      <div className="flex justify-end">
        <button type="button" aria-pressed={previewing} data-active={previewing} onClick={toggle}
          className="rounded-md border border-dashed border-[#2b2b2b] bg-transparent px-2 py-0.5 text-[11px] leading-relaxed text-[color:var(--color-subtle)] hover:border-[#3f3f46] hover:text-[color:var(--color-ink)] data-[active=true]:border-solid data-[active=true]:border-[#3f3f46] data-[active=true]:text-[color:var(--color-ink)]">
          {previewing ? '退出示例' : '预览示例'}
        </button>
      </div>
      {previewing ? renderExample(feed, cancel) : children}
    </>
  )
}
