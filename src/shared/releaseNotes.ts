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
- **按小时和天查看明细：** 点击时间行查看该时段的费用、token 和模型明细；天详情在汇总和分类占比下方展示逐小时趋势。从时段下钻到模型详情、再打开价格设置时，弹窗原生叠放，保留底层滚动位置和图表。用 \`×\` 或 \`Esc\` 逐层关闭，露出下一层或回到主界面；价格设置的「取消」同理。
- **在模型详情中切换模型：** 点击模型名展开列表（无下拉箭头），即可按当前指标浏览并原地切换同一时段或当前筛选范围内的模型。
- **自定义价格联想：** 点击模型 ID 输入框即可查看近 92 天出现过的模型，无需点下拉箭头。联想随顶栏筛选更新：当前范围内的模型优先，每组先列未定价项，再按对应范围的 token 用量从多到少排列。新增模型 ID 须校验，历史已保存的价格仍可编辑。

### 优化
- **缓存单价显示更准确：** 未声明的缓存单价留空或显示为 \`—\`，费用计算不变。模型详情的单价表头统一使用 \`US$/M\`。
- **账号管理顺序统一：** 列表和添加账号下拉与「账号」页一致，按 Codex、Claude Code、OpenCode、Antigravity 排列。
- **用量首屏和切换更快：** 启动时提前预热用量扫描，四家提供方并行扫盘；扫描缓存常驻内存，按提供方分片异步落盘。切换时间范围时复用模型清单，在同一时段内移动鼠标只移动提示框，不重绘折线图。
- **账号额度逐步显示：** 先完成探测的账号先更新，无需等待最慢的账号。顶栏刷新同时更新用量和额度，按钮只等待当前页的数据。
- **内置思源宋体瘦身：** 保留常用简体中文、界面符号和完整可变字重，大幅缩小字体文件。

### 修复
- **长驻后台时不再停留在旧版更新：** 即使已发现或下载旧更新，后台也会继续检查最新正式版；下载前若检查结果过旧，会先重新核对。
- **Antigravity 周额度耗尽时不再显示空白额度条：** 同一模型家族的 5 小时窗口显示 \`0%\`，并在可确定恢复时间时显示周重置倒计时。
- **Antigravity 额度刷新失败时不再显示推算额度：** 如有上次成功读取的额度，则保留并提示重试。
`.trim(),
}

export function latestReleaseNote(version: string): ReleaseNote | undefined {
  return version === releaseNote.version ? releaseNote : undefined
}
