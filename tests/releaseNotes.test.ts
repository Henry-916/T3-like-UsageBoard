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
    expect(note?.markdown).toContain('右上角 `×` 和 `Esc` 都会退回上一层')
    expect(note?.markdown).toContain('当前筛选范围内的模型优先')
    expect(note?.markdown).toContain('跟踪最新正式版')
    expect(note?.markdown).toContain('Antigravity 周额度耗尽')
  })

  it('never falls back to an older bundled history', () => {
    expect(latestReleaseNote('99.9.9')).toBeUndefined()
    expect(latestReleaseNote('0.5.4')).toBeUndefined()
  })
})
