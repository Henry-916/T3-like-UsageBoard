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
- **按小时和天查看明细：** 点击时间行查看该时段的费用、token 和模型明细，天详情顶部显示逐小时趋势。点开模型只看该时段用量；关闭价格设置或模型详情时，右上角 \`×\` 和 \`Esc\` 都会退回上一层。
- **自定义价格联想：** 点击模型 ID 输入框即可查看近 92 天出现过的模型，无需点下拉箭头。当前筛选范围内的模型优先，每组先列未定价项，再按 token 用量从多到少排列。新增模型 ID 须校验，历史已保存的价格仍可编辑。

### 优化
- **缓存单价显示更准确：** 未声明的缓存单价留空或显示为 \`—\`，费用计算不变。模型详情的单价表头统一使用 \`US$/M\`。
- **账号管理顺序统一：** 列表和添加账号下拉与「账号」页一致，按 Codex、Claude Code、OpenCode、Antigravity 排列。

### 修复
- **长驻后台时不再停留在旧版更新：** 后台复检会跟踪最新正式版，下载前也会在检查结果过旧时重新核对。
- **Antigravity 周额度耗尽时不再显示空白额度条：** 对应的 5 小时窗口与 Codex、Claude 一样显示 \`0%\`，并在可确定恢复时间时显示周重置倒计时。
`.trim(),
}

export function latestReleaseNote(version: string): ReleaseNote | undefined {
  return version === releaseNote.version ? releaseNote : undefined
}
