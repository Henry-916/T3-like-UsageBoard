import { describe, expect, it } from 'vitest'
import pkg from '../package.json'
import { latestReleaseNote, releaseNote } from '../src/shared/releaseNotes'

describe('release notes', () => {
  it('keeps the packaged version and the single current note in sync', () => {
    expect(pkg.version).toBe('0.6.0')
    expect(releaseNote.version).toBe(pkg.version)
    const note = latestReleaseNote(pkg.version)
    expect(note).toBe(releaseNote)
    expect(note?.markdown).toContain('### 新增')
    expect(note?.markdown).toContain('按小时和天查看明细')
    expect(note?.markdown).toContain('自定义价格联想')
    expect(note?.markdown).toContain('US$/M')
    expect(note?.markdown).toContain('弹窗原生叠放')
    expect(note?.markdown).toContain('`×` 或 `Esc` 逐层关闭，露出下一层或回到主界面')
    expect(note?.markdown).toContain('在模型详情中切换模型')
    expect(note?.markdown).toContain('点击模型名展开列表（无下拉箭头）')
    expect(note?.markdown).toContain('当前范围内的模型优先')
    expect(note?.markdown).toContain('继续检查最新正式版')
    expect(note?.markdown).toContain('Antigravity 周额度耗尽')
    const optimizations = note?.markdown.split('### 优化')[1]?.split('### 修复')[0]
    expect(optimizations).toContain('提前预热')
    expect(optimizations).toContain('并行扫盘')
    expect(optimizations).toContain('常驻内存，按提供方分片异步落盘')
    expect(optimizations).toContain('不重绘折线图')
    expect(optimizations).toContain('账号额度逐步显示')
    expect(optimizations).toContain('顶栏刷新同时更新用量和额度')
    expect(optimizations).toContain('内置思源宋体瘦身')
  })

  it('never falls back to an older bundled history', () => {
    expect(latestReleaseNote('99.9.9')).toBeUndefined()
    expect(latestReleaseNote('0.5.4')).toBeUndefined()
  })
})
