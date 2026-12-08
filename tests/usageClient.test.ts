import { EventEmitter } from 'node:events'
import type { Worker } from 'node:worker_threads'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createUsageClient, USAGE_DRAIN_RETRY_MS, USAGE_DRAIN_TIMEOUT_MS, USAGE_IDLE_DRAIN_MS } from '../src/main/usage/client'
import type { UsageClientOptions } from '../src/main/usage/client'

const net = vi.hoisted(() => ({ fetch: vi.fn() }))

vi.mock('electron', () => ({ net }))
// The real `?nodeWorker` module needs a worker thread; every test injects a fake.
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

  get drains(): any[] {
    return this.messages.filter((message) => message.type === 'drain')
  }

  get catalogAnswers(): any[] {
    return this.messages.filter((message) => message.kind === 'models-dev:fetch')
  }
}

const query = { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'UTC' }
const summary = { readAt: '2026-11-24T00:00:00.000Z', buckets: [], sources: [] }

function createClient(overrides: Partial<UsageClientOptions> = {}) {
  const workers: FakeWorker[] = []
  const startWorker = vi.fn(() => {
    const worker = new FakeWorker()
    workers.push(worker)
    return worker as unknown as Worker
  })
  const client = createUsageClient('user-data', 'bundled.json', { startWorker, ...overrides })
  return { client, workers, startWorker }
}

/** Open the main window, start the worker and settle its warmup. */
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

