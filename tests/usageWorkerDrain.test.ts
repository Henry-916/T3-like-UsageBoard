import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/** The worker module reads `workerData` and listens on `parentPort` at import time. */
const harness = vi.hoisted(() => ({
  port: undefined as any,
  data: { userData: 'user-data', bundledSnapshot: 'bundled.json' },
  drain: undefined as (() => Promise<void>) | undefined,
  drainCalls: 0,
}))

vi.mock('node:worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:worker_threads')>()
  const { EventEmitter } = await import('node:events')
  const port = new EventEmitter() as any
  port.postMessage = vi.fn()
  harness.port = port
  return { ...actual, parentPort: port, workerData: harness.data }
})

// A stub service keeps the drain promise under the test's control.
vi.mock('../src/main/usage/service', () => ({
  createUsageService: () => ({
    drain(): Promise<void> {
      harness.drainCalls++
      return harness.drain!()
    },
    async getSummary() { return {} },
    async getPricePresets() { return [] },
    async warmup() {}
  }),
}))

async function waitFor<T>(read: () => T | undefined, label: string): Promise<T> {
  const deadline = Date.now() + 5_000
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((done) => setTimeout(done, 10))
  }
}

describe('usage worker drain dedup', () => {
  beforeEach(() => {
    harness.port?.postMessage.mockClear()
    harness.drainCalls = 0
  })

  it('shares one in-flight drain between overlapping requests', async () => {
    await import('../src/main/usage/worker')
    let release!: () => void
    harness.drain = () => new Promise<void>((resolve) => { release = resolve })

    // The second drain is the 5-minute retry landing on a drain still flushing.
    harness.port.emit('message', { id: 1, type: 'drain', generation: 1 })
    harness.port.emit('message', { id: 2, type: 'drain', generation: 1 })
    await new Promise((done) => setTimeout(done, 20))
    expect(harness.drainCalls).toBe(1)
    expect(harness.port.postMessage).not.toHaveBeenCalled()

    release()
    const acks = await waitFor(
      () => harness.port.postMessage.mock.calls.length === 2
        ? harness.port.postMessage.mock.calls.map((call: any[]) => call[0])
        : undefined,
      'both drain acks'
    )
    expect(acks).toEqual([
      { id: 1, drained: true, generation: 1 },
      { id: 2, drained: true, generation: 1 },
    ])
  })

  it('starts a fresh drain once the previous one failed', async () => {
    await import('../src/main/usage/worker')
    harness.drain = async () => { throw new Error('disk busy') }
    harness.port.emit('message', { id: 3, type: 'drain', generation: 2 })
    const failed = await waitFor(
      () => harness.port.postMessage.mock.calls.find((call: any[]) => call[0]?.id === 3)?.[0],
      'the failed drain ack'
    )
    expect(failed).toEqual({ id: 3, error: 'Unable to drain usage scanner' })

    harness.drain = async () => {}
    harness.port.emit('message', { id: 4, type: 'drain', generation: 2 })
    const drained = await waitFor(
      () => harness.port.postMessage.mock.calls.find((call: any[]) => call[0]?.id === 4)?.[0],
      'the retried drain ack'
    )
    expect(drained).toEqual({ id: 4, drained: true, generation: 2 })
    expect(harness.drainCalls).toBe(2)
  })
})
