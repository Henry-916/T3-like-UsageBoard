import { net } from 'electron'
import type { Worker } from 'node:worker_threads'
import type {
  PricePreset, UsageProviderKind, UsageSummary, UsageSummaryInput,
  UsageSummaryPanelOptions, UsageSummaryPanelResult,
} from '../../shared/types'
import startNodeWorker from './worker?nodeWorker'
import type { UsageWorkerFetchAnswer, UsageWorkerFetchRequest, UsageWorkerMessage, UsageWorkerRequest } from './workerProtocol'

/** A hidden main window with no usage request for this long lets the worker drain. */
export const USAGE_IDLE_DRAIN_MS = 5 * 60 * 1000
/**
 * A worker woken only by background requests while the main window stays
 * hidden drains this fast, so it never lingers until the next 5-minute poll.
 */
export const USAGE_BACKGROUND_IDLE_DRAIN_MS = 45_000
/** A drain that cannot confirm in time keeps the worker: a shard write is never killed. */
export const USAGE_DRAIN_TIMEOUT_MS = 30 * 1000
/**
 * A timed-out drain is retried only after another full idle window: the spec's
 * "next cycle". Retrying sooner would re-enter a slow disk while it is busy.
 */
export const USAGE_DRAIN_RETRY_MS = USAGE_IDLE_DRAIN_MS

type Timer = ReturnType<typeof setTimeout>

/** Fake and DOM timers may not expose `unref`; an idle timer must never pin the process. */
function unref(timer: Timer): void {
  (timer as unknown as { unref?: () => void }).unref?.()
}

export interface UsageWorkerData {
  userData: string
  bundledSnapshot: string
  /** Bumped for every started worker; the service binds refresh ids to it. */
  generation: number
}

export interface UsageClientOptions {
  /** Test seam for the `./worker?nodeWorker` factory. */
  startWorker?: (workerData: UsageWorkerData) => Worker
  idleDrainMs?: number
  backgroundIdleDrainMs?: number
  drainTimeoutMs?: number
  drainRetryMs?: number
}

type SendPayload = {
  type?: 'summary'
  query: UsageSummaryInput
  refresh: boolean
  refreshProvider?: UsageProviderKind
  twoPhase?: boolean
} | { type: 'presets' } | { type: 'warmup' } | { type: 'awaitRefresh'; refreshId: string }

type DrainOutcome = 'drained' | 'cancelled' | 'timeout'

