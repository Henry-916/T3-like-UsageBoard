import { ArrowLeft, History, Info, LoaderCircle, SlidersHorizontal, Tag, Ticket, Users, Wallet, X, Zap } from 'lucide-react'
import { useCallback, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { latestReleaseNote } from '../../shared/releaseNotes'
import type { AppPreferencesPatch, AppPreferencesSnapshot } from '../../shared/types'
import { APP_VERSION } from '../../shared/version'
import type { UpdateControls } from '../hooks/useUpdates'
import { updateActionLabel, updateStatusLabel, versionLabel } from '../updatePresentation'
import { AccountsPanel, type AccountsPanelGuard } from './AccountsDialog'
import { AutomationSettingsPage, useAutomationSettings } from './AutomationSettings'
import { ExternalChannelsPanel, type ExternalChannelsPanelGuard } from './ExternalChannelsPanel'
import { PreferencesSettings } from './PreferencesSettings'
import { PriceOverridesPanel } from './PriceOverridesDialog'
import { ReleaseNotesDialog } from './ReleaseNotesDialog'
import { channelsApiAvailable } from '../hooks/useChannelsData'
import '../styles/settings.css'

const sectionTitles = {
  accounts: '账号',
  channels: '外部渠道',
  prices: '模型价格',
  preferences: '偏好设置',
  'automation-wakeup': '自动唤醒',
  'automation-redeem': '自动重置',
  'automation-history': '执行记录',
  about: '关于与更新'
} as const

export type SettingsSection = keyof typeof sectionTitles

const sectionIcons = {
  accounts: Users,
  channels: Wallet,
  prices: Tag,
  preferences: SlidersHorizontal,
  'automation-wakeup': Zap,
  'automation-redeem': Ticket,
  'automation-history': History,
  about: Info
} as const

const navigation: readonly { label: string; sections: readonly SettingsSection[] }[] = [
  { label: '通用', sections: ['accounts', 'channels', 'prices', 'preferences'] },
  { label: '自动化', sections: ['automation-wakeup', 'automation-redeem', 'automation-history'] },
  { label: '系统', sections: ['about'] }
]

function moveNavFocus(event: KeyboardEvent<HTMLElement>) {
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
  const index = buttons.findIndex((button) => button === event.target)
  if (index < 0) return
  const last = buttons.length - 1
  let next: number
  switch (event.key) {
    case 'ArrowUp': next = index === 0 ? last : index - 1; break
    case 'ArrowDown': next = index === last ? 0 : index + 1; break
    case 'Home': next = 0; break
    case 'End': next = last; break
    default: return
  }
  event.preventDefault()
  buttons[next]?.focus()
}

function AboutSettings({ updates, onReleaseNotes }: { updates: UpdateControls; onReleaseNotes?: () => void }) {
  const version = versionLabel(updates.state?.currentVersion) || versionLabel(APP_VERSION)
  const status = updates.feedback?.text ?? updateStatusLabel(updates.state)
  const updating = updates.state?.status === 'checking' || updates.state?.status === 'downloading'
  return (
    <div className="settings-about">
      <div className="settings-about-row">
        <div className="settings-about-meta"><strong>T3-like-UsageBoard</strong><span>{version}</span></div>
        <button type="button" className="action-button" disabled={!onReleaseNotes} aria-haspopup="dialog"
          onClick={onReleaseNotes}>查看更新日志</button>
      </div>
      <div className="settings-about-row">
        <div className="settings-about-meta">
          <strong>软件更新</strong>
          <span role="status" className={updates.feedback?.error ? 'settings-update-error' : undefined}>{status}</span>
        </div>
        <button type="button" className="action-button" disabled={updates.disabled} onClick={() => void updates.run()}>
          {updating && <LoaderCircle size={13} className="motion-safe:animate-spin" aria-hidden="true" />}
          {updateActionLabel(updates.state, 'footer')}
        </button>
      </div>
    </div>
  )
}

type PriceStatus = { changed: boolean; saving: boolean }

export function SettingsDialog({ section, onSectionChange, onClose, onAccountsChanged, updates,
  models, unpricedModels, windowModelTokens, seenModelTokens, reprice,
  appPreferences, onSaveAppPreferences }: {
  section: SettingsSection
  onSectionChange: (section: SettingsSection) => void
  onClose: () => void
  onAccountsChanged: () => void
  updates: UpdateControls
  models: readonly string[]
  unpricedModels?: ReadonlySet<string>
  windowModelTokens?: ReadonlyMap<string, number>
  seenModelTokens?: Readonly<Record<string, number>>
  reprice: () => Promise<void>
  appPreferences?: AppPreferencesSnapshot
  onSaveAppPreferences?: (patch: AppPreferencesPatch) => Promise<void>
}) {
  const titleId = useId()
  const confirmationId = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const accountsGuard = useRef<AccountsPanelGuard>(null)
  const channelsGuard = useRef<ExternalChannelsPanelGuard>(null)
  const leaveInFlight = useRef(false)
  const continueButton = useRef<HTMLButtonElement>(null)
  const focusBeforeConfirm = useRef<HTMLElement | null>(null)
  const [accountsLocked, setAccountsLocked] = useState(false)
  const [channelsLocked, setChannelsLocked] = useState(false)
  const [priceStatus, setPriceStatus] = useState<PriceStatus>({ changed: false, saving: false })
  const [pendingLeave, setPendingLeave] = useState<SettingsSection | null | undefined>(undefined)
  const [footerTarget, setFooterTarget] = useState<HTMLDivElement | null>(null)
  const [showNotes, setShowNotes] = useState(false)
  // SPEC 028 §2.1 — 管理渠道 takes over the settings header, so this page needs no second title.
  const [channelsManage, setChannelsManage] = useState(false)
  // A preload without the channel API never offers a page it cannot fill; an older caller
  // that still asks for 外部渠道 lands on 账号 instead of an inert loading page.
  const channelsAvailable = channelsApiAvailable()
  const activeSection: SettingsSection = !channelsAvailable && section === 'channels' ? 'accounts' : section
  const navGroups = navigation.map((group) => ({
    label: group.label,
    sections: channelsAvailable ? group.sections : group.sections.filter((item) => item !== 'channels')
  }))
  const automation = useAutomationSettings({
    // Only the pages that list exclusion chips pull the account list; the rest keep
    // the lightweight automation snapshot (still needed for the redeem red dot).
    withAccounts: activeSection === 'automation-wakeup' || activeSection === 'automation-redeem'
  })
  const note = latestReleaseNote(APP_VERSION)
  const inPrices = activeSection === 'prices'
  const locked = (activeSection === 'accounts' && accountsLocked) || (activeSection === 'channels' && channelsLocked) ||
    (inPrices && priceStatus.saving)
  const confirming = inPrices && priceStatus.changed && pendingLeave !== undefined
  // `cancel` may become non-cancelable after repeated close requests. Keep
  // guarded pages opted out of native dismissal until their guard allows it.
  const guarded = activeSection === 'accounts' || activeSection === 'channels' ||
    (inPrices && (priceStatus.changed || priceStatus.saving))

  useLayoutEffect(() => {
    const node = dialog.current
    node?.showModal()
    node?.querySelector<HTMLButtonElement>('[aria-current="page"]')?.focus()
    return () => { node?.close() }
  }, [])

  useLayoutEffect(() => {
    if (content.current) content.current.scrollTop = 0
  }, [activeSection])

  // Switching pages always leaves 管理渠道, so its header never outlives the page.
  useLayoutEffect(() => {
    setChannelsManage(false)
  }, [activeSection])

  useLayoutEffect(() => {
    if (confirming) continueButton.current?.focus()
  }, [confirming])

  const onPriceStatusChange = useCallback((status: PriceStatus) => {
    setPriceStatus(status)
    if (!status.changed) setPendingLeave(undefined)
  }, [])

  // The accounts cache is shared with the automation pages, so writes already reach their chips.

  function leave(target: SettingsSection | null) {
    setPendingLeave(undefined)
    if (inPrices) setPriceStatus({ changed: false, saving: false })
    if (activeSection === 'about') updates.dismissFeedback()
    if (target === null) onClose()
    else onSectionChange(target)
  }

  async function requestLeave(target: SettingsSection | null) {
    if (target === activeSection || locked || leaveInFlight.current) return
    if (inPrices && priceStatus.changed) {
      if (!confirming) focusBeforeConfirm.current = document.activeElement instanceof HTMLElement
        ? document.activeElement : null
      setPendingLeave(target)
      return
    }
    const guard = activeSection === 'accounts' ? accountsGuard.current
      : activeSection === 'channels' ? channelsGuard.current
        : null
    if (guard) {
      leaveInFlight.current = true
      try {
        if (!(await guard.prepareLeave())) return
      } finally {
        leaveInFlight.current = false
      }
    }
    leave(target)
  }

  function continueEditing() {
    setPendingLeave(undefined)
    focusBeforeConfirm.current?.focus()
    focusBeforeConfirm.current = null
  }

  const status = updates.state?.status
  const dots = {
    prices: priceStatus.changed,
    'automation-redeem': automation.pendingCredits.length > 0,
    about: status === 'available' || status === 'downloaded'
  }

  return (
    <>
      <dialog ref={dialog} className="usage-dialog settings-dialog" aria-labelledby={titleId}
        closedby={guarded ? 'none' : undefined}
        onCancel={(event) => {
          if (event.target !== event.currentTarget) return
          event.preventDefault()
          void requestLeave(null)
        }}
        onKeyDown={(event) => {
          if (!guarded || event.defaultPrevented || event.key !== 'Escape' ||
              (event.target as Element).closest('dialog') !== event.currentTarget) return
          event.preventDefault()
          if (!event.repeat) void requestLeave(null)
        }}>
        <aside className="settings-sidebar">
          <h2 id={titleId}>设置</h2>
          <nav className="settings-nav" aria-label="设置分类" onKeyDown={moveNavFocus}>
            {navGroups.map(({ label, sections }) => sections.length === 0 ? null : (
              <div key={sections[0]} className="settings-nav-group">
                <div className="settings-nav-label">{label}</div>
                {sections.map((item) => {
                  const Icon = sectionIcons[item]
                  return (
                    <button key={item} type="button" className="settings-nav-item" aria-current={item === activeSection ? 'page' : undefined}
                      disabled={locked && item !== activeSection} onClick={() => void requestLeave(item)}>
                      <Icon size={14} strokeWidth={1.6} aria-hidden="true" />
                      {sectionTitles[item]}
                      {item in dots && dots[item as keyof typeof dots] &&
                        <span className="settings-nav-dot" data-tone={item === 'automation-redeem' ? 'warning' : undefined} aria-hidden="true" />}
                    </button>
                  )
                })}
              </div>
            ))}
          </nav>
        </aside>
        <div className="settings-detail">
          <header className="settings-header">
            {activeSection === 'channels' && channelsManage ? (
              <div className="settings-heading settings-heading-back">
                <button type="button" className="icon-button settings-heading-arrow" aria-label="返回外部渠道"
                  title="返回" disabled={channelsLocked} onClick={() => setChannelsManage(false)}>
                  <ArrowLeft size={15} aria-hidden="true" />
                </button>
                <h3>管理渠道</h3>
              </div>
            ) : (
              <div className="settings-heading">
                <h3>{sectionTitles[activeSection]}</h3>
                {activeSection === 'automation-wakeup' &&
                  <p className="settings-subtitle">周额度重置后自动发一条短消息，开启新一轮倒计时</p>}
                {activeSection === 'channels' &&
                  <p className="settings-subtitle">手动添加的账号凭据仅在本机加密保存。</p>}
              </div>
            )}
            <button type="button" className="icon-button dialog-close" aria-label="关闭弹窗" title="关闭 (Esc)"
              disabled={locked} onClick={() => void requestLeave(null)}><X size={16} aria-hidden="true" /></button>
          </header>
          <div className="settings-content" ref={content}>
            {activeSection === 'accounts' ? (
              <AccountsPanel onChanged={onAccountsChanged} guardRef={accountsGuard} onLockedChange={setAccountsLocked} />
            ) : activeSection === 'channels' ? (
              <ExternalChannelsPanel guardRef={channelsGuard} onLockedChange={setChannelsLocked}
                managing={channelsManage} onManagingChange={setChannelsManage} />
            ) : activeSection === 'prices' ? (
              <PriceOverridesPanel models={models} unpricedModels={unpricedModels} windowModelTokens={windowModelTokens}
                seenModelTokens={seenModelTokens} onSaved={reprice} footerTarget={footerTarget} onStatusChange={onPriceStatusChange} />
            ) : activeSection === 'about' ? (
              <AboutSettings updates={updates} onReleaseNotes={note ? () => setShowNotes(true) : undefined} />
            ) : activeSection === 'preferences' ? (
              <PreferencesSettings preferences={appPreferences} onSave={onSaveAppPreferences} />
            ) : (
              <AutomationSettingsPage section={activeSection} automation={automation} />
            )}
          </div>
          {inPrices && <footer className="settings-footer">
            {confirming && <div className="settings-confirm">
              <span id={confirmationId}>价格更改尚未保存</span>
              <div className="settings-confirm-actions">
                <button type="button" className="action-button" ref={continueButton}
                  aria-describedby={confirmationId} onClick={continueEditing}>继续编辑</button>
                <button type="button" className="action-button" disabled={locked}
                  onClick={() => leave(pendingLeave)}>放弃并离开</button>
              </div>
            </div>}
            <div ref={setFooterTarget} />
          </footer>}
        </div>
      </dialog>
      {showNotes && note && <ReleaseNotesDialog note={note} stacked onClose={() => setShowNotes(false)} />}
    </>
  )
}
