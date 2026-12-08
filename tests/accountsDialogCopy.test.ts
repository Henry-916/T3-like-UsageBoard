import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  AddAccountForm, claudeDirectoryHint, claudeSyncCopy
} from '../src/renderer/components/AccountsDialog'
import type { createAccountLoginSession } from '../src/renderer/accountLoginSession'
import type { AccountLoginState, ClaudeStatusLineStatus } from '../src/shared/limitsTypes'

const displayName = 'claude-user@example.com'

function status(state: ClaudeStatusLineStatus['state']): ClaudeStatusLineStatus {
  return { state, configDir: '/fake/claude', hasUpstream: false, hasSnapshot: false }
}

describe('Claude quota sync copy', () => {
  it('names the button, tooltip and accessible label for every sync state', () => {
    expect(claudeSyncCopy(status('active'), displayName, false, '')).toEqual({
      label: '关闭同步',
      title: '关闭额度同步并恢复原有配置',
      aria: `关闭 ${displayName} 的额度同步`
    })
    expect(claudeSyncCopy(status('not_configured'), displayName, false, '')).toEqual({
      label: '开启同步',
      title: '开启后自动同步 Claude Code 额度，不影响原有状态栏',
      aria: `开启 ${displayName} 的额度同步`
    })
    expect(claudeSyncCopy(status('overridden'), displayName, false, '')).toEqual({
      label: '开启同步',
      title: '状态栏配置有变动，点击可重新同步额度',
      aria: `开启 ${displayName} 的额度同步`
    })
  })

  it('shows the working label and puts a sync failure in the tooltip', () => {
    expect(claudeSyncCopy(status('active'), displayName, true, '').label).toBe('处理中…')
    expect(claudeSyncCopy(status('active'), displayName, true, '').aria).toBe(`关闭 ${displayName} 的额度同步`)
    expect(claudeSyncCopy(status('active'), displayName, false, '同步开关更新失败，请稍后重试。').title)
      .toBe('同步开关更新失败，请稍后重试。')
  })

  it('explains the Claude directory when adding a local account', () => {
    const state: AccountLoginState = {
      phase: 'succeeded', flowId: 'flow', provider: 'claude', authorizationUrl: null, message: null
    }
    // Effects never run on the server, so the form only reads the snapshot handed to it.
    const login = {
      connect: vi.fn(),
      clearFeedback: vi.fn(),
      getSnapshot: () => ({ state, cancelling: false, submitting: false, error: '' }),
      subscribe: () => () => undefined,
      start: vi.fn(),
      submit: vi.fn(),
      cancel: vi.fn()
    } as unknown as ReturnType<typeof createAccountLoginSession>

    const html = renderToStaticMarkup(createElement(AddAccountForm, {
      busy: false,
      onCancel: vi.fn(),
      login,
      snapshot: login.getSnapshot(),
      addKey: vi.fn(async () => undefined),
      addDirectory: vi.fn(async () => undefined)
    }))

    expect(claudeDirectoryHint)
      .toBe('选择本机 Claude 配置目录（通常为 ~/.claude），开启同步后会在你使用 Claude Code 时自动更新额度。')
    expect(html).toContain(`<p class="text-subtle">${claudeDirectoryHint}</p>`)
  })
})
