import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import pkg from '../package.json'
import { latestReleaseNote, releaseNote, releaseNotes } from '../src/shared/releaseNotes'
import { ReleaseNotesDialog } from '../src/renderer/components/ReleaseNotesDialog'

const historyVersions = ['0.7.4', '0.7.3', '0.7.2', '0.7.1', '0.7.0', '0.6.1', '0.6.0', '0.5.4', '0.5.3', '0.5.2', '0.5.1', '0.5.0']
const historyDates = ['2026-12-14', '2026-12-09', '2026-12-08', '2026-12-08', '2026-12-07', '2026-12-03', '2026-12-03', '2026-11-28', '2026-11-27', '2026-11-26', '2026-11-26', '2026-11-25']

function render(stacked = false): string {
  return renderToStaticMarkup(createElement(ReleaseNotesDialog, { note: releaseNote, onClose: () => {}, stacked }))
}

function firstLine(markdown: string): string {
  return markdown.trim().split(/\r?\n/)[0].replace(/^###\s+/, '').replace(/^-\s+/, '').replace(/\*\*|`/g, '')
}

describe('release notes', () => {
  it('keeps the packaged version and the single current note in sync', () => {
    expect(pkg.version).toBe('0.8.0')
    expect(releaseNote.version).toBe(pkg.version)
    expect(latestReleaseNote(pkg.version)).toBe(releaseNote)
  })

  it('announces external channels, env discovery, and accounts/tray integration in both languages', () => {
    expect(releaseNote.markdown).toBe([
      '### 外部渠道余额与代金券',
      '- 新增外部渠道余额看板，首批内置 **DeepSeek** 与 **阿里云代金券**，与现有本地 4 家用量/额度配置及缓存物理隔离。',
      '- 自动发现本机 `DEEPSEEK_API_KEY` 环境变量（主面板、设置与托盘统一显示「来自环境变量」，悬停可查看变量名），支持切换 Key 时自动清理旧缓存并独立启动轮询；手动添加的账号凭据仅在本机加密保存。',
      '- 统一设置新增「外部渠道」管理页，支持账号增删改、启用开关与连通验证；阿里云代金券表单内置最小权限 RAM 策略教程、控制台直达链接、一键复制策略与分步 AI 引导提示词。',
      '',
      '### 账号页、筛选与托盘',
      '- 主面板「账号」页新增外部渠道区块：单账号钱包采用大字号纯余额卡片，多账号自动分币种合计；阿里云代金券展示剩余余额比例条、最早到期日与有效券明细浮层，到期自动本地重算。',
      '- 顶栏提供方筛选在「账号」页支持显隐外部渠道；托盘小面板支持按账号独立开关「固定到托盘」，互不影响主面板筛选。'
    ].join('\n'))
    expect(releaseNote.markdownEn).toBe([
      '### External Channels & Vouchers',
      '- Added an external channel balance board starting with **DeepSeek** and **Aliyun Cash Coupons**, stored and cached independently from the four local providers.',
      '- Automatically discovers host `DEEPSEEK_API_KEY` environment variables (labeled as environment-sourced across the main panel, settings, and tray with the variable name on hover), isolates cached balances when credentials change, and encrypts manually added credentials locally.',
      '- Added an **External Channels** section in Settings with connectivity validation and per-account toggles; Aliyun Cash Coupons includes a least-privilege RAM setup guide with direct console links, one-click policy copy, and a step-by-step AI guide prompt.',
      '',
      '### Accounts View, Filtering & Tray',
      '- Added an external channels section to the Accounts view: single-account wallets show a clean large-type balance card while multi-account wallets aggregate per currency; Aliyun Cash Coupons displays a remaining-balance bar, earliest expiry date, and coupon breakdown popover with automatic local expiry recalculation.',
      '- Extended the Accounts toolbar filter to toggle external channel visibility, and added independent per-account tray pinning so pinned external accounts stay visible in the tray panel regardless of main-panel filters.'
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
    expect(html).toContain('<h3 class="release-notes-version">v0.8.0</h3>')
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