export function createUsageClient(userData: string, bundledSnapshot: string, options: UsageClientOptions = {}) {
  const idleDrainMs = options.idleDrainMs ?? USAGE_IDLE_DRAIN_MS
  const backgroundIdleDrainMs = options.backgroundIdleDrainMs ?? USAGE_BACKGROUND_IDLE_DRAIN_MS
  const drainTimeoutMs = options.drainTimeoutMs ?? USAGE_DRAIN_TIMEOUT_MS
  const drainRetryMs = options.drainRetryMs ?? USAGE_DRAIN_RETRY_MS
  const factory = options.startWorker ?? ((data: UsageWorkerData) =>
    startNodeWorker({ workerData: data }))

  const pending = new Map<number, {
    resolve: (value: any) => void
    reject: (error: Error) => void
  }>()
  /**
   * Background refreshes the panel response already announced. Tracking one
   * internal `awaitRefresh` per id keeps the hidden idle drain from reclaiming
   * a worker whose 92-day task is still running, even when the renderer never
   * calls `awaitUsageRefresh`; an explicit await joins the same promise.
   */
  const refreshWaits = new Map<string, Promise<void>>()
  const drainWaiters = new Map<number, (drained: boolean) => void>()
  let worker: Worker | undefined
  /** Bumped for every started worker; a drain echoes it back with its ack. */
  let generation = 0
  let visible = false
  /** The live worker was started while hidden for background requests only. */
  let backgroundOnly = false
  /** Generation whose warmup was requested; each new generation warms once. */
  let warmedGeneration = 0
  let activeRequests = 0
  let stopped = false
  let idleTimer: Timer | undefined
  /** Anything that must cancel an in-flight drain: a request or a visibility change. */
  let activityEpoch = 0
  let draining: Promise<DrainOutcome> | undefined
  let terminating: Promise<void> | undefined
  let nextId = 0

  function rejectPending(): void {
    for (const request of pending.values()) request.reject(new Error('Usage scanner stopped'))
    pending.clear()
  }

  function failDrains(): void {
    for (const resolve of drainWaiters.values()) resolve(false)
    drainWaiters.clear()
  }

  async function answerFetch(instance: Worker, closed: () => boolean, message: UsageWorkerFetchRequest): Promise<void> {
    let status = 0
    let body: string | undefined
    let etag: string | undefined
    try {
      // electron.net.fetch inherits the system proxy, unlike worker_threads' fetch.
      const response = await net.fetch(message.url, {
        headers: message.etag ? { 'If-None-Match': message.etag } : undefined,
        signal: AbortSignal.timeout(15_000),
      })
      status = response.status
      etag = response.headers.get('etag') ?? undefined
      if (status !== 304) body = await response.text()
    } catch {
      status = 0
    }
    // A drained or replaced generation must never receive a late catalog answer.
    if (closed() || worker !== instance) return
    const answer: UsageWorkerFetchAnswer = {
      kind: 'models-dev:fetch', requestId: message.requestId, status, body, etag,
    }
    try {
      instance.postMessage(answer)
    } catch { /* The worker is already gone. */ }
  }

  function start(): Worker {
    const target = generation + 1
    const instance = factory({ userData, bundledSnapshot, generation: target })
    generation = target
    let closed = false
    const close = (): void => {
      if (closed) return
      closed = true
      if (worker !== instance) return
      worker = undefined
      backgroundOnly = false
      failDrains()
      rejectPending()
    }
    instance.on('message', (message: UsageWorkerMessage | UsageWorkerFetchRequest) => {
      if (closed) return
      if ('kind' in message && message.kind === 'models-dev:fetch') {
        void answerFetch(instance, () => closed, message)
        return
      }
      const result = message as UsageWorkerMessage
      if ('drained' in result) {
        const waiter = drainWaiters.get(result.id)
        drainWaiters.delete(result.id)
        waiter?.(result.generation === generation)
        return
      }
      if ('refreshed' in result) {
        const request = pending.get(result.id)
        pending.delete(result.id)
        request?.resolve(undefined)
        return
      }
      const request = pending.get(result.id)
      pending.delete(result.id)
      if ('summary' in result) {
        const refreshId = typeof result.refreshId === 'string' && result.refreshId
          ? result.refreshId : undefined
        // Register the background wait before the summary reaches the caller, so
        // an immediate hidden window can never drain the worker first.
        if (refreshId) trackRefresh(refreshId)
        request?.resolve(refreshId
          ? { summary: result.summary, refreshId }
          : { summary: result.summary })
      } else if ('presets' in result) request?.resolve(result.presets)
      else if ('warmed' in result) request?.resolve(undefined)
      else request?.reject(new Error(result.error))
    })
    instance.on('exit', close)
    instance.on('error', close)
    instance.unref()
    return instance
  }

  /** Wait out a termination in progress, then reuse or start a fresh generation. */
  async function acquire(): Promise<Worker> {
    for (;;) {
      if (stopped) throw new Error('Usage scanner stopped')
      if (terminating) {
        await terminating.catch(() => undefined)
        continue
      }
      if (worker) return worker
      const instance = start()
      backgroundOnly = !visible
      return (worker = instance)
    }
  }

  /**
   * Re-arm the idle window: only a hidden window with no request in flight is
   * ever drained, and a drain already running owns the next step.
   */
  function settleIdle(delay?: number): void {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
    if (visible || stopped || terminating || draining || activeRequests > 0 || !worker) return
    const drainDelay = delay ?? (backgroundOnly ? backgroundIdleDrainMs : idleDrainMs)
    idleTimer = setTimeout(() => {
      idleTimer = undefined
      void drainAndRecycle()
    }, drainDelay)
    unref(idleTimer)
  }

  function requestDrain(instance: Worker, target: number): Promise<boolean> {
    return new Promise((resolve) => {
      const id = nextId++
      let timer: Timer | undefined
      const finish = (drained: boolean): void => {
        if (timer !== undefined) clearTimeout(timer)
        drainWaiters.delete(id)
        resolve(drained)
      }
      timer = setTimeout(() => finish(false), drainTimeoutMs)
      if (timer !== undefined) unref(timer)
      drainWaiters.set(id, finish)
      try {
        instance.postMessage({ id, type: 'drain', generation: target } satisfies UsageWorkerRequest)
      } catch {
        finish(false)
      }
    })
  }

  async function terminate(instance: Worker): Promise<void> {
    worker = undefined
    backgroundOnly = false
    failDrains()
    rejectPending()
    try {
      await Promise.resolve(instance.terminate())
    } catch { /* Already gone. */ }
  }

  async function drainAndRecycle(): Promise<void> {
    if (visible || stopped || draining || terminating) return
    const instance = worker
    if (!instance) return
    const target = generation
    const epoch = activityEpoch
    const run = async (): Promise<DrainOutcome> => {
      const drained = await requestDrain(instance, target)
      if (worker !== instance) return 'cancelled'
      // Never kill a worker that is still writing; retry on the next cycle.
      if (!drained) return 'timeout'
      // A reopened window or a request that arrived meanwhile cancels the recycle.
      if (visible || activeRequests > 0 || activityEpoch !== epoch) return 'cancelled'
      terminating = terminate(instance)
      try {
        await terminating
      } finally {
        terminating = undefined
      }
      return 'drained'
    }
    const task = run()
    draining = task
    let outcome: DrainOutcome
    try {
      outcome = await task
    } finally {
      draining = undefined
    }
    if (outcome === 'timeout') settleIdle(backgroundOnly ? backgroundIdleDrainMs : drainRetryMs)
    else if (outcome === 'cancelled') settleIdle()
  }

  /** The first visible main window prewarms a freshly started worker once. */
  async function warm(): Promise<void> {
    if (stopped) return
    try {
      const instance = await acquire()
      // `stop()` or a recycle may land while acquire waited on a termination.
      if (stopped || worker !== instance) return
      const target = generation
      if (warmedGeneration === target) return
      warmedGeneration = target
      await send({ type: 'warmup' })
    } catch {
      // A failed warmup must never terminate or strand the live worker; the
      // next visible window retries. `void warm()` therefore never rejects.
      if (!stopped) warmedGeneration = 0
    }
  }

  function send<T>(payload: SendPayload): Promise<T> {
    activityEpoch++
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
    activeRequests++
    const task = (async (): Promise<T> => {
      const instance = await acquire()
      // A stop in the same turn must reject here rather than leave a promise
      // pending on a worker that stop() already terminated.
      if (stopped) throw new Error('Usage scanner stopped')
      if (worker !== instance) throw new Error('Usage scanner restarted')
      const message = { id: nextId++, ...payload } as UsageWorkerRequest
      return new Promise<T>((resolve, reject) => {
        pending.set(message.id, { resolve, reject })
        try {
          instance.postMessage(message)
        } catch (error) {
          pending.delete(message.id)
          reject(error as Error)
        }
      })
    })()
    const settled = (): void => {
      activeRequests--
      settleIdle()
    }
    return task.then(
      (value) => { settled(); return value },
      (error) => { settled(); throw error }
    )
  }

  /**
   * Start (or join) the internal wait for one background refresh. The promise
   * always resolves: a worker restart, a stale generation or a service error
   * settles the await instead of leaving the renderer spinning forever.
   */
  function trackRefresh(refreshId: string): Promise<void> {
    const held = refreshWaits.get(refreshId)
    if (held) return held
    const wait = send<void>({ type: 'awaitRefresh', refreshId }).then(
      () => undefined,
      () => undefined
    )
    refreshWaits.set(refreshId, wait)
    void wait.then(() => {
      if (refreshWaits.get(refreshId) === wait) refreshWaits.delete(refreshId)
    })
    return wait
  }

  return {
    async warmup(): Promise<void> {
      return send({ type: 'warmup' })
    },
    getSummary(query: UsageSummaryInput, refresh = false, refreshProvider?: UsageProviderKind): Promise<UsageSummary> {
      return send<UsageSummaryPanelResult>({ type: 'summary', query, refresh, ...(refreshProvider ? { refreshProvider } : {}) })
        .then(result => result.summary)
    },
    getSummaryPanel(
      query: UsageSummaryInput, options: UsageSummaryPanelOptions = {}
    ): Promise<UsageSummaryPanelResult> {
      return send<UsageSummaryPanelResult>({
        type: 'summary', query, refresh: options.refresh === true,
        ...(options.refreshProvider ? { refreshProvider: options.refreshProvider } : {}),
        twoPhase: options.twoPhase === true,
      })
    },
    /**
     * Join the background wait the panel summary registered. An id that is
     * already settled, belongs to another generation or never existed resolves
     * at once, so the renderer can never hang on a stale id.
     */
    awaitUsageRefresh(refreshId: string): Promise<void> {
      return refreshWaits.get(refreshId) ?? Promise.resolve()
    },
    getPricePresets(): Promise<PricePreset[]> {
      return send({ type: 'presets' })
    },
    /**
     * `true` starts (and prewarms once) the worker because a main window is
     * open; `false` allows the idle drain, which only ever persists and then
     * exits while nothing is in flight.
     */
    setMainVisible(next: boolean): void {
      if (stopped || next === visible) {
        if (next && !stopped) {
          backgroundOnly = false
          void warm()
        }
        return
      }
      visible = next
      activityEpoch++
      if (next) {
        backgroundOnly = false
        if (idleTimer !== undefined) {
          clearTimeout(idleTimer)
          idleTimer = undefined
        }
        void warm()
      } else {
        settleIdle()
      }
    },
    stop(): void {
      if (stopped) return
      stopped = true
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer)
        idleTimer = undefined
      }
      const instance = worker
      worker = undefined
      backgroundOnly = false
      failDrains()
      rejectPending()
      if (instance) {
        try {
          void Promise.resolve(instance.terminate()).catch(() => undefined)
        } catch { /* Already gone. */ }
      }
    }
  }
}
