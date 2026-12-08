/**
 * Account switch failures that may be shown word for word.
 *
 * Kept in its own module so the tray panel can explain a failed switch without
 * pulling in the accounts and settings dialogs.
 */
export const rollbackFailed = '切换失败，且无法恢复原凭证或项目缓存。请停止操作并使用备份恢复。'

const switchErrors = new Set([
  rollbackFailed,
  '应用未能重启，已恢复原账号。',
  '无法写入新凭证，已恢复原账号。',
  '无法确认或备份当前账号，未切换。',
  '无法验证目标凭证或关闭对应应用，未切换。',
  '目标账号或凭证不可用，请刷新后重试。',
  '无法读取目标账号凭证。',
  '默认凭证或项目缓存路径不安全，未切换。',
  '当前无法切换账号。',
  '正在切换账号，请稍候。'
])

export function accountSwitchErrorMessage(error: unknown): string {
  const message = error instanceof Error
    ? error.message.replace(/^Error invoking remote method 'usage:switch-account': (?:Error: )?/, '')
    : ''
  return switchErrors.has(message) ? message : '无法切换账号。请确认本机登录状态后再试。'
}
