import { ArrowUpRight, LoaderCircle, RotateCw, Ticket } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent } from 'react'
import type { UsageProviderKind } from '../../shared/types'
import { useLimitsData } from '../hooks/useLimitsData'
import { limitTimeLeft } from '../limitsPresentation'
import {
  trayCreditTooltip, trayGroups, trayPercentTooltip, trayQuotaTooltip, trayResetTime, trayResetTooltip, trayWindowLabel
} from '../trayPresentation'
import { providerInfo } from '../usagePresentation'
import { accountSwitchErrorMessage } from './AccountsDialog'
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
  const [hidden, setHidden] = useState<UsageProviderKind[] | null>(null)
  const [now, setNow] = useState(Date.now)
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

  useEffect(() => {
    const updateTime = () => setNow(Date.now())
    const interval = window.setInterval(updateTime, 15_000)
    window.addEventListener('focus', updateTime)
    return () => {
      window.clearInterval(interval)
      window.removeEventListener('focus', updateTime)
    }
  }, [])

  useEffect(() => window.usageApi.onTrayEscape(() => {
    if (switching !== null) return
    if (confirming) {
      setConfirming(null)
      setSwitchError('')
    } else void window.usageApi.trayHide()
  }), [confirming, switching])

  useEffect(() => {
    function resetOnBlur() {
      if (switching !== null) return
      setConfirming(null)
      setSwitchError('')
      setTooltip(null)
    }
    window.addEventListener('blur', resetOnBlur)
    return () => window.removeEventListener('blur', resetOnBlur)
  }, [switching])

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
  const pending = loading || hidden === null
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

  return (
    <section ref={panelRef} className="tray-panel" role="dialog" aria-label="托盘额度"
      onPointerLeave={() => setTooltip(null)}>
      <div className="tray-scroll" ref={list} tabIndex={canScroll ? 0 : undefined} role="region" aria-label="账号额度"
        onScroll={() => setTooltip(null)}>
        <div className="tray-content" ref={content}>
          {openFailed && <p className="tray-notice" role="alert">无法打开主面板。</p>}
          {groups.length === 0 && (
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
        </div>
      </div>
      <footer className="tray-actions" ref={footer}>
        <button type="button" className="action-button tray-refresh" aria-disabled={refreshing} aria-busy={refreshing}
          aria-label="刷新" onClick={() => { if (!refreshing) void refresh({ includeInactiveAntigravity: true }) }}>
          {refreshing ? <LoaderCircle size={14} className="motion-safe:animate-spin" aria-hidden="true" />
            : <RotateCw size={14} aria-hidden="true" />}
          <span>{refreshing ? '刷新中…' : '刷新'}</span>
        </button>
        <span className="sr-only" role="status">{refreshing && groups.length > 0 ? '正在刷新额度' : ''}</span>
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
