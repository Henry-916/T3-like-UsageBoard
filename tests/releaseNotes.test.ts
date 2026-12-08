import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import pkg from '../package.json'
import { latestReleaseNote, releaseNote, releaseNotes } from '../src/shared/releaseNotes'
import { ReleaseNotesDialog } from '../src/renderer/components/ReleaseNotesDialog'

const historyVersions = ['0.7.2', '0.7.1', '0.7.0', '0.6.1', '0.6.0', '0.5.4', '0.5.3', '0.5.2', '0.5.1', '0.5.0']
const historyDates = ['2026-12-08', '2026-12-08', '2026-12-07', '2026-12-03', '2026-12-03', '2026-11-28', '2026-11-27', '2026-11-26', '2026-11-26', '2026-11-25']

function render(stacked = false): string {
  return renderToStaticMarkup(createElement(ReleaseNotesDialog, { note: releaseNote, onClose: () => {}, stacked }))
}

function firstLine(markdown: string): string {
  return markdown.trim().split(/\r?\n/)[0].replace(/^###\s+/, '').replace(/^-\s+/, '').replace(/\*\*|`/g, '')
}

describe('release notes', () => {
  it('keeps the packaged version and the single current note in sync', () => {
    expect(pkg.version).toBe('0.7.3')
    expect(releaseNote.version).toBe(pkg.version)
    expect(latestReleaseNote(pkg.version)).toBe(releaseNote)
  })

  it('announces the refresh speed, weekly wakeup, and execution history updates in both languages', () => {
    expect(releaseNote.markdown).toBe([
      '### 刷新与流畅度',
      '- 大幅加快「费用」「token」和「账号」页面的刷新速度，无新数据时几乎秒回，顶栏刷新仅更新当前所在页面。',
      '- 优化冷启动、价格预设搜索与图表悬浮响应，后台静置时自动暂停无用计时。',
      '',
      '### 自动唤醒',
      '- 自动唤醒改为仅在周额度重置后触发，避免每 5 小时重复触发唤醒循环。',
      '',
      '### 执行记录',
      '- 全新改版执行记录：保留最近 100 条记录，按日期分组并支持单日收起/展开，点开单条记录即可查看模型、耗时与详细说明。',
      '- 默认展示成功记录，支持按状态与带图标的动作类型筛选，以及原地二次确认一键清空。'
    ].join('\n'))
    expect(releaseNote.markdownEn).toBe([
      '### Refresh & Performance',
      '- Significantly faster refreshes on Cost, Token, and Account pages with near-instant no-change updates; toolbar refresh now targets only the active view.',
      '- Smoother cold startup, price preset search, and chart hover responsiveness, with background timers paused when hidden.',
      '',
      '### Auto Wakeup',
      '- Auto wakeup now triggers only when weekly quotas reset, eliminating the 5-hour repeated wakeup loop.',
      '',
      '### Execution History',
      '- Redesigned execution history retaining up to 100 runs, grouped by date with collapsible sections and single-row expandable details (model, duration, and notes).',
      '- Defaults to successful runs, with status and icon-labeled action filters plus inline two-step clearing.'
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
    expect(html).toContain('<h3 class="release-notes-version">v0.7.3</h3>')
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
