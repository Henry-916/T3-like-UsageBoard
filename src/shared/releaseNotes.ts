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
- **模型详情趋势：** 费用和 token 趋势图均叠加青绿色缓存命中率虚线，右轴显示百分比。悬停或用方向键选择时段，即可查看该时段的命中率。
`.trim(),
}

export function latestReleaseNote(version: string): ReleaseNote | undefined {
  return version === releaseNote.version ? releaseNote : undefined
}
