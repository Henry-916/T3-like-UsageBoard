import { describe, expect, it } from 'vitest'
import pkg from '../package.json'
import { latestReleaseNote, releaseNote } from '../src/shared/releaseNotes'

describe('release notes', () => {
  it('keeps the packaged version and the single current note in sync', () => {
    expect(pkg.version).toBe('0.6.1')
    expect(releaseNote.version).toBe(pkg.version)
    const note = latestReleaseNote(pkg.version)
    expect(note).toBe(releaseNote)
  })

  it('bundles the v0.6.1 cache hit rate and tray credit changes', () => {
    expect(releaseNote.markdown).toBe([
      '### 缓存命中率',
      '- **token 视图总计：** 第五项改为「缓存命中率」，无输入时显示 `—`；费用视图仍显示「缓存节省」。',
      '- **模型明细表：** 最右侧新增可排序的「缓存命中率」列（无输入项置底），将「占比」列调整至数值列最左侧，并修复切换排序列时数值高亮与表头不一致的问题。',
      '- **模型详情趋势：** 费用和 token 趋势图底层新增同款青绿缓存命中率面积曲线与右侧百分比轴，空档不画底线；悬停或用方向键选择时段可同步查看命中率。',
      '',
      '### 托盘面板',
      '- **重置券过期提示：** 悬停 Codex 重置券角标直接显示张数与剩余过期时间（如 `N张重置券 · M天H小时后过期`）。'
    ].join('\n'))
  })

  it('never falls back to an older bundled history', () => {
    expect(latestReleaseNote('99.9.9')).toBeUndefined()
    expect(latestReleaseNote('0.6.0')).toBeUndefined()
  })
})
