import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import pkg from '../package.json'
import { latestReleaseNote, releaseNote, releaseNotes } from '../src/shared/releaseNotes'
import { ReleaseNotesDialog } from '../src/renderer/components/ReleaseNotesDialog'

const historyVersions = ['0.8.2', '0.8.1', '0.8.0', '0.7.4', '0.7.3', '0.7.2', '0.7.1', '0.7.0', '0.6.1', '0.6.0', '0.5.4', '0.5.3', '0.5.2', '0.5.1', '0.5.0']
const historyDates = ['2026-12-20', '2026-12-15', '2026-12-14', '2026-12-14', '2026-12-09', '2026-12-08', '2026-12-08', '2026-12-07', '2026-12-03', '2026-12-03', '2026-11-28', '2026-11-27', '2026-11-26', '2026-11-26', '2026-11-25']

function render(stacked = false): string {
  return renderToStaticMarkup(createElement(ReleaseNotesDialog, { note: releaseNote, onClose: () => {}, stacked }))
}

function firstLine(markdown: string): string {
  return markdown.trim().split(/\r?\n/)[0].replace(/^###\s+/, '').replace(/^-\s+/, '').replace(/\*\*|`/g, '')
}

describe('release notes', () => {
  it('keeps the packaged version and the single current note in sync', () => {
    expect(pkg.version).toBe('0.8.3')
    expect(releaseNote.version).toBe(pkg.version)
    expect(latestReleaseNote(pkg.version)).toBe(releaseNote)
  })

  it('announces Antigravity unified credentials, model updates, refresh latency, and v9 pricing in both languages', () => {
    expect(releaseNote.markdown).toBe([
      '### Antigravity 新版凭据与模型适配',
      '- **统一凭据双槽位支持**：适配 Antigravity 新版统一凭据（`gemini:antigravity-unified`）并保留旧版凭据向后兼容，支持无标记文件回退识别、同槽/跨槽安全切换、沙箱探测与新增账号登录。',
      '- **新模型识别与归并**：补齐 Gemini Helium / Neon / Hydrogen / Carbon 与 Claude 5.5 等内部编号映射，统一处理 `xhigh` 思考档位、实验变体后缀与去版本号新命名，修复历史缓存中出现未识别编号或重复拆分模型的问题。',
      '',
      '### 刷新速度与定价体系精简',
      '- **用量刷新加速**：优化零字节 WAL 文件指纹、本地账本窄窗单飞刷新与扫描热路径，缩短切换窗口与日常刷新延迟。',
      '- **统一定价与 v9 费率快照**：移除上下文长度阶梯计价，统一按标准单价与峰谷时段倍率计费，并将内置 `models.dev` 费率快照升级至 v9。'
    ].join('\n'))
    expect(releaseNote.markdownEn).toBe([
      '### Antigravity Unified Credentials & Model Support',
      '- **Dual-Slot Credential Compatibility**: Added support for Antigravity\'s unified Windows credential (`gemini:antigravity-unified`) alongside legacy compatibility, including markerless fallback discovery, atomic same-slot/cross-slot switching, sandbox probing, and login.',
      '- **New Model Recognition & Normalization**: Added verified ID mappings for Gemini Helium, Neon, Hydrogen, Carbon, and Claude 5.5, unified `xhigh` effort / variant suffix stripping and unversioned Gemini naming, and fixed split model entries and unresolved `antigravity-model-*` fallbacks.',
      '',
      '### Refresh Latency & Pricing Simplification',
      '- **Faster Usage Refresh**: Optimized zero-byte WAL fingerprints, single-flight narrow-window local ledger refreshes, and hot scan paths to cut refresh latency.',
      '- **Unified Flat Pricing & v9 Snapshot**: Removed context-length tiered pricing in favor of standard rates plus peak multipliers, and upgraded the bundled `models.dev` snapshot to v9.'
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
    expect(latestReleaseNote('0.8.2')).toBeUndefined()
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
    expect(html).toContain('<h3 class="release-notes-version">v0.8.3</h3>')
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
