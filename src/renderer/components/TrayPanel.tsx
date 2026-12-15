import { ArrowUpRight, LoaderCircle, RotateCw, Ticket, TriangleAlert } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent } from 'react'
import type { AnyChannelDefinition, ChannelInstanceState } from '../../shared/channelTypes'
import type { UsageProviderKind } from '../../shared/types'
import { accountSwitchErrorMessage } from '../accountSwitchErrors'
import {
  channelAccountName, channelAccountRow, channelIconUrl, channelIssueMessage, channelRowCaption,
  pinnedChannelGroups, trayChannelAmountText, trayChannelDateText, trayChannelNameTooltip, type ChannelGroup
} from '../channelPresentation'
import { useChannelsData } from '../hooks/useChannelsData'
import { useVisibleNow } from '../hooks/useVisibleNow'
import { useLimitsData } from '../hooks/useLimitsData'
import { limitTimeLeft } from '../limitsPresentation'
import {
  trayCreditTooltip, trayGroups, trayPercentTooltip, trayQuotaTooltip, trayResetTime, trayResetTooltip, trayWindowLabel
} from '../trayPresentation'
import { providerInfo } from '../usagePresentation'
import { subscribeWindowHidden } from '../visibilityClock'
import { ChannelMark } from './ChannelMark'
import { ProviderMark } from './ProviderMark'
import '../styles/tray-panel.css'

type ConfirmTarget = { accountId: string; displayName: string; provider: UsageProviderKind }
type Tooltip = {
  key: string
  text: string
  relTop: number
  relBottom: number
  panelHeight: number
  anchorCenter: number
  below: boolean
  left?: number
}

