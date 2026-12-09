import { beforeEach, describe, expect, it, vi } from 'vitest'

/** The worker module reads `workerData` and listens on `parentPort` at import time. */
const harness = vi.hoisted(() => ({
  port: undefined as any,
  data: { userData: 'user-data', bundledSnapshot: 'bundled.json', generation: 4 },
  options: undefined as any,
  summaryCalls: [] as unknown[][],
  panelCalls: [] as { query: unknown; options: unknown }[],
  awaitCalls: [] as string[],
  awaitError: false,
  panelResult: undefined as any,
  summary: { readAt: '2026-11-24T00:00:00.000Z', buckets: [], sources: [] } as any,
}))

vi.mock('node:worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:worker_threads')>()
  const { EventEmitter } = await import('node:events')
  const port = new EventEmitter() as any
  port.postMessage = vi.fn()
  harness.port = port
  return { ...actual, parentPort: port, workerData: harness.data }
})

vi.mock('../src/main/usage/service', () => ({
  createUsageService: (options: unknown) => {
    harness.options = options
    return {
      async getSummary(...args: unknown[]) {
        harness.summaryCalls.push(args)
        return harness.summary
      },
      async getSummaryPanel(query: unknown, panelOptions: unknown) {
        harness.panelCalls.push({ query, options: panelOptions })
        return harness.panelResult
      },
      async awaitUsageRefresh(refreshId: string) {
        harness.awaitCalls.push(refreshId)
        if (harness.awaitError) throw new Error('background task failed')
      },
      async getPricePresets() { return [] },
      async warmup() {},
      async drain() {},
    }
  },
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

const query = { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'UTC' }

function postedById(id: number): any {
  return harness.port.postMessage.mock.calls
    .map((call: any[]) => call[0])
    .find((message: any) => message?.id === id)
}

describe('usage worker two-stage protocol', () => {
  beforeEach(async () => {
    await import('../src/main/usage/worker')
    harness.port.postMessage.mockClear()
    harness.summaryCalls = []
    harness.panelCalls = []
    harness.awaitCalls = []
    harness.awaitError = false
    harness.panelResult = { summary: harness.summary, refreshId: '4:1' }
  })

  it('passes the worker generation into the service and posts the panel refresh id', async () => {
    expect(harness.options.generation).toBe(4)
    harness.port.emit('message', { id: 11, type: 'summary', query, refresh: true, twoPhase: true })
    const posted = await waitFor(() => postedById(11), 'the panel summary answer')
    expect(harness.panelCalls).toEqual([{ query, options: { refresh: true, twoPhase: true } }])
    expect(posted).toEqual({ id: 11, summary: harness.summary, refreshId: '4:1' })
  })

  it('keeps the legacy summary path for requests without twoPhase', async () => {
    harness.port.emit('message', { id: 12, type: 'summary', query, refresh: false, refreshProvider: 'claude' })
    const posted = await waitFor(() => postedById(12), 'the legacy summary answer')
    expect(harness.summaryCalls).toEqual([[query, false, 'claude']])
    expect(posted).toEqual({ id: 12, summary: harness.summary })
    expect(harness.panelCalls).toHaveLength(0)
  })

  it('awaits the background refresh and acknowledges the wait', async () => {
    harness.port.emit('message', { id: 13, type: 'awaitRefresh', refreshId: '4:1' })
    const posted = await waitFor(() => postedById(13), 'the refresh acknowledgement')
    expect(harness.awaitCalls).toEqual(['4:1'])
    expect(posted).toEqual({ id: 13, refreshed: true })
  })

  it('still acknowledges a failed background task so the renderer stops spinning', async () => {
    harness.awaitError = true
    harness.port.emit('message', { id: 14, type: 'awaitRefresh', refreshId: '4:2' })
    const posted = await waitFor(() => postedById(14), 'the failed-refresh acknowledgement')
    expect(posted).toEqual({ id: 14, refreshed: true })
  })
})
