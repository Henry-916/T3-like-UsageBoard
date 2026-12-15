import { LoaderCircle, RefreshCw, Search } from 'lucide-react'
import { useId, useLayoutEffect, useState } from 'react'
import type { ChannelsReport } from '../../shared/channelTypes'
import {
  catalogStatusText, channelAuthor, channelCategoryLabel, channelCheckText, channelDescription,
  channelIconUrl, channelInstalledRows, channelMarketRows, channelPermissionSummary,
  channelSourceLabel, filterChannelRows, isRegistryEntryChanged, registryResultText,
  uninstallErrorText, type ChannelMarketTab
} from '../channelPresentation'
import { useChannelsData } from '../hooks/useChannelsData'
import { ChannelMark } from './ChannelMark'

type CatalogEntry = ChannelsReport['catalog'][number]

/**
 * SPEC 026 §3.2 — the confirm dialog must ask about exactly what it shows. The snapshot is
 * taken when the dialog opens, so a background catalog update can never swap the version,
 * digest or permission behind the user's click.
 */
function lockCatalogEntry(entry: CatalogEntry): CatalogEntry {
  return {
    ...entry,
    grant: entry.grant ? { ...entry.grant } : undefined,
    permissions: entry.permissions ? { ...entry.permissions } : undefined
  }
}

/**
 * SPEC 031 §2.2 — the signed rule library gets its own settings page: the market, the
 * installed records and the install dialog, with no title or back arrow of its own because
 * the settings header already names the page.
 */
