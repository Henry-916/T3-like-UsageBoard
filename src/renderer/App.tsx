import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { UsageApi } from '../shared/ipc'
import { latestReleaseNote } from '../shared/releaseNotes'
import { totalTokens, type DisplayCurrency, type UsageProviderKind } from '../shared/types'
import { APP_VERSION } from '../shared/version'
import { AppModals, type AppModal } from './AppModals'
import { accountsStore } from './accountsCache'
import { CostTokenView } from './components/CostTokenView'
import { LimitsView } from './components/LimitsView'
import { ReleaseNotesDialog } from './components/ReleaseNotesDialog'
import { TopBar } from './components/TopBar'
import { useAppPreferences } from './hooks/useAppPreferences'
import { useChannelsData } from './hooks/useChannelsData'
import { useLimitsData } from './hooks/useLimitsData'
import { useSafeToEvict } from './hooks/useSafeToEvict'
import { useUpdates } from './hooks/useUpdates'
import { useUsageData } from './hooks/useUsageData'
import { readCachedUiHints, writeCachedUiHints, type CachedUiHints } from './rendererSnapshotCache'
import { isSafeToEvict } from './safeToEvict'
import { ranges, visibleUsage, type UsageRange, type UsageView } from './usagePresentation'

declare global {
  interface Window { usageApi: UsageApi }
}

type Modal = AppModal

