import type { ReleaseNote } from '../shared/releaseNotes'
import { modelPriceKey, type UsageProviderKind, type UsageSummary, type UsageSummaryInput } from '../shared/types'
import type { UsageMetric } from './usagePresentation'
import type { UsagePeriod } from './components/BreakdownTable'
import { PriceOverridesDialog } from './components/PriceOverridesDialog'
import { UsageModelDialog } from './components/UsageModelDialog'
import { UsagePeriodDialog } from './components/UsagePeriodDialog'
import type { UsageModel } from './usagePresentation'

export type AppModal =
  | { kind: 'period'; period: UsagePeriod }
  | { kind: 'model'; model: UsageModel; fromPeriod?: UsagePeriod }
  | { kind: 'prices'; model?: string; returnTo?: Extract<AppModal, { kind: 'model' }> }
  | { kind: 'accounts' }
  | { kind: 'whatsNew'; note: ReleaseNote }

/** The period → model → prices stack: every × or Escape steps one level back. */
export function AppModals({ modal, onModal, summary, query, metric, hiddenProviders, seenModels,
  unpricedModels, windowModelTokens, refreshPeriod, refreshProvider, reprice }: {
  modal: AppModal | null
  onModal: (modal: AppModal | null) => void
  summary: UsageSummary | null
  query: UsageSummaryInput | null
  metric: UsageMetric
  hiddenProviders: ReadonlySet<UsageProviderKind>
  seenModels: readonly string[]
  unpricedModels: ReadonlySet<string>
  windowModelTokens: ReadonlyMap<string, number>
  refreshPeriod: () => Promise<void>
  refreshProvider: (provider: UsageProviderKind) => Promise<void>
  reprice: () => Promise<void>
}) {
  const fromPeriod = modal?.kind === 'model' ? modal.fromPeriod : undefined
  const returnToModel = modal?.kind === 'prices' ? modal.returnTo : undefined
  return (
    <>
      {modal?.kind === 'period' && summary && query && (
        <UsagePeriodDialog period={modal.period} summary={summary} query={query} metric={metric}
          hiddenProviders={hiddenProviders} onRefresh={refreshPeriod}
          onClose={() => onModal(null)}
          onSelectModel={(model) => onModal({ kind: 'model', model, fromPeriod: modal.period })} />
      )}
      {modal?.kind === 'model' && summary && query && (
        <UsageModelDialog model={modal.model} buckets={summary.buckets} query={query} hiddenProviders={hiddenProviders} metric={metric}
          period={fromPeriod}
          price={summary.modelPrices[modelPriceKey(modal.model.provider, modal.model.model)]}
          onRefresh={() => refreshProvider(modal.model.provider)}
          onClose={() => onModal(fromPeriod ? { kind: 'period', period: fromPeriod } : null)}
          onPrice={() => onModal({ kind: 'prices', model: modal.model.model, returnTo: modal })} />
      )}
      {modal?.kind === 'prices' && (
        <PriceOverridesDialog initialModel={modal.model} models={seenModels}
          unpricedModels={unpricedModels} windowModelTokens={windowModelTokens} seenModelTokens={summary?.seenModelTokens}
          onClose={() => onModal(returnToModel ?? null)} onSaved={async () => {
            await reprice()
            onModal(returnToModel ?? null)
          }} />
      )}
    </>
  )
}
