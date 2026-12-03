import { APP_VERSION } from './version'

export interface ReleaseNote {
  version: string
  markdown: string
}

/**
 * Only the current version is bundled. The notice is a one-shot upgrade
 * message: settings no longer keeps a history browser.
 */
export const releaseNote: ReleaseNote = {
  version: APP_VERSION,
  markdown: `
### 自动化设置
- **额度重置后自动发消息：** Antigravity、Codex 和 Claude Code 的短期额度重置后，可自动发一条简短消息，启动新一轮额度计时。
- **Codex 重置券：** 可选提前多久提醒；仍有已用额度时，通常在到期前 5 分钟自动使用。可在右下角提醒或设置中取消本次。
- 所有自动化默认关闭。可按账号排除，并在「自动化设置」中查看最近执行记录。
`.trim(),
}

export function latestReleaseNote(version: string): ReleaseNote | undefined {
  return version === releaseNote.version ? releaseNote : undefined
}
