import { describe, expect, it } from 'vitest'
import { accountSwitchErrorMessage, rollbackFailed } from '../src/renderer/accountSwitchErrors'

describe('account switch errors', () => {
  it('shows known main-process messages word for word', () => {
    expect(accountSwitchErrorMessage(new Error(`Error invoking remote method 'usage:switch-account': Error: ${rollbackFailed}`)))
      .toBe(rollbackFailed)
    expect(accountSwitchErrorMessage(new Error('正在切换账号，请稍候。'))).toBe('正在切换账号，请稍候。')
  })

  it('replaces anything unexpected so paths and internals never reach the UI', () => {
    expect(accountSwitchErrorMessage(new Error('ENOENT: /fake/profile'))).toBe('无法切换账号。请确认本机登录状态后再试。')
    expect(accountSwitchErrorMessage(null)).toBe('无法切换账号。请确认本机登录状态后再试。')
  })
})
