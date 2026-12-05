import { RotateCcw } from 'lucide-react'
import { useId, useRef, useState } from 'react'
import type { AppPreferencesPatch, AppPreferencesSnapshot } from '../../shared/types'
import { formatRate } from '../currencyPresentation'

export type RateInput = { kind: 'auto' } | { kind: 'value'; value: number } | { kind: 'invalid' }

/** Empty means "use the automatic rate"; only a plain positive number up to 1000 is manual. */
export function parseRateInput(input: string): RateInput {
  const trimmed = input.trim()
  if (trimmed === '') return { kind: 'auto' }
  const value = Number(trimmed)
  if (!Number.isFinite(value) || value <= 0 || value > 1000) return { kind: 'invalid' }
  return { kind: 'value', value }
}

export function rateSourceLabel(preferences: AppPreferencesSnapshot): '自动' | '手动' | '离线默认' {
  if (preferences.customUsdToCnyRate !== null) return '手动'
  return preferences.exchangeRate.source === 'fallback' ? '离线默认' : '自动'
}

interface Props {
  preferences?: AppPreferencesSnapshot
  onSave?: (patch: AppPreferencesPatch) => Promise<void>
}

export function PreferencesSettings({ preferences, onSave }: Props) {
  const [draft, setDraft] = useState<string | null>(null)
  const [pending, setPending] = useState(0)
  const [rateError, setRateError] = useState('')
  const [saveError, setSaveError] = useState('')
  // Patches apply one after another, so a click that follows an input's blur
  // never reads a half-written config or gets swallowed by a saving state.
  const queue = useRef<Promise<void> | null>(null)
  // The last rate written from this page, even before the snapshot catches up.
  // It lets reset cancel a manual write that is still in flight.
  const rateIntent = useRef<'auto' | 'manual' | null>(null)
  const startupId = useId()
  const displayId = useId()
  const currencySwitchId = useId()
  const currencySwitchLabelId = useId()
  const launchId = useId()
  const launchLabelId = useId()
  const trayId = useId()
  const trayLabelId = useId()
  const rateId = useId()
  const rateErrorId = useId()

  if (!preferences) {
    return <p className="preferences-loading" role="status">正在读取偏好设置…</p>
  }

  const manualRate = preferences.customUsdToCnyRate
  const effectiveRate = manualRate ?? preferences.exchangeRate.usdToCny
  const source = rateSourceLabel(preferences)
  const busy = pending > 0
  const rateValue = draft ?? (manualRate === null ? '' : String(manualRate))
  const canResetRate = manualRate !== null || draft !== null || rateIntent.current === 'manual'

  function enqueue(patch: AppPreferencesPatch): Promise<void> {
    if (!onSave) return Promise.resolve()
    setPending((count) => count + 1)
    const previous = queue.current
    const run = previous ? previous.then(() => onSave(patch)) : onSave(patch)
    const settled = run.catch(() => undefined)
    queue.current = settled
    void settled.then(() => {
      if (queue.current === settled) queue.current = null
      setPending((count) => count - 1)
    })
    return run
  }

  function save(patch: AppPreferencesPatch) {
    setSaveError('')
    void enqueue(patch).catch(() => setSaveError('无法保存偏好设置，请重试。'))
  }

  function saveRate(next: number | null, typed: string) {
    rateIntent.current = next === null ? 'auto' : 'manual'
    setRateError('')
    setSaveError('')
    void enqueue({ customUsdToCnyRate: next })
      // A draft typed while this write was in flight must survive the reply.
      .then(() => setDraft((current) => current === typed ? null : current))
      .catch(() => {
        // Keep the user's text so a failed write can be retried as typed.
        setDraft(typed)
        setSaveError('无法保存偏好设置，请重试。')
      })
  }

  function commitRate() {
    const parsed = parseRateInput(rateValue)
    if (parsed.kind === 'invalid') {
      setRateError('请输入大于 0 且不超过 1000 的汇率')
      return
    }
    if (parsed.kind === 'auto' ? manualRate === null : parsed.value === manualRate) {
      setRateError('')
      setDraft(null)
      return
    }
    saveRate(parsed.kind === 'auto' ? null : parsed.value, rateValue)
  }

  function resetRate() {
    setDraft(null)
    setRateError('')
    // Also clear a manual value that was queued but is not in the snapshot yet.
    if (manualRate !== null || rateIntent.current === 'manual') {
      rateIntent.current = 'auto'
      save({ customUsdToCnyRate: null })
    }
  }

  return (
    <div className="preferences-page" aria-busy={busy}>
      <p role="status" className="sr-only">{pending > 0 ? '正在保存偏好设置…' : ''}</p>
      {saveError && <p className="preferences-error" role="alert">{saveError}</p>}

      <section className="preferences-group" aria-labelledby={startupId}>
        <h4 id={startupId} className="preferences-group-title">启动</h4>
        <div className="preferences-row">
          <label id={launchLabelId} className="preferences-label" htmlFor={launchId}>开机自启</label>
          <span className="account-toggle">
            <input id={launchId} type="checkbox" role="switch" aria-labelledby={launchLabelId}
              checked={preferences.launchAtLogin}
              onChange={(event) => save({ launchAtLogin: event.currentTarget.checked })} />
          </span>
        </div>
        <div className="preferences-row">
          <label id={trayLabelId} className="preferences-label" htmlFor={trayId}>启动到托盘</label>
          <span className="account-toggle">
            <input id={trayId} type="checkbox" role="switch" aria-labelledby={trayLabelId}
              checked={preferences.startToTray}
              onChange={(event) => save({ startToTray: event.currentTarget.checked })} />
          </span>
        </div>
      </section>

      <section className="preferences-group" aria-labelledby={displayId}>
        <h4 id={displayId} className="preferences-group-title">费用显示</h4>
        <div className="preferences-row">
          <label id={currencySwitchLabelId} className="preferences-label" htmlFor={currencySwitchId}>显示币种切换</label>
          <span className="account-toggle">
            <input id={currencySwitchId} type="checkbox" role="switch" aria-labelledby={currencySwitchLabelId}
              checked={preferences.showCurrencySwitch}
              onChange={(event) => save({ showCurrencySwitch: event.currentTarget.checked })} />
          </span>
        </div>
        <div className="preferences-row preferences-rate-row">
          <div className="preferences-rate-meta">
            <label className="preferences-label" htmlFor={rateId}>参考汇率</label>
            <span className="preferences-rate-value">
              {`1 USD ≈ ${formatRate(effectiveRate)} CNY`}
              <span className="preferences-rate-source">{source}</span>
            </span>
          </div>
          <div className="preferences-rate-actions">
            <input id={rateId} className="preferences-rate-input" type="text" inputMode="decimal"
              aria-label="参考汇率（手动 USD 到 CNY）" aria-invalid={rateError ? true : undefined}
              aria-describedby={rateError ? rateErrorId : undefined}
              placeholder={formatRate(preferences.exchangeRate.usdToCny)} value={rateValue}
              onChange={(event) => {
                setDraft(event.currentTarget.value)
                if (rateError) setRateError('')
              }}
              onBlur={commitRate}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.nativeEvent?.isComposing) return
                event.preventDefault()
                commitRate()
              }} />
            <button type="button" className="preferences-rate-reset"
              aria-label="重置为默认汇率" title="重置为默认汇率" disabled={!canResetRate}
              onMouseDown={(event) => event.preventDefault()} onClick={resetRate}>
              <RotateCcw size={13} aria-hidden="true" />
            </button>
          </div>
        </div>
        {rateError && <p id={rateErrorId} className="preferences-error preferences-rate-error" role="alert">{rateError}</p>}
      </section>
    </div>
  )
}