describe('usage client worker lifecycle', () => {
  it('starts no worker and scans nothing until a request or the main window needs one', async () => {
    const { client, startWorker } = createClient()
    await vi.advanceTimersByTimeAsync(USAGE_IDLE_DRAIN_MS * 3)
    expect(startWorker).not.toHaveBeenCalled()
    // Hiding an app that never opened the worker must not invent one.
    client.setMainVisible(false)
    await vi.advanceTimersByTimeAsync(USAGE_IDLE_DRAIN_MS * 3)
    expect(startWorker).not.toHaveBeenCalled()
    client.stop()
  })

  it('starts the worker on the first usage request', async () => {
    const { client, workers, startWorker } = createClient()
    const pending = client.getSummary(query)
    await vi.advanceTimersByTimeAsync(0)
    expect(startWorker).toHaveBeenCalledTimes(1)
    expect(workers[0].messages).toEqual([{ id: 0, type: 'summary', query, refresh: false }])
    workers[0].emit('message', { id: 0, summary })
    await expect(pending).resolves.toBe(summary)
    client.stop()
  })

  it('starts and prewarms the worker exactly once when the main window opens', async () => {
    const { client, workers, startWorker } = createClient()
    client.setMainVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(startWorker).toHaveBeenCalledTimes(1)
    expect(workers[0].messages).toEqual([{ id: 0, type: 'warmup' }])
    client.setMainVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(workers[0].messages).toHaveLength(1)
    client.stop()
  })

  it('drains a hidden idle worker only after five minutes and terminates it on the ack', async () => {
    const { client, workers } = createClient()
    const worker = await openMain(client, workers)
    client.setMainVisible(false)
    await vi.advanceTimersByTimeAsync(USAGE_IDLE_DRAIN_MS - 1)
    expect(worker.drains).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(worker.drains).toEqual([{ id: 1, type: 'drain', generation: 1 }])
    // Never terminate before the worker confirms everything is persisted.
    expect(worker.terminated).toBe(false)
    worker.emit('message', { id: 1, drained: true, generation: 1 })
    await vi.advanceTimersByTimeAsync(0)
    expect(worker.terminated).toBe(true)
    client.stop()
  })

  it('restarts the idle window whenever a usage request arrives', async () => {
    const { client, workers } = createClient()
    const worker = await openMain(client, workers)
    client.setMainVisible(false)
    await vi.advanceTimersByTimeAsync(USAGE_IDLE_DRAIN_MS - 60_000)
    const pending = client.getSummary(query)
    await vi.advanceTimersByTimeAsync(0)
    const request = worker.messages.find((message) => message.type === 'summary')
    worker.emit('message', { id: request.id, summary })
    await pending
    await vi.advanceTimersByTimeAsync(USAGE_IDLE_DRAIN_MS - 60_000)
    expect(worker.drains).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(worker.drains).toHaveLength(1)
    client.stop()
  })

  it('cancels the recycle when a request arrives while the drain is pending', async () => {
    const { client, workers } = createClient()
    const worker = await openMain(client, workers)
    client.setMainVisible(false)
    await vi.advanceTimersByTimeAsync(USAGE_IDLE_DRAIN_MS)
    expect(worker.drains).toHaveLength(1)
    const pending = client.getSummary(query)
    await vi.advanceTimersByTimeAsync(0)
    const request = worker.messages.find((message) => message.type === 'summary')
    worker.emit('message', { id: request.id, summary })
    await pending
    // The drain had already started, so its late ack must not kill the worker.
    worker.emit('message', { id: 1, drained: true, generation: 1 })
    await vi.advanceTimersByTimeAsync(0)
    expect(worker.terminated).toBe(false)
    client.stop()
  })

  it('keeps the worker warm when the main window reopens during the drain', async () => {
    const { client, workers } = createClient()
    const worker = await openMain(client, workers)
    client.setMainVisible(false)
    await vi.advanceTimersByTimeAsync(USAGE_IDLE_DRAIN_MS)
    expect(worker.drains).toHaveLength(1)
    client.setMainVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    worker.emit('message', { id: 1, drained: true, generation: 1 })
    await vi.advanceTimersByTimeAsync(0)
    expect(worker.terminated).toBe(false)
    // Visible again: no idle timer may fire while the window stays open.
    await vi.advanceTimersByTimeAsync(USAGE_IDLE_DRAIN_MS * 2)
    expect(worker.drains).toHaveLength(1)
    client.stop()
  })

  it('keeps a worker whose drain times out and retries on the next idle cycle', async () => {
    const { client, workers } = createClient()
    const worker = await openMain(client, workers)
    client.setMainVisible(false)
    await vi.advanceTimersByTimeAsync(USAGE_IDLE_DRAIN_MS)
    expect(worker.drains).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(USAGE_DRAIN_TIMEOUT_MS)
    // A slow shard write must never be interrupted by a terminate.
    expect(worker.terminated).toBe(false)
    // "Next cycle": a full idle window, never a tight retry.
    await vi.advanceTimersByTimeAsync(USAGE_DRAIN_RETRY_MS - 1)
    expect(worker.drains).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(worker.drains).toHaveLength(2)
    expect(worker.drains[1]).toEqual({ id: 2, type: 'drain', generation: 1 })
    worker.emit('message', { id: 2, drained: true, generation: 1 })
    await vi.advanceTimersByTimeAsync(0)
    expect(worker.terminated).toBe(true)
    client.stop()
  })

  it('waits for the old generation to exit before starting a new one', async () => {
    const { client, workers, startWorker } = createClient()
    const worker = await openMain(client, workers)
    let releaseTerminate: (() => void) | undefined
    worker.terminate = () => new Promise<number>((resolve) => {
      releaseTerminate = () => {
        worker.terminated = true
        worker.emit('exit', 0)
        resolve(0)
      }
    })
    client.setMainVisible(false)
    await vi.advanceTimersByTimeAsync(USAGE_IDLE_DRAIN_MS)
    worker.emit('message', { id: 1, drained: true, generation: 1 })
    await vi.advanceTimersByTimeAsync(0)
    expect(worker.terminated).toBe(false)
    const pending = client.getSummary(query)
    await vi.advanceTimersByTimeAsync(0)
    // Still terminating: no second worker may overlap the first.
    expect(startWorker).toHaveBeenCalledTimes(1)
    releaseTerminate!()
    await vi.advanceTimersByTimeAsync(0)
    expect(startWorker).toHaveBeenCalledTimes(2)
    const next = workers[1]
    const request = next.messages.find((message) => message.type === 'summary')
    expect(request).toMatchObject({ type: 'summary', query })
    next.emit('message', { id: request.id, summary })
    await expect(pending).resolves.toBe(summary)
    client.stop()
  })

  it('keeps the live worker when the warmup fails', async () => {
    const { client, workers, startWorker } = createClient()
    client.setMainVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    const worker = workers[0]
    worker.emit('message', { id: 0, error: 'Unable to prewarm usage scanner' })
    await vi.advanceTimersByTimeAsync(0)
    expect(startWorker).toHaveBeenCalledTimes(1)
    expect(worker.terminated).toBe(false)
    // A failed warmup must not drop the worker a request can still use.
    const pending = client.getSummary(query)
    await vi.advanceTimersByTimeAsync(0)
    const request = worker.messages.find((message) => message.type === 'summary')
    expect(request).toBeDefined()
    worker.emit('message', { id: request.id, summary })
    await expect(pending).resolves.toBe(summary)
    client.stop()
  })

  it('survives a worker factory failure and retries on the next request', async () => {
    const { client, workers, startWorker } = createClient()
    startWorker.mockImplementationOnce(() => { throw new Error('spawn failed') })
    client.setMainVisible(true)
    // `void warm()` must swallow the factory error instead of rejecting.
    await vi.advanceTimersByTimeAsync(0)
    expect(startWorker).toHaveBeenCalledTimes(1)
    expect(workers).toHaveLength(0)
    const pending = client.getSummary(query)
    await vi.advanceTimersByTimeAsync(0)
    expect(startWorker).toHaveBeenCalledTimes(2)
    const worker = workers[0]
    const request = worker.messages.find((message) => message.type === 'summary')
    worker.emit('message', { id: request.id, summary })
    await expect(pending).resolves.toBe(summary)
    client.stop()
  })

  it('rejects a request queued behind a termination instead of stranding it', async () => {
    const { client, workers, startWorker } = createClient()
    const worker = await openMain(client, workers)
    let finishTermination!: (value: number) => void
    const termination = new Promise<number>((resolve) => {
      finishTermination = (value) => {
        worker.terminated = true
        worker.emit('exit', 0)
        resolve(value)
      }
    })
    worker.terminate = () => termination
    client.setMainVisible(false)
    await vi.advanceTimersByTimeAsync(USAGE_IDLE_DRAIN_MS)
    worker.emit('message', { id: 1, drained: true, generation: 1 })
    await vi.advanceTimersByTimeAsync(0)
    const pending = client.getSummary(query)
    await vi.advanceTimersByTimeAsync(0)
    // The request waits for the old worker to exit; stop() lands in that window.
    expect(startWorker).toHaveBeenCalledTimes(1)
    client.stop()
    finishTermination(0)
    await expect(pending).rejects.toThrow('Usage scanner stopped')
    expect(startWorker).toHaveBeenCalledTimes(1)
  })

  it('ignores messages from a generation that already drained', async () => {
    const { client, workers } = createClient()
    const worker = await openMain(client, workers)
    client.setMainVisible(false)
    await vi.advanceTimersByTimeAsync(USAGE_IDLE_DRAIN_MS)
    worker.emit('message', { id: 1, drained: true, generation: 1 })
    await vi.advanceTimersByTimeAsync(0)
    expect(worker.terminated).toBe(true)
    client.setMainVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(workers).toHaveLength(2)
    const next = workers[1]
    expect(next.messages).toEqual([{ id: 2, type: 'warmup' }])
    // A late ack or a hijacked id from the old worker must not touch the new one.
    worker.emit('message', { id: 1, drained: true, generation: 1 })
    worker.emit('message', { id: 2, summary })
    await vi.advanceTimersByTimeAsync(0)
    expect(next.terminated).toBe(false)
    client.stop()
  })

  it('answers catalog requests through electron.net and drops late answers', async () => {
    const { client, workers } = createClient()
    net.fetch.mockResolvedValueOnce(new Response('{"ok":true}', { status: 200, headers: { etag: '"a"' } }))
    const worker = await openMain(client, workers)
    worker.emit('message', { kind: 'models-dev:fetch', requestId: 3, url: 'https://models.dev/api.json', etag: '"0"' })
    await vi.advanceTimersByTimeAsync(0)
    expect(net.fetch).toHaveBeenCalledWith('https://models.dev/api.json', {
      headers: { 'If-None-Match': '"0"' }, signal: expect.anything()
    })
    expect(worker.catalogAnswers).toEqual([{
      kind: 'models-dev:fetch', requestId: 3, status: 200, body: '{"ok":true}', etag: '"a"'
    }])

    let release: ((response: Response) => void) | undefined
    net.fetch.mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve }))
    worker.emit('message', { kind: 'models-dev:fetch', requestId: 4, url: 'https://models.dev/api.json' })
    await vi.advanceTimersByTimeAsync(0)
    client.setMainVisible(false)
    await vi.advanceTimersByTimeAsync(USAGE_IDLE_DRAIN_MS)
    const drain = worker.messages.find((message) => message.type === 'drain')
    worker.emit('message', { id: drain.id, drained: true, generation: 1 })
    await vi.advanceTimersByTimeAsync(0)
    expect(worker.terminated).toBe(true)
    release!(new Response('late', { status: 200 }))
    await vi.advanceTimersByTimeAsync(0)
    // The drained generation must never receive the late HTTP answer.
    expect(worker.catalogAnswers).toHaveLength(1)
    client.stop()
  })

  it('stops the worker and clears every pending timer', async () => {
    const { client, workers } = createClient()
    const worker = await openMain(client, workers)
    client.setMainVisible(false)
    client.stop()
    await vi.advanceTimersByTimeAsync(0)
    expect(worker.terminated).toBe(true)
    await vi.advanceTimersByTimeAsync(USAGE_IDLE_DRAIN_MS * 3)
    expect(worker.drains).toHaveLength(0)
  })
})