export function TrayPanel() {
  const { report, loading, refreshing, failed, refresh } = useLimitsData()
  // `hidden` stays the first null state so the tray's first snapshot seed lands on it.
  const [hidden, setHidden] = useState<UsageProviderKind[] | null>(null)
  const { report: channelsReport, available: channelsAvailable, refresh: refreshChannels } = useChannelsData()
  const now = useVisibleNow()
  const [canScroll, setCanScroll] = useState(false)
  const [openFailed, setOpenFailed] = useState(false)
  const [tooltip, setTooltip] = useState<Tooltip | null>(null)
  const [confirming, setConfirming] = useState<ConfirmTarget | null>(null)
  const [switching, setSwitching] = useState<string | null>(null)
  const [switchError, setSwitchError] = useState('')
  const panelRef = useRef<HTMLElement>(null)
  const tipRef = useRef<HTMLSpanElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const footer = useRef<HTMLElement>(null)

  useEffect(() => {
    let active = true
    let updated = false
    const unsubscribe = window.usageApi.onUiPreferencesUpdate(preferences => {
      if (!active) return
      updated = true
      setHidden(preferences.hiddenProviders ?? [])
    })
    void window.usageApi.getUiPreferences().then(preferences => {
      if (active && !updated) setHidden(preferences.hiddenProviders ?? [])
    }).catch(() => {
      if (active && !updated) setHidden([])
    })
    return () => { active = false; unsubscribe() }
  }, [])

  useEffect(() => window.usageApi.onTrayEscape(() => {
    if (switching !== null) return
    if (confirming) {
      setConfirming(null)
      setSwitchError('')
    } else void window.usageApi.trayHide()
  }), [confirming, switching])

  // A blur can be a passing focus flick: the panel is only really dismissed once
  // the window itself becomes hidden, so confirmation and tooltips survive a flick.
  useEffect(() => subscribeWindowHidden(document, () => {
    if (switching !== null) return
    setConfirming(null)
    setSwitchError('')
    setTooltip(null)
  }), [switching])

  useLayoutEffect(() => {
    const listNode = list.current
    const contentNode = content.current
    const footerNode = footer.current
    if (!listNode || !contentNode || !footerNode) return
    let lastHeight = 0
    function resize() {
      if (!listNode || !contentNode || !footerNode) return
      setCanScroll(listNode.scrollHeight > listNode.clientHeight)
      // Measure the intrinsic list, not the viewport-constrained scroll container.
      const height = Math.ceil(contentNode.getBoundingClientRect().height + footerNode.getBoundingClientRect().height + 2)
      if (height !== lastHeight) {
        lastHeight = height
        void window.usageApi.trayResize(height).catch(() => undefined)
      }
    }
    const observer = new ResizeObserver(resize)
    observer.observe(listNode)
    observer.observe(contentNode)
    observer.observe(footerNode)
    resize()
    return () => observer.disconnect()
  }, [])

  useLayoutEffect(() => {
    if (!tooltip || !panelRef.current || !tipRef.current) return
    const panelWidth = panelRef.current.getBoundingClientRect().width
    const tipWidth = tipRef.current.offsetWidth
    const left = Math.round(Math.min(
      Math.max(8, tooltip.anchorCenter - tipWidth / 2),
      Math.max(8, panelWidth - tipWidth - 8)
    ))
    if (tooltip.left !== left) {
      setTooltip(current => current && current.key === tooltip.key ? { ...current, left } : current)
    }
  }, [tooltip])

  const groups = useMemo(() => hidden === null ? [] : trayGroups(report?.accounts ?? [], new Set(hidden), now),
    [report?.accounts, hidden, now])
  // Pinned channels ignore the main panel's hiddenChannels filter by design.
  const channelGroups = useMemo(() => pinnedChannelGroups(channelsReport), [channelsReport])
  const channelRefreshing = channelGroups.some(group => group.states.some(state => state.refreshing))
  const busy = refreshing || channelRefreshing
  const pending = loading || hidden === null || (channelsAvailable && channelsReport === null)
  const readFailed = failed || (!groups.length && hidden !== null &&
    report?.issues?.some(issue => !hidden.includes(issue.provider)))

  function showTooltip(
    key: string,
    text: string | null,
    event: PointerEvent<HTMLElement>,
    onlyIfTruncated = false
  ) {
    if (event.pointerType === 'touch' || !text) {
      setTooltip(null)
      return
    }
    const target = event.currentTarget
    if (onlyIfTruncated && target.scrollWidth <= target.clientWidth) {
      setTooltip(null)
      return
    }
    const panelRect = panelRef.current?.getBoundingClientRect()
    if (!panelRect) return
    const rect = target.getBoundingClientRect()
    const relTop = rect.top - panelRect.top
    setTooltip({
      key,
      text,
      relTop,
      relBottom: rect.bottom - panelRect.top,
      panelHeight: panelRect.height,
      anchorCenter: (rect.left + rect.right) / 2 - panelRect.left,
      below: relTop < 32
    })
  }

  function hideTooltip(key: string) {
    setTooltip(current => current?.key === key ? null : current)
  }

  async function confirmSwitch() {
    if (!confirming || switching) return
    setSwitching(confirming.accountId)
    setSwitchError('')
    try {
      await window.usageApi.switchAccount(confirming.accountId)
      setConfirming(null)
      await refresh()
    } catch (error) {
      setSwitchError(accountSwitchErrorMessage(error))
    } finally {
      setSwitching(null)
    }
  }

  async function refreshAll() {
    if (busy) return
    // The tray refresh drives both families in parallel (SPEC 025 §2.5.4).
    await Promise.allSettled([
      refresh({ includeInactiveAntigravity: true }),
      refreshChannels({ pinnedOnly: true })
    ])
  }

  return (
    <section ref={panelRef} className="tray-panel" role="dialog" aria-label="托盘额度"
      onPointerLeave={() => setTooltip(null)}>
      <div className="tray-scroll" ref={list} tabIndex={canScroll ? 0 : undefined} role="region" aria-label="账号额度"
        onScroll={() => setTooltip(null)}>
        <div className="tray-content" ref={content}>
          {openFailed && <p className="tray-notice" role="alert">无法打开主面板。</p>}
          {groups.length === 0 && channelGroups.length === 0 && (
            <p className="tray-empty" role={readFailed && !refreshing ? 'alert' : 'status'}>
              {pending || refreshing ? '正在读取额度…' : readFailed ? '无法读取额度' : '暂无可用额度'}
            </p>
          )}
          {groups.length > 0 && failed && <p className="tray-notice" role="alert">刷新失败，仍显示上次读取的额度。</p>}
          {groups.map(({ provider, accounts }) => (
            <section className="tray-provider" key={provider} aria-labelledby={`tray-${provider}`}>
              <h2 id={`tray-${provider}`}><ProviderMark provider={provider} className="size-4" />{providerInfo[provider].label}</h2>
              {accounts.map(({ account, windows }) => {
                const switchable = !account.current && account.canSwitch && (provider === 'codex' || provider === 'antigravity')
                const credits = provider === 'codex' ? account.resetCredits ?? 0 : 0
                const confirmingHere = confirming?.accountId === account.id
                const emailTipKey = `email:${account.id}`
                const creditTipKey = `credit:${account.id}`
                const creditTip = trayCreditTooltip(credits, account.resetCreditsExpiresAt, now)
                return (
                  <article className="tray-account" key={account.id}>
                    <h3 className="tray-account-heading">
                      <span className="tray-ellipsis"
                        onPointerEnter={event => showTooltip(emailTipKey, account.displayName, event, true)}
                        onPointerLeave={() => hideTooltip(emailTipKey)}>
                        {account.displayName}
                      </span>
                      <span className="tray-account-meta">
                        {creditTip && (
                          <span className="tray-credit"
                            onPointerEnter={event => showTooltip(creditTipKey, creditTip, event)}
                            onPointerLeave={() => hideTooltip(creditTipKey)}>
                            <Ticket size={11} aria-hidden="true" />{credits}
                          </span>
                        )}
                        {account.current ? <span className="account-current-badge">当前</span>
                          : switchable ? <button type="button" className="tray-switch" disabled={switching !== null}
                            aria-expanded={confirmingHere} onClick={() => {
                              setSwitchError('')
                              setConfirming(confirmingHere ? null : { accountId: account.id, displayName: account.displayName, provider })
                            }}>切换</button> : null}
                      </span>
                    </h3>
                    {confirmingHere && (
                      <div className="tray-switch-confirm">
                        <p>将重启 {providerInfo[provider].label} App</p>
                        <div className="tray-switch-actions">
                          <button type="button" autoFocus disabled={switching !== null}
                            onClick={() => { setConfirming(null); setSwitchError('') }}>取消</button>
                          <button type="button" className="tray-switch-confirm-action" disabled={switching !== null}
                            aria-busy={switching === account.id} onClick={() => void confirmSwitch()}>
                            {switching === account.id
                              ? <><LoaderCircle size={11} className="motion-safe:animate-spin" aria-hidden="true" />切换中…</>
                              : '确认切换'}
                          </button>
                        </div>
                        {switchError && <p className="tray-switch-error" role="alert">{switchError}</p>}
                      </div>
                    )}
                    <ul role="list">
                      {windows.map(({ window, reading }, index) => {
                        const tick = limitTimeLeft(reading, now)
                        const reset = trayResetTime(reading.resetsAt, now)
                        const resetTip = trayResetTooltip(reading.resetsAt, now)
                        const shortLabel = trayWindowLabel(window)
                        const key = `${account.id}:${window.windowId}:${index}`
                        const labelKey = `${key}:label`
                        const trackKey = `${key}:track`
                        const percentKey = `${key}:percent`
                        const resetKey = `${key}:reset`
                        const trackTip = trayQuotaTooltip(reading, now, tick)
                        const percentTip = trayPercentTooltip(reading)
                        return (
                          <li className="tray-quota" key={key}>
                            <span className="tray-ellipsis tray-quota-label"
                              onPointerEnter={event => showTooltip(labelKey, window.label, event, shortLabel === window.label)}
                              onPointerLeave={() => hideTooltip(labelKey)}>
                              {shortLabel === window.label ? shortLabel : <>
                                <span className="sr-only">{window.label}</span>
                                <span aria-hidden="true">{shortLabel}</span>
                              </>}
                            </span>
                            <span className="tray-track" style={{
                              '--tray-remaining': `${reading.remainingPercent}%`,
                              '--limit-tick-at': tick === null ? undefined : `clamp(3px, ${tick}%, calc(100% - 3px))`
                            } as CSSProperties}
                              onPointerEnter={event => showTooltip(trackKey, trackTip, event)}
                              onPointerLeave={() => hideTooltip(trackKey)}>
                              <span className="sr-only">{trackTip}</span>
                              {tick !== null && <span className="tray-tick" />}
                            </span>
                            <strong className="tray-percent"
                              onPointerEnter={event => showTooltip(percentKey, percentTip, event)}
                              onPointerLeave={() => hideTooltip(percentKey)}>
                              {Math.round(reading.remainingPercent)}%
                            </strong>
                            {reset
                              ? <time className="tray-reset" dateTime={reading.resetsAt}
                                  onPointerEnter={resetTip ? event => showTooltip(resetKey, resetTip, event) : undefined}
                                  onPointerLeave={resetTip ? () => hideTooltip(resetKey) : undefined}>
                                  {reset}
                                </time>
                              : <span className="tray-reset" aria-hidden="true" />}
                          </li>
                        )
                      })}
                    </ul>
                  </article>
                )
              })}
            </section>
          ))}
          {channelGroups.map((group) => (
            <TrayChannelSection key={group.channelId} group={group}
              iconUrl={channelIconUrl(channelsReport, group.channelId)}
              showTooltip={showTooltip} hideTooltip={hideTooltip} />
          ))}
        </div>
      </div>
      <footer className="tray-actions" ref={footer}>
        <button type="button" className="action-button tray-refresh" aria-disabled={busy} aria-busy={busy}
          aria-label="刷新" onClick={() => { if (!busy) void refreshAll() }}>
          {busy ? <LoaderCircle size={14} className="motion-safe:animate-spin" aria-hidden="true" />
            : <RotateCw size={14} aria-hidden="true" />}
          <span>{busy ? '刷新中…' : '刷新'}</span>
        </button>
        <span className="sr-only" role="status">{busy && (groups.length > 0 || channelGroups.length > 0) ? '正在刷新额度' : ''}</span>
        <button type="button" className="action-button tray-open" onClick={() => {
          setOpenFailed(false)
          void window.usageApi.trayOpenMain().catch(() => setOpenFailed(true))
        }}>打开主面板<ArrowUpRight size={14} aria-hidden="true" /></button>
      </footer>
      {tooltip && (
        <span ref={tipRef} className="tray-tip" role="tooltip"
          data-placement={tooltip.below ? 'below' : 'above'}
          style={{
            left: tooltip.left ?? 8,
            ...(tooltip.below
              ? { top: Math.round(tooltip.relBottom + 4) }
              : { bottom: Math.round(tooltip.panelHeight - tooltip.relTop + 4) }),
            visibility: tooltip.left === undefined ? 'hidden' : 'visible'
          }}>
          {tooltip.text}
        </span>
      )}
    </section>
  )
}

