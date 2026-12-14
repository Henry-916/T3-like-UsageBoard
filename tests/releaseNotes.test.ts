import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import pkg from '../package.json'
import { latestReleaseNote, releaseNote, releaseNotes } from '../src/shared/releaseNotes'
import { ReleaseNotesDialog } from '../src/renderer/components/ReleaseNotesDialog'

const historyVersions = ['0.7.3', '0.7.2', '0.7.1', '0.7.0', '0.6.1', '0.6.0', '0.5.4', '0.5.3', '0.5.2', '0.5.1', '0.5.0']
const historyDates = ['2026-12-09', '2026-12-08', '2026-12-08', '2026-12-07', '2026-12-03', '2026-12-03', '2026-11-28', '2026-11-27', '2026-11-26', '2026-11-26', '2026-11-25']

function render(stacked = false): string {
  return renderToStaticMarkup(createElement(ReleaseNotesDialog, { note: releaseNote, onClose: () => {}, stacked }))
}

function firstLine(markdown: string): string {
  return markdown.trim().split(/\r?\n/)[0].replace(/^###\s+/, '').replace(/^-\s+/, '').replace(/\*\*|`/g, '')
}

describe('release notes', () => {
  it('keeps the packaged version and the single current note in sync', () => {
    expect(pkg.version).toBe('0.7.4')
    expect(releaseNote.version).toBe(pkg.version)
    expect(latestReleaseNote(pkg.version)).toBe(releaseNote)
  })

  it('announces the on-demand refresh, clock-hour 24h bins, and Antigravity anti-risk updates in both languages', () => {
    expect(releaseNote.markdown).toBe([
      '### 用量刷新与响应',
      '- 重新打开主面板时立即展示上次缓存的用量与视图状态，并在后台静默同步最新数据；从托盘或最小化恢复且距上次同步满 30 秒时自动刷新。',
      '- 改为按需时间窗扫描并隔离 OpenCode 数据库读取，`24 小时`、`7 天`、`30 天` 及模型详情刷新大幅提速，仅切至更大范围时按需补扫。',
      '- 过去 24 小时视图改为自然整点小时分桶，同一小时内刷新原地更新且时段标题稳定，跨整点自动滚动。',
      '',
      '### Antigravity 与自动唤醒',
      '- 为降低风控风险，移除 Antigravity 自动唤醒（仅保留 Codex 周额度自动唤醒）；非活跃 Antigravity 账号探测改为串行错峰并加入 10 分钟冷却，切号后不再顺带探测其他非活跃账号。',
      '- 修复 Codex 周额度提前重置时未能触发自动唤醒的问题。'
    ].join('\n'))
    expect(releaseNote.markdownEn).toBe([
      '### Usage Refresh & Startup',
      '- Reopening the main window now displays cached usage summaries and view preferences immediately while syncing fresh data in the background; restoring from tray or minimized state automatically refreshes when over 30 seconds have elapsed.',
      '- Switched to on-demand window scanning with isolated OpenCode database reads, accelerating 24-hour, 7-day, 30-day, and model detail refreshes while only scanning wider ranges when requested.',
      '- Aligned the 24-hour view to natural clock-hour bins so refreshes within the same hour update in place with stable labels and roll forward cleanly on the hour.',
      '',
      '### Antigravity & Auto Wakeup',
      '- Removed Antigravity auto-wakeup for account safety (retaining Codex weekly auto-wakeup only), throttled inactive Antigravity probes to staggered serial runs with a 10-minute cooldown, and stopped probing inactive accounts after switching.',
      '- Fixed Codex auto-wakeup missing weekly quota resets that happen earlier than previously scheduled.'
    ].join('\n'))
  })

  it('preserves the archived app-server migration, statusLine capture and agy wakeup', () => {
    const previous = releaseNotes.find(note => note.version === '0.7.1')
    for (const text of [
      '### Antigravity', '`agy usage --json`', '恢复非活跃账号的定点自动唤醒',
      '### Codex', '`codex app-server`', '移除内部接口直调与客户端标识伪装', '补齐沙盒令牌安全回写',
      '### Claude Code', '`statusLine`', '移除自动唤醒与应用内登录'
    ]) {
      expect(previous?.markdown).toContain(text)
    }
  })

  it('never falls back to an older bundled history', () => {
    expect(latestReleaseNote('99.9.9')).toBeUndefined()
    expect(latestReleaseNote('0.7.3')).toBeUndefined()
    expect(latestReleaseNote('0.7.2')).toBeUndefined()
    expect(latestReleaseNote('0.7.1')).toBeUndefined()
    expect(latestReleaseNote('0.7.0')).toBeUndefined()
  })

  it('archives every release newest first with unique versions', () => {
    expect(releaseNotes[0]).toBe(releaseNote)
    expect(releaseNotes.map((note) => note.version)).toEqual([pkg.version, ...historyVersions])
    expect(new Set(releaseNotes.map((note) => note.version)).size).toBe(releaseNotes.length)
    for (const note of releaseNotes) expect(note.markdown.trim()).not.toBe('')
  })

  it('publishes the exact historical dates in descending order', () => {
    const dates = releaseNotes.slice(1).map((note) => note.date)
    expect(dates).toEqual(historyDates)
    expect([...dates].sort().reverse()).toEqual(dates)
  })

  it('renders the current note first with a current tag and every historical note below it', () => {
    const html = render()
    expect(html).toContain('<h3 class="release-notes-version">v0.7.4</h3>')
    expect(html).toContain('<span class="release-notes-current">当前</span>')
    expect(html).toContain('<h4>Antigravity</h4>')
    expect(html).toContain('<h4>Codex</h4>')
    expect(html).toContain('<h4>Claude Code</h4>')
    expect(html).toContain('<h4>统一设置</h4>')
    expect(html.indexOf('release-notes-current-entry')).toBeLessThan(html.indexOf('release-notes-history'))

    const versions = [...html.matchAll(/<h3 class="release-notes-version">v([^<]+)<\/h3>/g)].map((match) => match[1])
    expect(versions).toEqual([pkg.version, ...historyVersions])

    for (const note of releaseNotes.slice(1)) {
      expect(html).toContain(`<h3 class="release-notes-version">v${note.version}</h3>`)
      expect(html).toMatch(new RegExp(`<time class="release-notes-date" dateTime="${note.date}">${note.date}</time>`))
      expect(html).toContain(firstLine(note.markdown).slice(0, 8))
    }

    const headings = releaseNotes.reduce((count, note) => count + [...note.markdown.matchAll(/^### /gm)].length, 0)
    expect([...html.matchAll(/<h4>/g)]).toHaveLength(headings)
  })

  it('keeps the fixed footer after the scroll body and honours stacking', () => {
    const html = render(true)
    expect(html).toContain('dialog-body release-notes-body')
    expect(html.indexOf('release-notes-history')).toBeLessThan(html.indexOf('dialog-footer'))
    expect(html).toContain('>知道了</button>')
    expect(html).toContain('dialog-stacked')
  })
})
