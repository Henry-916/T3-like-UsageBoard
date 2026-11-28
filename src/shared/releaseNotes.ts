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
### 新增
- **按小时和天查看明细：** 点击明细表的时间行，查看该时段的费用、token 和模型明细。天详情还可查看逐小时趋势。可继续打开模型详情或设置价格，再按 \`Esc\` 逐级返回。
- **自定义价格联想：** 新增价格时从用量记录中搜索模型，优先列出未定价模型，并校验模型 ID。历史已保存的价格仍可编辑。

### 优化
- **缓存单价显示更准确：** 未声明的缓存单价留空或显示为 \`—\`，费用计算不变。模型详情的单价表头统一使用 \`US$/M\`。
- **账号管理顺序统一：** 列表和添加账号下拉与「账号」页一致，按 Codex、Claude Code、OpenCode、Antigravity 排列。
`.trim(),
}

export function latestReleaseNote(version: string): ReleaseNote | undefined {
  return version === releaseNote.version ? releaseNote : undefined
}
