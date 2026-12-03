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
### 缓存命中率
- **token 视图总计：** 第五项改为「缓存命中率」，无输入时显示 \`—\`；费用视图仍显示「缓存节省」。
- **模型详情趋势：** 费用和 token 趋势图底层新增暗色缓存命中率柱图与右侧百分比轴，0% 与无调用时段一目了然；悬停或用方向键选择时段可同步查看命中率。
`.trim(),
}

export function latestReleaseNote(version: string): ReleaseNote | undefined {
  return version === releaseNote.version ? releaseNote : undefined
}
