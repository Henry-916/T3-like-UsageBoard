import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import pkg from '../package.json'
import { latestReleaseNote, releaseNote, releaseNotes } from '../src/shared/releaseNotes'
import { ReleaseNotesDialog } from '../src/renderer/components/ReleaseNotesDialog'

const historyVersions = ['0.8.1', '0.8.0', '0.7.4', '0.7.3', '0.7.2', '0.7.1', '0.7.0', '0.6.1', '0.6.0', '0.5.4', '0.5.3', '0.5.2', '0.5.1', '0.5.0']
const historyDates = ['2026-12-15', '2026-12-14', '2026-12-14', '2026-12-09', '2026-12-08', '2026-12-08', '2026-12-07', '2026-12-03', '2026-12-03', '2026-11-28', '2026-11-27', '2026-11-26', '2026-11-26', '2026-11-25']

function render(stacked = false): string {
  return renderToStaticMarkup(createElement(ReleaseNotesDialog, { note: releaseNote, onClose: () => {}, stacked }))
}

function firstLine(markdown: string): string {
  return markdown.trim().split(/\r?\n/)[0].replace(/^###\s+/, '').replace(/^-\s+/, '').replace(/\*\*|`/g, '')
}

describe('release notes', () => {
  it('keeps the packaged version and the single current note in sync', () => {
    expect(pkg.version).toBe('0.8.2')
    expect(releaseNote.version).toBe(pkg.version)
    expect(latestReleaseNote(pkg.version)).toBe(releaseNote)
  })

  it('announces the memory optimization, Antigravity cache compaction, and pricing/reader fixes in both languages', () => {
    expect(releaseNote.markdown).toBe([
      '### 内存占用与响应速度优化',
      '- **后台内存治理与秒开体验**：切号重启外部客户端改经 `explorer.exe` 脱离父进程树；缩短后台凭据辅助进程与用量 Worker 闲置回收周期（45 秒），按需加载单提供方扫描缓存，消除后台轮询共振导致的常驻高内存；托盘小面板改为常驻复用并合并隐藏期刷新广播，渲染产物开启压缩与依赖精简。',
      '- **Antigravity 扫描缓存压缩**：新增单库内无损压重与过期连通分量清理，显著缩减本地 `scan-cache-antigravity.json` 体积并降低扫描内存开销。',
      '',
      '### 计价、倍率与扫描准确性修复',
      '- **定价与倍率链路加固**：升级内置 `models.dev` 费率快照至 v8（自动淘汰旧坏缓存），修复多阶梯上下文缓存单价继承、精确模型名优先查表、三值倍率逻辑与 `ultrafast` 规则求值。',
      '- **读取器与时间窗边界修复**：修复 OpenCode 窄窗刷新污染宽窗缓存与非 assistant 行误过滤、Codex 重复 `response_id` / fork 窗口 / 局部设置回退、Claude 去重以及 24 小时视图夏令时边界问题。'
    ].join('\n'))
    expect(releaseNote.markdownEn).toBe([
      '### Memory Lifecycle & Responsiveness',
      '- **Background Memory & Instant Open**: Detached restarted clients (Codex / Antigravity) via `explorer.exe` so they no longer stay under the UsageBoard process tree; tightened idle drain to 45s for the PowerShell credential helper and background usage worker with single-provider lazy cache reads; kept the tray popover warm with coalesced hidden broadcasts and enabled renderer bundle minification.',
      '- **Antigravity Scan-Cache Compaction**: Added lossless in-database deduplication and expired connected-component pruning to shrink `scan-cache-antigravity.json` and reduce scan memory usage.',
      '',
      '### Pricing, Multipliers & Scanner Fixes',
      '- **Pricing & Multiplier Hardening**: Upgraded the bundled `models.dev` snapshot to v8 (automatically invalidating stale caches) and fixed context-tier cache inheritance, exact-lookup priority, three-valued AND multiplier evaluation, and `ultrafast` rule handling.',
      '- **Reader & DST Boundary Fixes**: Fixed OpenCode narrow-window overlay leakage and non-assistant SQL filtering, Codex duplicate `response_id` / fork window / partial thread settings handling, Claude deduplication, and 24-hour DST boundaries.'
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
    expect(latestReleaseNote('0.8.1')).toBeUndefined()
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
    expect(html).toContain('<h3 class="release-notes-version">v0.8.2</h3>')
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