export function App() {
  const [initialUiHints] = useState(readCachedUiHints)
  const [range, setRange] = useState<UsageRange>(initialUiHints.window ?? '30d')
  const [view, setView] = useState<UsageView>(initialUiHints.tab ?? 'cost')
  const [preferencesReady, setPreferencesReady] = useState(false)
  const modifiedPreferences = useRef({ window: false, tab: false, hiddenProviders: false })
  const [hiddenProviders, setHiddenProviders] = useState<UsageProviderKind[]>(initialUiHints.hiddenProviders ?? [])
  const hiddenProviderSet = useMemo(() => new Set(hiddenProviders), [hiddenProviders])
  const [modal, setModal] = useState<Modal | null>(null)
  const [windowError, setWindowError] = useState('')
  const [currencyError, setCurrencyError] = useState(false)
  const [maximized, setMaximized] = useState(false)
  const [autoReleaseNotes, setAutoReleaseNotes] = useState(false)
  const [windowVisible, setWindowVisible] = useState(() => document.visibilityState !== 'hidden')
  const autoReleaseShown = useRef(false)
  const maximizedRevision = useRef(0)
  // An account-view reopen defers the cooldown sync until the usage view returns.
  const reopenRefreshPending = useRef(false)
  const openHourStart = modal?.kind === 'period' && modal.period.kind === 'hour' ? modal.period.hourStart
    : modal?.kind === 'model' && modal.fromPeriod?.kind === 'hour' ? modal.fromPeriod.hourStart
    : modal?.kind === 'prices' && modal.returnTo?.fromPeriod?.kind === 'hour' ? modal.returnTo.fromPeriod.hourStart
    : undefined
  const keepHourlyWindow = openHourStart !== undefined
  const { summary, query, pending, refreshing, failed, refresh, refreshPeriod, reprice, refreshProvider,
    refreshForConfigChange, refreshIfStale } = useUsageData(range, openHourStart, preferencesReady)
  const limits = useLimitsData()
  const channels = useChannelsData()
  const updates = useUpdates()
  const { preferences: appPreferences, currency, showCurrencySwitch, usdToCny, usdToCnyFractionDigits, manualExchangeRate,
    save: saveAppPreferences } = useAppPreferences()
  // The hidden window may be reclaimed only while no dialog, form or unsaved draft is open.
  useSafeToEvict(isSafeToEvict({ modalOpen: modal !== null }))
  const costDisplay = useMemo(() => ({ currency, usdToCny, usdToCnyFractionDigits }), [currency, usdToCny, usdToCnyFractionDigits])
  const selectCurrency = (next: DisplayCurrency) => {
    if (next === currency) return
    setCurrencyError(false)
    void saveAppPreferences({ currency: next }).catch(() => setCurrencyError(true))
  }
  const activeRefreshing = view === 'limits'
    ? limits.refreshing || Boolean(channels.report?.refreshing)
    : refreshing
  const refreshLimits = limits.refresh
  const refreshChannels = channels.refresh
  const refreshActive = useCallback(() => {
    if (view === 'limits') {
      // The account view refreshes both families in parallel (SPEC 025 §2.5.2).
      void refreshLimits({ includeInactiveAntigravity: true })
      void refreshChannels()
    } else {
      void refresh()
    }
  }, [refresh, refreshChannels, refreshLimits, view])
  const seenModels = useMemo(() => summary?.seenModels ?? [...new Set(summary?.buckets.map((bucket) => bucket.model))], [summary])
  const visibleBuckets = useMemo(
    () => visibleUsage(summary?.buckets ?? [], hiddenProviderSet),
    [hiddenProviderSet, summary]
  )
  const windowModelTokens = useMemo(() => {
    const totals = new Map<string, number>()
    for (const bucket of visibleBuckets) {
      const key = bucket.model.toLowerCase()
      totals.set(key, (totals.get(key) ?? 0) + totalTokens(bucket.totals))
    }
    return totals
  }, [visibleBuckets])
  const unpricedModels = useMemo(() => {
    const models = new Set((summary?.unpricedModels ?? []).map((model) => model.toLowerCase()))
    for (const bucket of visibleBuckets) {
      if (bucket.unpricedRecords > 0) models.add(bucket.model.toLowerCase())
    }
    return models
  }, [summary, visibleBuckets])

  const runWindowAction = useCallback(async (action: 'minimize' | 'toggleMaximize' | 'hide') => {
    setWindowError('')
    try {
      if (action === 'toggleMaximize') {
        const revision = ++maximizedRevision.current
        const next = await window.usageApi.toggleMaximize()
        if (revision === maximizedRevision.current) setMaximized(next)
      } else {
        await window.usageApi[action]()
      }
    } catch {
      const messages = {
        minimize: '无法最小化窗口。',
        toggleMaximize: '无法切换窗口最大化状态。',
        hide: '无法将窗口隐藏到托盘。'
      }
      setWindowError(messages[action])
    }
  }, [])

  useEffect(() => {
    let active = true
    const revision = maximizedRevision.current
    // Native changes supersede any in-flight window state query or action response.
    const unsubscribe = window.usageApi?.onMaximizedChanged?.((next) => {
      if (!active) return
      maximizedRevision.current++
      setMaximized(next)
    })
    void window.usageApi?.isMaximized?.().then((next) => {
      if (active && revision === maximizedRevision.current) setMaximized(next)
    }).catch(() => undefined)
    return () => {
      active = false
      unsubscribe?.()
    }
  }, [])

  useEffect(() => {
    let active = true
    void window.usageApi.getUiPreferences().then(preferences => {
      if (!active) return
      const confirmed: CachedUiHints = {}
      if (!modifiedPreferences.current.window) {
        confirmed.window = preferences.window
        setRange(preferences.window ?? '30d')
      }
      if (!modifiedPreferences.current.tab) {
        confirmed.tab = preferences.tab
        setView(preferences.tab ?? 'cost')
      }
      if (!modifiedPreferences.current.hiddenProviders) {
        confirmed.hiddenProviders = preferences.hiddenProviders && [...new Set(preferences.hiddenProviders)]
        setHiddenProviders(confirmed.hiddenProviders ?? [])
      }
      writeCachedUiHints(confirmed)
    }).catch(() => undefined).finally(() => {
      if (active) setPreferencesReady(true)
    })
    return () => { active = false }
  }, [])

  useEffect(() => {
    let active = true
    void window.usageApi.getWhatsNew().then((status) => {
      if (active && status.shouldShow) setAutoReleaseNotes(true)
    }).catch(() => undefined)
    return () => { active = false }
  }, [])

  useEffect(() => {
    const update = () => setWindowVisible(document.visibilityState !== 'hidden')
    document.addEventListener('visibilitychange', update)
    return () => document.removeEventListener('visibilitychange', update)
  }, [])

  // A tray/minimize reopen refreshes usage only on the usage views. The
  // account view defers it so reopening never starts a scan it never shows.
  useEffect(() => {
    const unsubscribe = window.usageApi.onMainReopened?.(() => {
      if (view === 'limits') {
        reopenRefreshPending.current = true
        return
      }
      refreshIfStale(30_000, keepHourlyWindow)
    })
    return () => unsubscribe?.()
  }, [keepHourlyWindow, refreshIfStale, view])

  useEffect(() => {
    if (view === 'limits' || !reopenRefreshPending.current) return
    reopenRefreshPending.current = false
    refreshIfStale(30_000, keepHourlyWindow)
  }, [keepHourlyWindow, refreshIfStale, view])

  useEffect(() => {
    // One account cache for the renderer's lifetime; pushes keep it current while settings is closed.
    return accountsStore().connect()
  }, [])

  useEffect(() => {
    if (!autoReleaseNotes || autoReleaseShown.current || modal !== null || !windowVisible) return
    const note = latestReleaseNote(APP_VERSION)
    if (!note) return
    autoReleaseShown.current = true
    setModal({ kind: 'whatsNew', note })
  }, [autoReleaseNotes, modal, windowVisible])

  const closeReleaseNotes = useCallback(() => {
    setAutoReleaseNotes(false)
    setModal(null)
    void window.usageApi.markWhatsNewSeen().catch(() => undefined)
  }, [])

  const selectRange = useCallback((next: UsageRange) => {
    modifiedPreferences.current.window = true
    setRange(next)
    writeCachedUiHints({ window: next })
    void window.usageApi.saveUiPreferences({ window: next }).catch(() => undefined)
  }, [])

  const selectView = useCallback((next: UsageView) => {
    modifiedPreferences.current.tab = true
    setView(next)
    writeCachedUiHints({ tab: next })
    void window.usageApi.saveUiPreferences({ tab: next }).catch(() => undefined)
  }, [])

  const selectHiddenProviders = useCallback((next: UsageProviderKind[]) => {
    modifiedPreferences.current.hiddenProviders = true
    setHiddenProviders(next)
    writeCachedUiHints({ hiddenProviders: next })
    void window.usageApi.saveUiPreferences({ hiddenProviders: next }).catch(() => undefined)
  }, [])

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.repeat || modal ||
          document.querySelector(':popover-open, dialog[open]')) return
      const target = event.target
      if (target instanceof HTMLElement &&
          (target.isContentEditable || target.closest('input, select, textarea'))) return
      if (event.key === 'Escape') {
        event.preventDefault()
        void runWindowAction('hide')
      } else if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && view !== 'limits') {
        const match = /^(?:Digit|Numpad)([1-4])$/.exec(event.code)
        if (match) {
          event.preventDefault()
          selectRange(ranges[Number(match[1]) - 1].value)
        }
      } else if (!event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey) {
        const key = event.key.toLowerCase()
        if (key === 'r' && !activeRefreshing) {
          event.preventDefault()
          refreshActive()
        } else if (key === 'c' || key === 't' || key === 'a') {
          event.preventDefault()
          selectView(key === 'c' ? 'cost' : key === 't' ? 'tokens' : 'limits')
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [activeRefreshing, modal, refreshActive, runWindowAction, selectRange, selectView, view])

  const metric = view === 'tokens' ? 'tokens' : 'cost'
  return (
    <div className="app-shell">
      <TopBar hiddenProviders={hiddenProviders} range={range} view={view} refreshing={activeRefreshing} maximized={maximized}
        updates={updates} settingsAboutOpen={modal?.kind === 'settings' && modal.section === 'about'}
        currency={currency} showCurrencySwitch={showCurrencySwitch} usdToCny={usdToCny}
        manualExchangeRate={manualExchangeRate} onCurrency={selectCurrency}
        channels={channels.report} hiddenChannels={channels.report?.hiddenChannels ?? []}
        onHiddenChannels={(ids) => void channels.saveHidden(ids)}
        onHiddenProviders={selectHiddenProviders} onRange={selectRange} onView={selectView} onRefresh={refreshActive}
        onSettings={() => setModal({ kind: 'settings', section: 'accounts' })}
        onWindow={(action) => void runWindowAction(action)} />
      <main className="app-scroll">
        <div className="usage-container">
          {(windowError || (view !== 'limits' && (currencyError || failed))) && (
            <div className="inline-notice notice-error" role="alert">
              {windowError && <p>{windowError}</p>}
              {view !== 'limits' && currencyError && <p>无法保存显示币种。</p>}
              {view !== 'limits' && failed && <div className="flex flex-wrap items-center gap-3">
                <p>{summary ? '无法更新用量，仍显示上次读取的数据。' : '无法读取用量。'}</p>
                <button type="button" className="action-button" onClick={refresh}>重试</button>
              </div>}
            </div>
          )}
          {view === 'limits' ? <LimitsView report={limits.report} hiddenProviders={hiddenProviderSet} loading={limits.loading}
            refreshing={limits.refreshing} failed={limits.failed}
            channels={channels.report} hiddenChannels={channels.report?.hiddenChannels ?? []}
            onChannelRefresh={(instanceId) => void channels.refresh(instanceId ? { instanceId } : undefined)}
            onRefresh={refreshActive}
            onAfterSwitch={() => limits.refresh()}
            onReport={limits.applyReport}
            onOpenAccounts={() => setModal({ kind: 'settings', section: 'accounts' })} /> :
            summary && query ? <CostTokenView summary={summary} query={query} metric={metric} hiddenProviders={hiddenProviderSet}
              costDisplay={costDisplay} pending={pending} onModel={(model) => setModal({ kind: 'model', model })}
              onPeriod={(period) => setModal({ kind: 'period', period })} /> :
              pending ? <UsageSkeleton /> : null}
        </div>
      </main>
      <AppModals modal={modal} onModal={setModal} summary={summary} query={query} metric={metric}
        costDisplay={costDisplay} appPreferences={appPreferences}
        onSaveAppPreferences={saveAppPreferences}
        hiddenProviders={hiddenProviderSet} seenModels={seenModels} unpricedModels={unpricedModels}
        windowModelTokens={windowModelTokens} refreshPeriod={refreshPeriod}
        refreshProvider={refreshProvider} reprice={reprice} onAccountsChanged={refreshForConfigChange} updates={updates} />
      {modal?.kind === 'whatsNew' && <ReleaseNotesDialog note={modal.note} onClose={closeReleaseNotes} />}
    </div>
  )
}

function UsageSkeleton() {
  return (
    <div className="usage-overview" aria-busy="true">
      <p role="status" className="sr-only">正在读取用量</p>
      <div className="usage-hero" aria-hidden="true">
        <div className="usage-overview-side">
          <div className="space-y-2"><div className="skeleton h-10 w-32" /><div className="skeleton h-3 w-24" /></div>
          {[0, 1, 2, 3].map((index) => <div key={index} className="space-y-2">
            <div className="skeleton h-3 w-3/4" /><div className="skeleton h-2.5 w-1/2" />
          </div>)}
        </div>
        <div className="flex flex-col gap-3">
          <div className="skeleton h-4 w-20" />
          <div className="skeleton skeleton-chart" />
        </div>
      </div>
      <section>
        <h2 className="section-title">总计</h2>
        <div className="totals-grid mt-2" aria-hidden="true">
          {[0, 1, 2, 3, 4].map((index) => <div key={index} className="space-y-2">
            <div className="skeleton h-3 w-16" /><div className="skeleton h-5 w-14" />
          </div>)}
        </div>
      </section>
    </div>
  )
}
