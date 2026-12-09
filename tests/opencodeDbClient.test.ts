import { EventEmitter } from 'node:events'
import type { Worker } from 'node:worker_threads'
import { afterEach, expect, test, vi } from 'vitest'
import { OpenCodeDbClient } from '../src/main/usage/opencodeDbClient'
import type { OpenCodeDbRequest, OpenCodeDbResponse } from '../src/main/usage/opencodeDbWorker'
import type { OpenCodeIncrementalRead } from '../src/main/usage/readers/opencode'

const result: OpenCodeIncrementalRead = {
  mode: 'replace',
  records: [],
  cursors: { message: 1 },
  readerVersion: 2,
  complete: false,
}

class FakeWorker extends EventEmitter {
  posted: OpenCodeDbRequest[] = []
  terminated = 0

  postMessage(message: OpenCodeDbRequest): void {
    this.posted.push(message)
  }

  terminate(): Promise<number> {
    this.terminated++
    return Promise.resolve(0)
  }

  unref(): void {}

  respond(id: number, value: OpenCodeIncrementalRead): void {
    this.emit('message', { id, result: value } satisfies OpenCodeDbResponse)
  }
}

function makeClient(): { client: OpenCodeDbClient; workers: FakeWorker[] } {
  const workers: FakeWorker[] = []
  const client = new OpenCodeDbClient({
    startWorker: () => {
      const worker = new FakeWorker()
      workers.push(worker)
      return worker as unknown as Worker
    },
  })
  return { client, workers }
}

afterEach(() => {
  vi.clearAllMocks()
})

test('starts lazily, routes window/full requests, and resolves them in worker order', async () => {
  const { client, workers } = makeClient()
  expect(workers).toHaveLength(0)

  const windowed = client.read('opencode.db', 100, 200)
  expect(workers).toHaveLength(1)
  const full = client.read('opencode.db', 300)
  expect(workers).toHaveLength(1)
  expect(workers[0].posted).toEqual([
    { id: 0, filePath: 'opencode.db', cutoffMs: 100, windowStartMs: 200 },
    { id: 1, filePath: 'opencode.db', cutoffMs: 300 },
  ])

  // The worker is serial: the second response arriving first must not settle
  // the first request.
  workers[0].respond(1, { ...result, complete: true })
  await expect(full).resolves.toMatchObject({ complete: true })
  workers[0].respond(0, result)
  await expect(windowed).resolves.toMatchObject({ complete: false })

  await client.terminate()
  expect(workers[0].terminated).toBe(1)
})

test('rejects every pending read on a crash and rebuilds on the next read', async () => {
  const { client, workers } = makeClient()
  const first = client.read('opencode.db', 100)
  const second = client.read('opencode.db', 100, 200)
  const firstFailure = expect(first).rejects.toThrow('OpenCode database reader failed')
  const secondFailure = expect(second).rejects.toThrow('OpenCode database reader failed')

  workers[0].emit('error', new Error('boom'))
  await firstFailure
  await secondFailure

  const retried = client.read('opencode.db', 100)
  expect(workers).toHaveLength(2)
  expect(workers[1].posted).toHaveLength(1)
  workers[1].respond(workers[1].posted[0].id, result)
  await expect(retried).resolves.toEqual(result)
  await client.terminate()
})

test('rejects pending work when the worker exits and stops accepting reads', async () => {
  const { client, workers } = makeClient()
  const pending = client.read('opencode.db', 100)
  const failure = expect(pending).rejects.toThrow('OpenCode database reader exited (7)')
  workers[0].emit('exit', 7)
  await failure

  await client.terminate()
  await expect(client.read('opencode.db', 100)).rejects.toThrow('OpenCode database reader stopped')
})

test('terminate rejects pending work, terminates once, and is idempotent', async () => {
  const { client, workers } = makeClient()
  const pending = client.read('opencode.db', 100)
  const failure = expect(pending).rejects.toThrow('OpenCode database reader stopped')
  const termination = client.terminate()
  await failure
  await termination
  expect(workers[0].terminated).toBe(1)

  const again = client.terminate()
  await again
  expect(workers[0].terminated).toBe(1)
  await expect(client.read('opencode.db', 100)).rejects.toThrow('OpenCode database reader stopped')
})
