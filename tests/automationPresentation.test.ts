import { describe, expect, it } from 'vitest'
import type { AutomationHistoryEntry } from '../src/shared/automationTypes'
import {
  AUTOMATION_CLEAR_CONFIRM_MS, automationDurationDetail, automationHistoryAction, automationHistoryGroups,
  automationHistoryMatches, automationHistoryMatchesAction, automationHistoryNote, automationHistoryTimestamp,
  automationHistoryTitle
} from '../src/renderer/automationPresentation'

/** A local wall-clock moment, so the expectations hold in every timezone. */
const at = (year: number, month: number, day: number, hour = 9, minute = 0, second = 0) =>
  new Date(year, month - 1, day, hour, minute, second).toISOString()

function entry(patch: Partial<AutomationHistoryEntry> = {}): AutomationHistoryEntry {
  return {
    id: 'history-1',
    timestamp: at(2026, 12, 8, 10, 30),
    kind: 'wakeup',
    provider: 'antigravity',
    displayName: 'user@example.com',
    targetLabel: 'Gemini · 5h',
    outcome: 'ok',
    ...patch
  }
}

describe('execution history presentation', () => {
  it('groups runs by local day, newest first', () => {
    const entries = [
      entry({ id: 'a', timestamp: at(2026, 12, 8, 19, 0) }),
      entry({ id: 'b', timestamp: at(2026, 12, 8, 8, 15) }),
      entry({ id: 'c', timestamp: at(2026, 12, 8, 7, 0), outcome: 'failed' }),
      entry({ id: 'd', timestamp: at(2026, 12, 7, 22, 0) }),
      entry({ id: 'e', timestamp: at(2026, 12, 6, 12, 0) }),
      entry({ id: 'f', timestamp: at(2025, 12, 31, 23, 59) })
    ]
    const groups = automationHistoryGroups(entries, new Date(2026, 11, 8, 20, 0).getTime())

    expect(groups.map((group) => group.label)).toEqual(['今天', '昨天', '12-06', '2025-12-31'])
    expect(groups.map((group) => group.key)).toEqual(['2026-12-08', '2026-12-07', '2026-12-06', '2025-12-31'])
    expect(groups.map((group) => group.entries.length)).toEqual([3, 1, 1, 1])
    expect(groups[0].entries.map((item) => item.id)).toEqual(['a', 'b', 'c'])
  })

  it('filters on the stored outcome, so a delivered reminder counts as 成功', () => {
    const ok = entry({ outcome: 'ok' })
    const reminded = entry({ kind: 'codex_credit_remind', outcome: 'ok' })
    const failed = entry({ outcome: 'failed' })
    const skipped = entry({ outcome: 'skipped' })
    const cancelled = entry({ outcome: 'cancelled' })

    expect([ok, reminded, failed, skipped, cancelled].filter((item) => automationHistoryMatches(item, 'all')))
      .toHaveLength(5)
    expect([ok, reminded, failed, skipped, cancelled].filter((item) => automationHistoryMatches(item, 'ok')))
      .toEqual([ok, reminded])
    expect([ok, reminded, failed, skipped, cancelled].filter((item) => automationHistoryMatches(item, 'failed')))
      .toEqual([failed])
  })

  it('matches action filter categories for Codex and Antigravity runs', () => {
    const redeem = entry({ kind: 'codex_credit_redeem', provider: 'codex', windowLabel: '自动重置' })
    const cancel = entry({ kind: 'codex_credit_cancel', provider: 'codex', windowLabel: '自动重置', outcome: 'cancelled' })
    const codexWeekly = entry({ kind: 'wakeup', provider: 'codex', windowLabel: 'Weekly' })
    const gemini = entry({ kind: 'wakeup', provider: 'antigravity', windowLabel: 'Gemini · Weekly' })
    const geminiArgon = entry({ kind: 'wakeup', provider: 'antigravity', windowLabel: 'Gemini Argon · Weekly' })
    const claudeGpt = entry({ kind: 'wakeup', provider: 'antigravity', windowLabel: 'Claude & GPT · Weekly' })
    const all = [redeem, cancel, codexWeekly, gemini, geminiArgon, claudeGpt]

    expect(all.filter((item) => automationHistoryMatchesAction(item, 'all'))).toHaveLength(6)
    expect(all.filter((item) => automationHistoryMatchesAction(item, 'codex-redeem'))).toEqual([redeem, cancel])
    expect(all.filter((item) => automationHistoryMatchesAction(item, 'codex-weekly'))).toEqual([codexWeekly])
    expect(all.filter((item) => automationHistoryMatchesAction(item, 'antigravity-gemini'))).toEqual([gemini, geminiArgon])
    expect(all.filter((item) => automationHistoryMatchesAction(item, 'antigravity-claude-gpt'))).toEqual([claudeGpt])
  })

  it('leads with the window label and falls back to Weekly or 自动重置', () => {
    expect(automationHistoryTitle(entry({ windowLabel: 'Gemini · Weekly' }))).toBe('Gemini · Weekly')
    expect(automationHistoryTitle(entry({ kind: 'wakeup' }))).toBe('Weekly')
    expect(automationHistoryTitle(entry({ kind: 'codex_credit_redeem' }))).toBe('自动重置')
  })

  it('names the action, including the retry attempt', () => {
    expect(automationHistoryAction(entry({ kind: 'wakeup', trigger: 'transition' }))).toBe('自动唤醒')
    expect(automationHistoryAction(entry({ kind: 'wakeup', trigger: 'retry' }))).toBe('自动唤醒 · 重试')
    expect(automationHistoryAction(entry({ kind: 'codex_credit_redeem' }))).toBe('自动重置')
    expect(automationHistoryAction(entry({ kind: 'codex_credit_remind' }))).toBe('到期提醒')
    expect(automationHistoryAction(entry({ kind: 'codex_credit_cancel' }))).toBe('取消自动重置')
  })

  it('formats the spelled-out duration for the expanded detail', () => {
    expect(automationDurationDetail(18_400)).toBe('18.4 秒')
    expect(automationDurationDetail(2_000)).toBe('2 秒')
    expect(automationDurationDetail(640)).toBe('0.6 秒')
    expect(automationDurationDetail(undefined)).toBe('')
  })

  it('folds the retry time into a failed note without inventing detail', () => {
    const failed = { kind: 'wakeup', outcome: 'failed', detail: '登录已失效' } as const
    expect(automationHistoryNote(entry({ ...failed, failureCount: 1, nextRetryAt: at(2026, 12, 8, 19, 0) })))
      .toBe('登录已失效，19:00 自动重试')
    expect(automationHistoryNote(entry({ ...failed, failureCount: 3, nextRetryAt: at(2026, 12, 8, 19, 0) })))
      .toBe('登录已失效（连续失败 3 次，19:00 后恢复）')
    expect(automationHistoryNote(entry({ ...failed }))).toBe('登录已失效')
    expect(automationHistoryNote(entry({ ...failed, detail: undefined, nextRetryAt: at(2026, 12, 8, 19, 0) })))
      .toBe('19:00 自动重试')
    expect(automationHistoryNote(entry({ outcome: 'ok', detail: '已重置额度，剩余 2 张' }))).toBe('已重置额度，剩余 2 张')
    expect(automationHistoryNote(entry({ outcome: 'ok' }))).toBe('')
  })

  it('prints the exact local timestamp down to the second', () => {
    expect(automationHistoryTimestamp(at(2026, 12, 3, 19, 4, 5))).toBe('2026-12-03 19:04:05')
    expect(automationHistoryTimestamp('not-a-date')).toBe('')
  })

  it('resets a pending clear confirmation after four seconds', () => {
    expect(AUTOMATION_CLEAR_CONFIRM_MS).toBe(4_000)
  })
})
