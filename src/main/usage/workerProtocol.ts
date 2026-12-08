import type { PricePreset, UsageProviderKind, UsageSummary, UsageSummaryInput } from '../../shared/types'

export type UsageWorkerRequest = {
  id: number
  type?: 'summary'
  query: UsageSummaryInput
  refresh: boolean
  refreshProvider?: UsageProviderKind
} | {
  id: number
  type: 'presets'
} | {
  id: number
  type: 'warmup'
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
} | {
  id: number
  presets: PricePreset[]
} | {
  id: number
  warmed: true
} | {
  /** Nothing is left to persist, so the main process may terminate this worker. */
  id: number
  drained: true
  generation: number
} | {
  id: number
  error: string
}
