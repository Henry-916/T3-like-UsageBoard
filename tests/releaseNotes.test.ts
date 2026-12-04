import { describe, expect, it } from 'vitest'
import pkg from '../package.json'
import { latestReleaseNote, releaseNote } from '../src/shared/releaseNotes'

describe('release notes', () => {
  it('keeps the packaged version and the single current note in sync', () => {
    expect(pkg.version).toBe('0.7.0')
    expect(releaseNote.version).toBe(pkg.version)
    const note = latestReleaseNote(pkg.version)
    expect(note).toBe(releaseNote)
  })

  it('announces unified settings and both opt-in automation features', () => {
    for (const text of ['### 统一设置', '关于与更新', '### 自动化设置', '自动唤醒', 'Codex 重置券', '到期前 5 分钟', '默认关闭']) {
      expect(releaseNote.markdown).toContain(text)
    }
  })

  it('never falls back to an older bundled history', () => {
    expect(latestReleaseNote('99.9.9')).toBeUndefined()
    expect(latestReleaseNote('0.6.1')).toBeUndefined()
  })
})