type ShowTooltip = (key: string, text: string | null, event: PointerEvent<HTMLElement>, onlyIfTruncated?: boolean) => void

function TrayChannelSection({ group, iconUrl, showTooltip, hideTooltip }: {
  group: ChannelGroup
  /** SPEC 030 §2.4 — the channel's own verified icon; absent when the host has none. */
  iconUrl?: string
  showTooltip: ShowTooltip
  hideTooltip: (key: string) => void
}) {
  const headingId = `tray-channel-${group.channelId}`
  return (
    <section className="tray-provider tray-channel" aria-labelledby={headingId}>
      <h2 id={headingId}><ChannelMark src={iconUrl} size={16} />{group.definition.name}</h2>
      {group.states.map((state) => (
        <TrayChannelRow key={state.instanceId} state={state} definition={group.definition}
          showTooltip={showTooltip} hideTooltip={hideTooltip} />
      ))}
    </section>
  )
}

function TrayChannelRow({ state, definition, showTooltip, hideTooltip }: {
  state: ChannelInstanceState
  definition: AnyChannelDefinition
  showTooltip: ShowTooltip
  hideTooltip: (key: string) => void
}) {
  const row = channelAccountRow(state, definition)
  const accountName = channelAccountName(state)
  const issue = state.issue ? channelIssueMessage(state.issue) : ''
  const nameTooltip = trayChannelNameTooltip(state, issue)
  const amount = trayChannelAmountText(row)
  const date = trayChannelDateText(row)
  const ratio = row.kind === 'vouchers' && row.hasReading ? row.voucherRatioPercent : null
  const nameKey = `channel-name:${state.instanceId}`
  const ratioKey = `channel-ratio:${state.instanceId}`
  const amountKey = `channel-amount:${state.instanceId}`
  const dateKey = `channel-date:${state.instanceId}`
  const amountTip = !row.hasReading && issue
    ? issue
    : row.estimated
      ? `估算余额 ${amount}${state.stale ? ' · 缓存数据' : ''}`
      : state.stale ? `${amount} · 缓存数据` : amount
  return (
    <div className="tray-channel-row" role="group" aria-label={channelRowCaption(row, definition)}
      data-channel-kind={row.kind} data-issue={state.issue ? 'true' : undefined}
      data-empty={!row.hasReading ? 'true' : undefined}>
      <span className="tray-ellipsis tray-channel-name"
        onPointerEnter={(event) => showTooltip(nameKey, nameTooltip.text,
          event, nameTooltip.onlyIfTruncated)}
        onPointerLeave={() => hideTooltip(nameKey)}>
        {state.issue && <TriangleAlert size={11} className="tray-channel-warning" aria-hidden="true" />}
        <span className="tray-ellipsis">
          {accountName.text}
          {accountName.env && <span className="sr-only">：{accountName.full}</span>}
        </span>
      </span>
      <span className="tray-channel-aux">
        {ratio !== null && (
          <span className="tray-channel-ratio" aria-hidden="true"
            onPointerEnter={(event) => showTooltip(ratioKey, `当前有效券剩余 ${Math.round(ratio)}%`, event)}
            onPointerLeave={() => hideTooltip(ratioKey)}>
            <span className="tray-channel-ratio-fill"
              data-nonzero={ratio > 0 ? 'true' : undefined}
              style={{ width: `${ratio}%` }} />
          </span>
        )}
      </span>
      <strong className="tray-channel-amount"
        onPointerEnter={(event) => showTooltip(amountKey, amountTip, event)}
        onPointerLeave={() => hideTooltip(amountKey)}>{amount}</strong>
      <span className="tray-channel-date"
        onPointerEnter={row.kind === 'vouchers' && date !== '—' ? (event) => showTooltip(dateKey, `最早到期 ${date}`, event) : undefined}
        onPointerLeave={row.kind === 'vouchers' && date !== '—' ? () => hideTooltip(dateKey) : undefined}>
        {row.kind === 'vouchers' ? date : ''}
      </span>
    </div>
  )
}
