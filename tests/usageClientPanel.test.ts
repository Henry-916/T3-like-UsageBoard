import { EventEmitter } from 'node:events'
import type { Worker } from 'node:worker_threads'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createUsageClient, USAGE_IDLE_DRAIN_MS } from '../src/main/usage/client'
import type { UsageClientOptions, UsageWorkerData } from '../src/main/usage/client'

const net = vi.hoisted(() => ({ fetch: vi.fn() }))
vi.mock('electron', () => ({ net }))
vi.mock('../src/main/usage/worker?nodeWorker', () => ({ default: vi.fn() }))

class FakeWorker extends EventEmitter {
  readonly messages: any[] = []
  terminated = false

  postMessage(message: unknown): void {
    this.messages.push(message)
  }

  unref(): void {}

  async terminate(): Promise<number> {
    this.terminated = true
    this.emit('exit', 0)
    return 0
  }

  get summaryRequests(): any[] {
    return this.messages.filter((message) => message.type === 'summary')
  }

  get refreshWaits(): any[] {
    return this.messages.filter((message) => message.type === 'awaitRefresh')
  }

  get drains(): any[] {
    return this.messages.filter((message) => message.type === 'drain')
  }
}

const query = { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'UTC' }
const summary = { readAt: '2026-11-24T00:00:00.000Z', buckets: [], sources: [] }

function createClient(overrides: Partial<UsageClientOptions> = {}) {
  const workers: FakeWorker[] = []
  const workerData: UsageWorkerData[] = []
  const startWorker = vi.fn((data: UsageWorkerData) => {
    workerData.push(data)
    const worker = new FakeWorker()
    workers.push(worker)
    return worker as unknown as Worker
  })
  const client = createUsageClient('user-data', 'bundled.json', { startWorker, ...overrides })
  return { client, workers, workerData, startWorker }
}

async function openMain(client: ReturnType<typeof createUsageClient>, workers: FakeWorker[]) {
  client.setMainVisible(true)
  await vi.advanceTimersByTimeAsync(0)
  const worker = workers[0]
  const warmup = worker.messages.find((message) => message.type === 'warmup')
  worker.emit('message', { id: warmup.id, warmed: true })
  await vi.advanceTimersByTimeAsync(0)
  return worker
}

