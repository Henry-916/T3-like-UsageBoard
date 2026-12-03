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

  it('bundles the two v0.6.1 cache hit rate changes', () => {
    expect(releaseNote.markdown).toBe([
      '### 缓存命中率',
      '- **token 视图总计：** 第五项改为「缓存命中率」，无输入时显示 `—`；费用视图仍显示「缓存节省」。',
      '- **模型详情趋势：** 费用和 token 趋势图底层新增暗色缓存命中率柱图与右侧百分比轴，0% 与无调用时段一目了然；悬停或用方向键选择时段可同步查看命中率。'
    ].join('\n'))
  })

  it('never falls back to an older bundled history', () => {
    expect(latestReleaseNote('99.9.9')).toBeUndefined()
    expect(latestReleaseNote('0.6.0')).toBeUndefined()
  })
})
