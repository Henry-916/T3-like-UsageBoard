import type { ReleaseNote } from '../shared/releaseNotes'
import { modelPriceKey, type AppPreferencesPatch, type AppPreferencesSnapshot, type UsageProviderKind, type UsageSummary, type UsageSummaryInput } from '../shared/types'
import type { CostDisplay } from '../shared/usageFormat'
import type { UsageMetric, UsageModel } from './usagePresentation'
import type { UsagePeriod } from './components/BreakdownTable'
import { PriceOverridesDialog } from './components/PriceOverridesDialog'
import { SettingsDialog, type SettingsSection } from './components/SettingsDialog'
import type { UpdateControls } from './hooks/useUpdates'
import { UsageModelDialog } from './components/UsageModelDialog'
import { UsagePeriodDialog } from './components/UsagePeriodDialog'

export type AppModal =
  | { kind: 'period'; period: UsagePeriod }
  | { kind: 'model'; model: UsageModel; fromPeriod?: UsagePeriod }
  | { kind: 'prices'; model?: string; returnTo?: Extract<AppModal, { kind: 'model' }> }
  | { kind: 'settings'; section: SettingsSection }
  | { kind: 'whatsNew'; note: ReleaseNote }

/** Keep the period → model → prices layers mounted in native top-layer order. */
export function AppModals({ modal, onModal, summary, query, metric, hiddenProviders, seenModels,
  unpricedModels, windowModelTokens, refreshPeriod, refreshProvider, reprice, onAccountsChanged, updates,
  costDisplay, appPreferences, onSaveAppPreferences, onRefreshExchangeRate }: {
  modal: AppModal | null
  onModal: (modal: AppModal | null) => void
  summary: UsageSummary | null
  query: UsageSummaryInput | null
  metric: UsageMetric
  costDisplay?: CostDisplay
  appPreferences?: AppPreferencesSnapshot
  onSaveAppPreferences?: (patch: AppPreferencesPatch) => Promise<void>
  onRefreshExchangeRate?: () => Promise<void>
  hiddenProviders: ReadonlySet<UsageProviderKind>
  seenModels: readonly string[]
  unpricedModels: ReadonlySet<string>
  windowModelTokens: ReadonlyMap<string, number>
  refreshPeriod: () => Promise<void>
  refreshProvider: (provider: UsageProviderKind) => Promise<void>
  reprice: () => Promise<void>
  onAccountsChanged: () => void
  updates: UpdateControls
}) {
  const returnToModel = modal?.kind === 'prices' ? modal.returnTo : undefined
  const modelLayer = modal?.kind === 'model' ? modal : returnToModel
  const fromPeriod = modelLayer?.fromPeriod
  const periodLayer = modal?.kind === 'period' ? modal.period : fromPeriod
  if (!periodLayer && !modelLayer && modal?.kind !== 'prices' && modal?.kind !== 'settings') return null
  return (
    <>
      {periodLayer && summary && query && (
        <UsagePeriodDialog period={periodLayer} summary={summary} query={query} metric={metric}
          active={modal?.kind === 'period'} costDisplay={costDisplay}
          hiddenProviders={hiddenProviders} onRefresh={refreshPeriod}
          onClose={() => onModal(null)}
          onSelectModel={(model) => onModal({ kind: 'model', model, fromPeriod: periodLayer })} />
      )}
      {modelLayer && summary && query && (
        <UsageModelDialog model={modelLayer.model} buckets={summary.buckets} query={query} hiddenProviders={hiddenProviders} metric={metric}
          active={modal?.kind === 'model'} period={fromPeriod} stacked={!!fromPeriod} costDisplay={costDisplay}
          price={summary.modelPrices[modelPriceKey(modelLayer.model.provider, modelLayer.model.model)]}
          onRefresh={() => refreshProvider(modelLayer.model.provider)}
          onClose={() => onModal(fromPeriod ? { kind: 'period', period: fromPeriod } : null)}
          onSelectModel={(model) => onModal({ ...modelLayer, model })}
          onPrice={() => onModal({ kind: 'prices', model: modelLayer.model.model, returnTo: modelLayer })} />
      )}
      {modal?.kind === 'prices' && (
        <PriceOverridesDialog initialModel={modal.model} models={seenModels}
          unpricedModels={unpricedModels} windowModelTokens={windowModelTokens} seenModelTokens={summary?.seenModelTokens}
          stacked={!!returnToModel} onClose={() => onModal(returnToModel ?? null)} onSaved={async () => {
            await reprice()
            onModal(returnToModel ?? null)
          }} />
      )}
      {modal?.kind === 'settings' && (
        <SettingsDialog section={modal.section} onSectionChange={(section) => onModal({ kind: 'settings', section })}
          onClose={() => onModal(null)} onAccountsChanged={onAccountsChanged} updates={updates}
          models={seenModels} unpricedModels={unpricedModels} windowModelTokens={windowModelTokens}
          seenModelTokens={summary?.seenModelTokens} reprice={reprice}
          appPreferences={appPreferences} onSaveAppPreferences={onSaveAppPreferences} onRefreshExchangeRate={onRefreshExchangeRate} />
      )}
    </>
  )
}
