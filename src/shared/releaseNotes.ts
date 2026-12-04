import { APP_VERSION } from './version'

export interface ReleaseNote {
  version: string
  markdown: string
}

/**
 * Only the current version is bundled. It can be revisited from settings
 * without affecting the one-shot upgrade notice.
 */
export const releaseNote: ReleaseNote = {
  version: APP_VERSION,
  markdown: `
### 统一设置
- 顶栏「设置」集中管理账号、模型价格、自动化和软件更新。「关于与更新」可回看当版更新日志。

### 自动化设置
- **自动唤醒：** Antigravity、Codex 和 Claude Code 的短期额度重置后，可自动发一条短消息，启动新一轮额度计时。
- **Codex 重置券：** 仍有已用额度时，通常在到期前 5 分钟自动使用。提前提醒可设为「无」；已提醒的券仍可在提醒窗或设置里取消本次。
- 自动化默认关闭，可指定参与账号，并查看最近 20 条执行记录。
`.trim(),
}

export function latestReleaseNote(version: string): ReleaseNote | undefined {
  return version === releaseNote.version ? releaseNote : undefined
}
