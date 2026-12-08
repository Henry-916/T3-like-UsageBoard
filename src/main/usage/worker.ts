import { parentPort, workerData } from 'node:worker_threads'
import { setModelsDevFetcher } from './modelsDev'
import type { ModelsDevFetchRequest, ModelsDevFetchResponse } from './modelsDev'
import { createUsageService } from './service'
import type { UsageServiceOptions } from './service'
import type { UsageWorkerFetchAnswer, UsageWorkerMessage, UsageWorkerRequest } from './workerProtocol'

const port = parentPort
if (!port) throw new Error('Usage scanner requires a worker')

// Catalog HTTP goes through the main process: worker_threads' native fetch
// ignores the Windows system proxy, while electron.net.fetch inherits it.
const pendingFetches = new Map<number, (response: ModelsDevFetchResponse | null) => void>()
let nextFetch = 0
setModelsDevFetcher((request: ModelsDevFetchRequest) => new Promise((resolve) => {
  const requestId = nextFetch++
  pendingFetches.set(requestId, resolve)
  port.postMessage({ kind: 'models-dev:fetch', requestId, url: request.url, etag: request.etag })
}))

/**
 * A drained worker is about to be terminated, so a catalog answer the main
 * process never sent must not keep a refresh (or the drain) waiting. Any later
 * answer is dropped because its request id is no longer tracked.
 */
function abandonPendingFetches(): void {
  for (const resolve of pendingFetches.values()) resolve(null)
  pendingFetches.clear()
}

const service = createUsageService(workerData as UsageServiceOptions)

/**
 * Overlapping drain requests (a 5-minute retry that lands while the previous
 * drain is still flushing) share one run: two `service.drain()` calls would
 * duplicate the same disk writes and catalog flush. Every waiting request still
 * gets its own ack once that single drain settles.
 */
let activeDrain: Promise<boolean> | undefined
function drainSettled(): Promise<boolean> {
  activeDrain ??= (async () => {
    try {
      // Persist everything first; the main process only terminates after this ack.
      await service.drain()
      abandonPendingFetches()
      return true
    } catch {
      return false
    } finally {
      activeDrain = undefined
    }
  })()
  return activeDrain
}

port.on('message', async (message: UsageWorkerRequest | UsageWorkerMessage | UsageWorkerFetchAnswer) => {
  if ('kind' in message && message.kind === 'models-dev:fetch') {
    const resolve = pendingFetches.get(message.requestId)
    pendingFetches.delete(message.requestId)
    resolve?.(typeof message.status === 'number' ? { status: message.status, body: message.body, etag: message.etag } : null)
    return
  }
  const request = message as UsageWorkerRequest
  let result: UsageWorkerMessage
  if (request.type === 'drain') {
    if (await drainSettled()) port.postMessage({ id: request.id, drained: true, generation: request.generation })
    else port.postMessage({ id: request.id, error: 'Unable to drain usage scanner' })
    return
  }
  try {
    if (request.type === 'presets') {
      result = { id: request.id, presets: await service.getPricePresets() }
    } else if (request.type === 'warmup') {
      await service.warmup()
      result = { id: request.id, warmed: true }
    } else {
      result = {
        id: request.id,
        summary: await service.getSummary(request.query, request.refresh, request.refreshProvider),
      }
    }
  } catch {
    result = { id: request.id, error: request.type === 'presets' ? 'Unable to load price presets' :
      request.type === 'warmup' ? 'Unable to prewarm usage scanner' : 'Unable to read usage summary' }
  }
  port.postMessage(result)
})