export function ChannelPluginsPanel({ onLockedChange }: {
  onLockedChange?: (locked: boolean) => void
}) {
  const { report, registry } = useChannelsData()
  // One manual check at a time, one install at a time.
  const [checking, setChecking] = useState(false)
  const [registryNote, setRegistryNote] = useState('')
  const [installTarget, setInstallTarget] = useState<CatalogEntry | null>(null)
  const [installNotice, setInstallNotice] = useState('')
  const [installing, setInstalling] = useState(false)
  const [uninstallingId, setUninstallingId] = useState<string | null>(null)
  const [actionError, setActionError] = useState('')
  // Two tabs (已安装 first by default) and one live filter over name/id/description/author/category.
  const [marketTab, setMarketTab] = useState<ChannelMarketTab>('installed')
  const [search, setSearch] = useState('')
  const formId = useId()

  // The settings host keeps its page and dialog open for exactly as long as an install runs.
  useLayoutEffect(() => {
    onLockedChange?.(installing)
    return () => { onLockedChange?.(false) }
  }, [installing, onLockedChange])

  const definitions = report?.definitions ?? []

  async function checkRegistry() {
    if (!registry || checking) return
    setChecking(true)
    setRegistryNote('')
    try {
      const next = await registry.checkUpdates()
      setRegistryNote(next ? (registryResultText(next.registry) ?? '') : '暂时无法检查更新，仍可使用已安装的渠道')
    } catch {
      setRegistryNote('暂时无法检查更新，仍可使用已安装的渠道')
    } finally {
      setChecking(false)
    }
  }

  async function installEntry(entry: CatalogEntry) {
    if (!registry || installing) return
    setInstalling(true)
    setActionError('')
    setInstallNotice('')
    try {
      // Exactly the version, digest and permission the dialog showed and the user confirmed.
      await registry.install({
        channelId: entry.id,
        expectedSha256: entry.sha256,
        expectedGrantFingerprint: entry.grantFingerprint
      })
      setInstallTarget(null)
    } catch (error) {
      if (isRegistryEntryChanged(error)) {
        // The catalog moved on. Re-lock the refreshed row and require a second confirmation:
        // the first click never installs something it did not show.
        const refreshed = await registry.reload()
        if (!refreshed) {
          setInstallTarget(null)
          setActionError('暂时无法获取最新渠道信息，请稍后重试。')
          return
        }
        const next = (refreshed.catalog ?? []).find((candidate) => candidate.id === entry.id)
        if (!next) {
          // The entry is gone: never fall through to installing the old snapshot.
          setInstallTarget(null)
          setActionError('该渠道已不在插件市场中，无法安装。')
          return
        }
        setInstallTarget(lockCatalogEntry(next))
        setInstallNotice('渠道版本或权限已更新，请重新确认')
        return
      }
      setActionError('安装失败，请稍后重试。')
    } finally {
      setInstalling(false)
    }
  }

  async function uninstallRecord(channelId: string) {
    if (!registry || uninstallingId) return
    setUninstallingId(channelId)
    setActionError('')
    try {
      await registry.uninstall({ channelId })
    } catch (error) {
      setActionError(uninstallErrorText(error))
    } finally {
      setUninstallingId(null)
    }
  }

  if (!report) return <p className="channels-loading" role="status">正在读取插件…</p>

  const installedRows = channelInstalledRows(report)
  const marketRows = channelMarketRows(report)
  const rows = filterChannelRows(marketTab === 'installed' ? installedRows : marketRows, search)
  const definitionById = new Map(definitions.map((definition) => [definition.id, definition]))
  // The dialog renders this snapshot, never the live catalog row.
  const target = installTarget
  const targetDefinition = target ? definitionById.get(target.id) ?? null : null
  const permission = target ? channelPermissionSummary(target, targetDefinition) : null
  const targetDescription = channelDescription(target)
  // SPEC 032 §2.3 — the type and the author ride along with the snapshot the dialog locked.
  const targetCategory = channelCategoryLabel(target?.category)
  const targetAuthor = channelAuthor(target)
  const tabId = (tab: ChannelMarketTab) => `${formId}-${tab}-tab`
  const panelId = `${formId}-market-panel`
  const emptyText = search.trim()
    ? '没有匹配的插件'
    : marketTab === 'installed' ? '尚未安装任何插件。' : '市场暂时没有插件。'

  return (
    <div className="channels-page" aria-busy={installing}>
      {actionError && <p className="channels-alert" role="alert">{actionError}</p>}
      <div className="channels-manage">
        <div className="channels-manage-head">
          <div className="channel-tabs segmented" role="tablist" aria-label="插件视图">
            <button type="button" id={tabId('installed')} role="tab" className="channel-tab"
              aria-selected={marketTab === 'installed'} aria-controls={panelId}
              onClick={() => setMarketTab('installed')}>已安装 ({installedRows.length})</button>
            <button type="button" id={tabId('market')} role="tab" className="channel-tab"
              aria-selected={marketTab === 'market'} aria-controls={panelId}
              onClick={() => setMarketTab('market')}>插件市场</button>
          </div>
          <div className="channels-manage-actions">
            <span className="channels-manage-status">{channelCheckText(report.registry?.lastCheckedAt)}</span>
            <button type="button" className="action-button" disabled={checking || installing}
              onClick={() => void checkRegistry()}>
              {checking
                ? <LoaderCircle size={13} className="motion-safe:animate-spin" aria-hidden="true" />
                : <RefreshCw size={13} aria-hidden="true" />}
              {checking ? '正在检查…' : '检查更新'}
            </button>
          </div>
        </div>
        <div className="channels-search">
          <Search size={13} aria-hidden="true" />
          <input type="search" className="channels-search-input" value={search} autoComplete="off"
            spellCheck={false} placeholder="搜索插件名称或简介..." aria-label="搜索插件"
            onChange={(event) => setSearch(event.currentTarget.value)} />
        </div>
        {registryNote && <p className="channels-manage-note" role="status">{registryNote}</p>}

        <div className="channel-catalog-panel" id={panelId} role="tabpanel" aria-labelledby={tabId(marketTab)}>
          <ul className="channel-catalog">
            {rows.map((row) => (
              <li key={row.id} className="channel-catalog-row" data-installed={row.installed ? 'true' : undefined}
                data-status={row.entry?.status}>
                <ChannelMark src={row.iconUrl ?? undefined} size={24} />
                <div className="channel-catalog-ident">
                  <span className="channel-catalog-title">
                    <span className="channel-catalog-name">{row.name}</span>
                    {row.categoryLabel && (
                      <span className="channel-catalog-category">{row.categoryLabel}</span>
                    )}
                  </span>
                  <span className="channel-catalog-meta">
                    <span className="channel-catalog-version">v{row.version}</span>
                    {row.author && <span className="channel-catalog-author">{row.author}</span>}
                    {marketTab === 'installed' && (
                      // Legacy local records never auto-update; point to the market instead.
                      <span className="channel-catalog-source" data-source={row.source}
                        title={row.source === 'local' ? '旧版手动导入的本地规则，请卸载后从插件市场安装对应渠道。' : undefined}>
                        {channelSourceLabel(row.source)}
                      </span>
                    )}
                    {row.statusText && <span className="channel-catalog-status">{row.statusText}</span>}
                  </span>
                  {row.description && <span className="channel-catalog-desc">{row.description}</span>}
                </div>
                <div className="channel-catalog-actions">
                  {row.installed ? (marketTab === 'installed' ? (
                    <button type="button" className="channel-catalog-uninstall" disabled={uninstallingId !== null || installing}
                      onClick={() => void uninstallRecord(row.id)}>卸载</button>
                  ) : (
                    <span className="channel-catalog-installed">已安装</span>
                  )) : row.installable && row.entry ? (
                    <button type="button" className="action-button primary-action" disabled={installing}
                      onClick={() => {
                        setInstallNotice('')
                        // Lock what the dialog will show and the two values it will submit.
                        setInstallTarget(lockCatalogEntry(row.entry!))
                      }}>安装</button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
          {rows.length === 0 && <p className="channel-catalog-empty">{emptyText}</p>}
        </div>

        {target && (
          <section className="channel-dialog" role="dialog" aria-label={`安装 ${target.name}`}>
            <div className="channel-dialog-head">
              <ChannelMark src={channelIconUrl(report, target.id)} size={22} />
              <div className="channel-dialog-title">
                <strong>安装「{target.name}」</strong>
                <span className="channel-dialog-version">v{target.version}</span>
              </div>
            </div>
            {targetDescription && <p className="channel-dialog-desc">{targetDescription}</p>}
            <dl className="channel-dialog-meta">
              <div><dt>来源</dt><dd>{channelSourceLabel(target.source)}</dd></div>
              {targetCategory && <div><dt>类型</dt><dd>{targetCategory}</dd></div>}
              {targetAuthor && <div><dt>作者</dt><dd>{targetAuthor}</dd></div>}
              {target.kind === 'local_usage_ledger' ? (
                <div><dt>权限</dt><dd>仅读取本机 OpenCode 用量</dd></div>
              ) : permission && (
                <>
                  <div><dt>请求地址</dt><dd><code>{permission.url}</code></dd></div>
                  <div><dt>凭据字段</dt><dd>{permission.credentialKeys.join('、')}</dd></div>
                </>
              )}
            </dl>
            {target.status !== 'available' && (
              <p className="channel-dialog-line">{catalogStatusText(target) ?? '该渠道暂不可安装'}</p>
            )}
            {installNotice && <p className="channel-dialog-notice" role="alert">{installNotice}</p>}
            <div className="channel-form-actions">
              <button type="button" className="action-button" disabled={installing}
                onClick={() => { setInstallTarget(null); setInstallNotice('') }}>取消</button>
              <button type="button" className="action-button primary-action"
                disabled={installing || target.status !== 'available'}
                onClick={() => void installEntry(target)}>
                {installing && <LoaderCircle size={13} className="motion-safe:animate-spin" aria-hidden="true" />}
                确认安装
              </button>
            </div>
          </section>
        )}
      </div>
    </div>
  )
}
