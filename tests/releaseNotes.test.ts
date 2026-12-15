import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import pkg from '../package.json'
import { latestReleaseNote, releaseNote, releaseNotes } from '../src/shared/releaseNotes'
import { ReleaseNotesDialog } from '../src/renderer/components/ReleaseNotesDialog'

const historyVersions = ['0.8.0', '0.7.4', '0.7.3', '0.7.2', '0.7.1', '0.7.0', '0.6.1', '0.6.0', '0.5.4', '0.5.3', '0.5.2', '0.5.1', '0.5.0']
const historyDates = ['2026-12-14', '2026-12-14', '2026-12-09', '2026-12-08', '2026-12-08', '2026-12-07', '2026-12-03', '2026-12-03', '2026-11-28', '2026-11-27', '2026-11-26', '2026-11-26', '2026-11-25']

function render(stacked = false): string {
  return renderToStaticMarkup(createElement(ReleaseNotesDialog, { note: releaseNote, onClose: () => {}, stacked }))
}

function firstLine(markdown: string): string {
  return markdown.trim().split(/\r?\n/)[0].replace(/^###\s+/, '').replace(/^-\s+/, '').replace(/\*\*|`/g, '')
}

describe('release notes', () => {
  it('keeps the packaged version and the single current note in sync', () => {
    expect(pkg.version).toBe('0.8.1')
    expect(releaseNote.version).toBe(pkg.version)
    expect(latestReleaseNote(pkg.version)).toBe(releaseNote)
  })

  it('announces the plugin marketplace, zero-preinstall registry, and other-accounts polish in both languages', () => {
    expect(releaseNote.markdown).toBe([
      '### 插件系统与插件市场',
      '- 新增独立「插件」设置页（默认展示「已安装」，可切换「插件市场」浏览、搜索、安装、卸载与检查更新）；插件目录经 Ed25519 独立签名规则库分发，随条目展示图标、简介、作者与插件类型标签，安装确认卡片明示类型、作者、请求地址与所需凭据。',
      '- **DeepSeek**、**阿里云代金券** 与 **OpenCSG** 全部改为零内置预装、由用户在插件市场按需安装；支持无联网的本地用量估算与峰谷时段计价（如 OpenCSG 按本机 OpenCode 用量扣减余额并标注「估算余额」）。',
      '',
      '### 其他账号与额度趋势',
      '- 「外部渠道」更名为「其他账号」，未安装插件时提供「前往插件安装」快捷入口；阿里云接入引导优化为单行按步骤排列操作按钮，并直接完整展示可一键复制的 AI 引导提示词；修复起算时间输入允许 6 位年份及未保存表单离开拦截问题。',
      '- 修复多账号额度池消耗趋势统计口径：未触发倒计时的满额账号现一并纳入全池平均预期，消除剩余量与「消耗偏快」提示错位的问题。'
    ].join('\n'))
    expect(releaseNote.markdownEn).toBe([
      '### Plugin System & Marketplace',
      '- Added a dedicated **Plugins** section in Settings (opening on **Installed**, with **Marketplace** to browse, search, install, uninstall, and check for updates); the catalog is distributed via an Ed25519-signed registry with verified icons, descriptions, authors, and plugin type badges, and install confirmation cards display type, author, endpoint, and required credentials.',
      '- Removed preinstalled plugins so **DeepSeek**, **Aliyun Cash Coupons**, and **OpenCSG** are all installed on demand from the marketplace; added network-free local usage estimation with peak/off-peak time rules (such as OpenCSG deducting local OpenCode usage and marking readings as estimated).',
      '',
      '### Other Accounts & Pace Trend',
      '- Renamed **External Channels** to **Other Accounts**, added an empty-state shortcut to install plugins, ordered the Aliyun setup actions onto a single step-order row with a full click-to-copy AI guide prompt, and fixed 6-digit year entry on the start-time input plus unsaved-form leave guards.',
      '- Unified multi-account pool pace trend calculations to include full accounts without an active countdown, preventing mismatched "burning fast" hints against pool-average remaining quota.'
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
    expect(latestReleaseNote('0.8.0')).toBeUndefined()
    expect(latestReleaseNote('0.7.4')).toBeUndefined()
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
    expect(html).toContain('<h3 class="release-notes-version">v0.8.1</h3>')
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
