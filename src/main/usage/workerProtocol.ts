import type { PricePreset, UsageProviderKind, UsageSummary, UsageSummaryInput } from '../../shared/types'

export type UsageWorkerRequest = {
  id: number
  type?: 'summary'
  query: UsageSummaryInput
  refresh: boolean
  refreshProvider?: UsageProviderKind
  /** Summary requests: run the two-stage windowed refresh (SPEC 022 §4.1). */
  twoPhase?: boolean
} | {
  id: number
  type: 'presets'
} | {
  id: number
  type: 'warmup'
} | {
  id: number
  type: 'awaitRefresh'
  /** `${generation}:${taskSeq}` from the summary-panel response. */
  refreshId: string
} | {
  id: number
  type: 'drain'
  /** Generation of the worker the main process wants to reclaim. */
  generation: number
}

/** Main-process answer to a worker catalog request (electron.net.fetch bridge). */
export interface UsageWorkerFetchAnswer {
  kind: 'models-dev:fetch'
  requestId: number
  status: number
  body?: string
  etag?: string
}

/** Worker-initiated catalog request, handled by the main-process client. */
export interface UsageWorkerFetchRequest {
  kind: 'models-dev:fetch'
  requestId: number
  url: string
  etag?: string
}

export type UsageWorkerMessage = {
  id: number
  summary: UsageSummary
  /** Present only while a background 92-day refresh still has to settle. */
  refreshId?: string
} | {
  id: number
  presets: PricePreset[]
} | {
  id: number
  warmed: true
} | {
  /** A requested background refresh has settled (or no longer applies). */
  id: number
  refreshed: true
} | {
  /** Nothing is left to persist, so the main process may terminate this worker. */
  id: number
  drained: true
  generation: number
} | {
  id: number
  error: string
}
