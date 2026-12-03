import { useRef } from 'react'
import type { ReleaseNote } from '../shared/releaseNotes'
import { modelPriceKey, type UsageProviderKind, type UsageSummary, type UsageSummaryInput } from '../shared/types'
import type { UsageMetric, UsageModel } from './usagePresentation'
import type { UsagePeriod } from './components/BreakdownTable'
import { PriceOverridesDialog } from './components/PriceOverridesDialog'
import { UsageModelDialog } from './components/UsageModelDialog'
import { UsagePeriodDialog } from './components/UsagePeriodDialog'

export type AppModal =
  | { kind: 'period'; period: UsagePeriod }
  | { kind: 'model'; model: UsageModel; fromPeriod?: UsagePeriod }
  | { kind: 'prices'; model?: string; returnTo?: Extract<AppModal, { kind: 'model' }> }
  | { kind: 'accounts' }
  | { kind: 'whatsNew'; note: ReleaseNote }

/** Keep the period → model → prices layers mounted in native top-layer order. */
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
  const returnToModel = modal?.kind === 'prices' ? modal.returnTo : undefined
  const modelLayer = modal?.kind === 'model' ? modal : returnToModel
  const fromPeriod = modelLayer?.fromPeriod
  const periodLayer = modal?.kind === 'period' ? modal.period : fromPeriod
  const stack = useRef<HTMLDivElement>(null)
  const close = () => {
    // Close top-down so native focus restoration can reach the main-table trigger.
    for (const layer of Array.from(stack.current?.querySelectorAll<HTMLDialogElement>('dialog:modal') ?? []).reverse()) {
      layer.close()
    }
    onModal(null)
  }
  if (!periodLayer && !modelLayer && modal?.kind !== 'prices') return null
  return (
    <div ref={stack}>
      {periodLayer && summary && query && (
        <UsagePeriodDialog period={periodLayer} summary={summary} query={query} metric={metric}
          active={modal?.kind === 'period'}
          hiddenProviders={hiddenProviders} onRefresh={refreshPeriod}
          onClose={close}
          onSelectModel={(model) => onModal({ kind: 'model', model, fromPeriod: periodLayer })} />
      )}
      {modelLayer && summary && query && (
        <UsageModelDialog model={modelLayer.model} buckets={summary.buckets} query={query} hiddenProviders={hiddenProviders} metric={metric}
          active={modal?.kind === 'model'} period={fromPeriod}
          price={summary.modelPrices[modelPriceKey(modelLayer.model.provider, modelLayer.model.model)]}
          onRefresh={() => refreshProvider(modelLayer.model.provider)}
          onBack={fromPeriod ? () => onModal({ kind: 'period', period: fromPeriod }) : undefined}
          onClose={close}
          onSelectModel={(model) => onModal({ ...modelLayer, model })}
          onPrice={() => onModal({ kind: 'prices', model: modelLayer.model.model, returnTo: modelLayer })} />
      )}
      {modal?.kind === 'prices' && (
        <PriceOverridesDialog initialModel={modal.model} models={seenModels}
          unpricedModels={unpricedModels} windowModelTokens={windowModelTokens} seenModelTokens={summary?.seenModelTokens}
          onClose={close} onBack={returnToModel ? () => onModal(returnToModel) : undefined} onSaved={async () => {
            await reprice()
            onModal(returnToModel ?? null)
          }} />
      )}
    </div>
  )
}