beforeEach(() => {
  vi.useFakeTimers()
  net.fetch.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('usage client two-stage refresh', () => {
  it('forwards twoPhase and returns the refresh id outside the summary', async () => {
    const { client, workers } = createClient()
    const pending = client.getSummaryPanel(query, { refresh: true, twoPhase: true })
    await vi.advanceTimersByTimeAsync(0)
    const worker = workers[0]
    expect(worker.messages[0]).toEqual({
      id: 0, type: 'summary', query, refresh: true, twoPhase: true,
    })

    worker.emit('message', { id: 0, summary, refreshId: '1:1' })
    await expect(pending).resolves.toEqual({ summary, refreshId: '1:1' })
    await vi.advanceTimersByTimeAsync(0)
    // The panel response auto-registers the internal wait before the renderer asks.
    expect(worker.refreshWaits).toEqual([{ id: 1, type: 'awaitRefresh', refreshId: '1:1' }])
    client.stop()
  })

  it('sends twoPhase false for a one-step 90d request', async () => {
    const { client, workers } = createClient()
    const pending = client.getSummaryPanel(query, { refresh: true, twoPhase: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(workers[0].messages[0]).toEqual({
      id: 0, type: 'summary', query, refresh: true, twoPhase: false,
    })
    workers[0].emit('message', { id: 0, summary })
    await expect(pending).resolves.toEqual({ summary })
    client.stop()
  })

  it('dedups an explicit await onto the internal background wait', async () => {
    const { client, workers } = createClient()
    const pending = client.getSummaryPanel(query, { twoPhase: true })
    await vi.advanceTimersByTimeAsync(0)
    const worker = workers[0]
    worker.emit('message', { id: 0, summary, refreshId: '1:1' })
    await pending
    await vi.advanceTimersByTimeAsync(0)
    expect(worker.refreshWaits).toHaveLength(1)

    let explicitSettled = false
    const explicit = client.awaitUsageRefresh('1:1').then(() => { explicitSettled = true })
    await vi.advanceTimersByTimeAsync(0)
    // Joining must not post a second awaitRefresh for the same id.
    expect(worker.refreshWaits).toHaveLength(1)
    expect(explicitSettled).toBe(false)

    worker.emit('message', { id: worker.refreshWaits[0].id, refreshed: true })
    await explicit
    expect(explicitSettled).toBe(true)
    // A settled id resolves at once on a later call.
    await expect(client.awaitUsageRefresh('1:1')).resolves.toBeUndefined()
    client.stop()
  })

  it('keeps a hidden worker alive while the background refresh settles', async () => {
    const { client, workers } = createClient()
    const worker = await openMain(client, workers)
    const pending = client.getSummaryPanel(query, { refresh: true, twoPhase: true })
    await vi.advanceTimersByTimeAsync(0)
    const request = worker.summaryRequests[0]
    worker.emit('message', { id: request.id, summary, refreshId: '1:1' })
    await pending
    await vi.advanceTimersByTimeAsync(0)
    expect(worker.refreshWaits).toHaveLength(1)

    client.setMainVisible(false)
    // The renderer never called awaitUsageRefresh: the internal wait alone holds it.
    await vi.advanceTimersByTimeAsync(USAGE_IDLE_DRAIN_MS * 2)
    expect(worker.drains).toHaveLength(0)

    worker.emit('message', { id: worker.refreshWaits[0].id, refreshed: true })
    await vi.advanceTimersByTimeAsync(USAGE_IDLE_DRAIN_MS - 1)
    expect(worker.drains).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(worker.drains).toHaveLength(1)
    worker.emit('message', { id: worker.drains[0].id, drained: true, generation: 1 })
    await vi.advanceTimersByTimeAsync(0)
    expect(worker.terminated).toBe(true)
    client.stop()
  })

  it('joins one wait when merged refreshes reuse the same id', async () => {
    const { client, workers } = createClient()
    const first = client.getSummaryPanel(query, { refresh: true, twoPhase: true })
    await vi.advanceTimersByTimeAsync(0)
    const worker = workers[0]
    worker.emit('message', { id: 0, summary, refreshId: '1:1' })
    await first
    await vi.advanceTimersByTimeAsync(0)
    expect(worker.refreshWaits).toHaveLength(1)

    const second = client.getSummaryPanel(query, { refresh: true, twoPhase: true })
    await vi.advanceTimersByTimeAsync(0)
    worker.emit('message', { id: worker.summaryRequests[1].id, summary, refreshId: '1:1' })
    await second
    await vi.advanceTimersByTimeAsync(0)
    // The merged task's second answer must not register a duplicate wait.
    expect(worker.refreshWaits).toHaveLength(1)
    client.stop()
  })

  it('settles a stale generation id at once without starting a worker', async () => {
    const { client, startWorker } = createClient()
    await expect(client.awaitUsageRefresh('9:9')).resolves.toBeUndefined()
    expect(startWorker).not.toHaveBeenCalled()
    client.stop()
  })

  it('resolves a tracked wait when the worker generation exits', async () => {
    const { client, workers } = createClient()
    const pending = client.getSummaryPanel(query, { twoPhase: true })
    await vi.advanceTimersByTimeAsync(0)
    const worker = workers[0]
    worker.emit('message', { id: 0, summary, refreshId: '1:1' })
    await pending
    await vi.advanceTimersByTimeAsync(0)

    const explicit = client.awaitUsageRefresh('1:1')
    worker.emit('exit', 1)
    await expect(explicit).resolves.toBeUndefined()
    await expect(client.awaitUsageRefresh('1:1')).resolves.toBeUndefined()
    client.stop()
  })

  it('passes a fresh generation to each worker it starts', async () => {
    const { client, workers, workerData } = createClient()
    const worker = await openMain(client, workers)
    expect(workerData[0].generation).toBe(1)
    client.setMainVisible(false)
    await vi.advanceTimersByTimeAsync(USAGE_IDLE_DRAIN_MS)
    worker.emit('message', { id: worker.drains[0].id, drained: true, generation: 1 })
    await vi.advanceTimersByTimeAsync(0)
    client.setMainVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(workerData).toHaveLength(2)
    expect(workerData[1].generation).toBe(2)
    client.stop()
  })
})
