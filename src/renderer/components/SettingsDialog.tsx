import { History, Info, LoaderCircle, SlidersHorizontal, Tag, Ticket, Users, X, Zap } from 'lucide-react'
import { useCallback, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { latestReleaseNote } from '../../shared/releaseNotes'
import type { AppPreferencesPatch, AppPreferencesSnapshot } from '../../shared/types'
import { APP_VERSION } from '../../shared/version'
import type { UpdateControls } from '../hooks/useUpdates'
import { updateActionLabel, updateStatusLabel, versionLabel } from '../updatePresentation'
import { AccountsPanel, type AccountsPanelGuard } from './AccountsDialog'
import { AutomationSettingsPage, useAutomationSettings } from './AutomationSettings'
import { PreferencesSettings } from './PreferencesSettings'
import { PriceOverridesPanel } from './PriceOverridesDialog'
import { ReleaseNotesDialog } from './ReleaseNotesDialog'
import '../styles/settings.css'

const sectionTitles = {
  accounts: '账号',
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
  prices: Tag,
  preferences: SlidersHorizontal,
  'automation-wakeup': Zap,
  'automation-redeem': Ticket,
  'automation-history': History,
  about: Info
} as const

const navigation: readonly { label: string; sections: readonly SettingsSection[] }[] = [
  { label: '通用', sections: ['accounts', 'prices', 'preferences'] },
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
  appPreferences, onSaveAppPreferences, onRefreshExchangeRate }: {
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
  onRefreshExchangeRate?: () => Promise<void>
}) {
  const titleId = useId()
  const confirmationId = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const accountsGuard = useRef<AccountsPanelGuard>(null)
  const accountLeaveInFlight = useRef(false)
  const continueButton = useRef<HTMLButtonElement>(null)
  const focusBeforeConfirm = useRef<HTMLElement | null>(null)
  const [accountsLocked, setAccountsLocked] = useState(false)
  const [priceStatus, setPriceStatus] = useState<PriceStatus>({ changed: false, saving: false })
  const [pendingLeave, setPendingLeave] = useState<SettingsSection | null | undefined>(undefined)
  const [footerTarget, setFooterTarget] = useState<HTMLDivElement | null>(null)
  const [showNotes, setShowNotes] = useState(false)
  const automation = useAutomationSettings()
  const refreshAutomationAccounts = automation.retryAccounts
  const note = latestReleaseNote(APP_VERSION)
  const inPrices = section === 'prices'
  const locked = (section === 'accounts' && accountsLocked) || (inPrices && priceStatus.saving)
  const confirming = inPrices && priceStatus.changed && pendingLeave !== undefined
  // `cancel` may become non-cancelable after repeated close requests. Keep
  // guarded pages opted out of native dismissal until their guard allows it.
  const guarded = section === 'accounts' || (inPrices && (priceStatus.changed || priceStatus.saving))

  useLayoutEffect(() => {
    const node = dialog.current
    node?.showModal()
    node?.querySelector<HTMLButtonElement>('[aria-current="page"]')?.focus()
    return () => { node?.close() }
  }, [])

  useLayoutEffect(() => {
    if (content.current) content.current.scrollTop = 0
  }, [section])

  useLayoutEffect(() => {
    if (confirming) continueButton.current?.focus()
  }, [confirming])

  const onPriceStatusChange = useCallback((status: PriceStatus) => {
    setPriceStatus(status)
    if (!status.changed) setPendingLeave(undefined)
  }, [])

  const onAccountsChangedInSettings = useCallback(() => {
    refreshAutomationAccounts()
    onAccountsChanged()
  }, [onAccountsChanged, refreshAutomationAccounts])

  function leave(target: SettingsSection | null) {
    setPendingLeave(undefined)
    if (inPrices) setPriceStatus({ changed: false, saving: false })
    if (section === 'about') updates.dismissFeedback()
    if (target === null) onClose()
    else onSectionChange(target)
  }

  async function requestLeave(target: SettingsSection | null) {
    if (target === section || locked || accountLeaveInFlight.current) return
    if (inPrices && priceStatus.changed) {
      if (!confirming) focusBeforeConfirm.current = document.activeElement instanceof HTMLElement
        ? document.activeElement : null
      setPendingLeave(target)
      return
    }
    if (section === 'accounts' && accountsGuard.current) {
      accountLeaveInFlight.current = true
      try {
        if (!(await accountsGuard.current.prepareLeave())) return
      } finally {
        accountLeaveInFlight.current = false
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
            {navigation.map(({ label, sections }) => (
              <div key={sections[0]} className="settings-nav-group">
                <div className="settings-nav-label">{label}</div>
                {sections.map((item) => {
                  const Icon = sectionIcons[item]
                  return (
                    <button key={item} type="button" className="settings-nav-item" aria-current={item === section ? 'page' : undefined}
                      disabled={locked && item !== section} onClick={() => void requestLeave(item)}>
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
            <div className="settings-heading">
              <h3>{sectionTitles[section]}</h3>
              {section === 'automation-wakeup' &&
                <p className="settings-subtitle">额度重置后自动发一条短消息，开启新一轮倒计时</p>}
            </div>
            <button type="button" className="icon-button dialog-close" aria-label="关闭弹窗" title="关闭 (Esc)"
              disabled={locked} onClick={() => void requestLeave(null)}><X size={16} aria-hidden="true" /></button>
          </header>
          <div className="settings-content" ref={content}>
            {section === 'accounts' ? (
              <AccountsPanel onChanged={onAccountsChangedInSettings} guardRef={accountsGuard} onLockedChange={setAccountsLocked} />
            ) : section === 'prices' ? (
              <PriceOverridesPanel models={models} unpricedModels={unpricedModels} windowModelTokens={windowModelTokens}
                seenModelTokens={seenModelTokens} onSaved={reprice} footerTarget={footerTarget} onStatusChange={onPriceStatusChange} />
            ) : section === 'about' ? (
              <AboutSettings updates={updates} onReleaseNotes={note ? () => setShowNotes(true) : undefined} />
            ) : section === 'preferences' ? (
              <PreferencesSettings preferences={appPreferences} onSave={onSaveAppPreferences}
                onRefreshRate={onRefreshExchangeRate} />
            ) : (
              <AutomationSettingsPage section={section} automation={automation} />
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
