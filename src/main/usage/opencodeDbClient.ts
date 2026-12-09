import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { OpenCodeIncrementalRead } from './readers/opencode'
import type { OpenCodeDbRequest, OpenCodeDbResponse } from './opencodeDbWorker'

export interface OpenCodeDbClientOptions {
  /** Test seam for the named `out/main/opencodeDbWorker.js` entry. */
  startWorker?: () => Worker
}

type Pending = {
  resolve: (value: OpenCodeIncrementalRead) => void
  reject: (error: Error) => void
}

/**
 * Lazy, serial owner of the dedicated OpenCode SQLite reader worker. The
 * reader inside the worker also serializes, so a caller may issue a second read
 * while the first is in flight without ever running two queries at once.
 *
 * A crashed worker rejects everything pending and is forgotten, so the next
 * read starts a fresh instance. `terminate()` rejects pending work instead of
 * hanging and waits for the thread to exit.
 */
export class OpenCodeDbClient {
  private readonly factory: () => Worker
  private worker: Worker | undefined
  private readonly pending = new Map<number, Pending>()
  private nextId = 0
  private stopped = false
  private termination: Promise<void> | undefined

  constructor(options: OpenCodeDbClientOptions = {}) {
    // The named main entry is emitted beside the client chunk by
    // electron.vite.config.ts, so a relative path stays correct in dev and in
    // the packaged `out/main` layout.
    this.factory = options.startWorker ?? (() => new Worker(join(__dirname, 'opencodeDbWorker.js')))
  }

  private rejectPending(error: Error): void {
    for (const request of this.pending.values()) request.reject(error)
    this.pending.clear()
  }

  private forget(instance: Worker, error: Error): void {
    if (this.worker !== instance) return
    this.worker = undefined
    this.rejectPending(error)
  }

  private ensure(): Worker {
    if (this.worker) return this.worker
    const instance = this.factory()
    this.worker = instance
    instance.on('message', (message: OpenCodeDbResponse) => {
      if (this.worker !== instance) return
      const request = this.pending.get(message.id)
      if (!request) return
      this.pending.delete(message.id)
      if ('result' in message) request.resolve(message.result)
      else request.reject(new Error(message.error))
    })
    instance.on('error', () => this.forget(instance, new Error('OpenCode database reader failed')))
    instance.on('exit', (code) => this.forget(
      instance,
      new Error(`OpenCode database reader exited${typeof code === 'number' ? ` (${code})` : ''}`),
    ))
    // An idle reader must never keep the process alive; the parent worker's
    // message port already does that while a request is pending.
    ;(instance as unknown as { unref?: () => void }).unref?.()
    return instance
  }

  read(filePath: string, cutoffMs: number, windowStartMs?: number): Promise<OpenCodeIncrementalRead> {
    if (this.stopped) return Promise.reject(new Error('OpenCode database reader stopped'))
    const instance = this.ensure()
    const id = this.nextId++
    const message: OpenCodeDbRequest = {
      id,
      filePath,
      cutoffMs,
      ...(windowStartMs === undefined ? {} : { windowStartMs }),
    }
    return new Promise<OpenCodeIncrementalRead>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      try {
        instance.postMessage(message)
      } catch (error) {
        this.pending.delete(id)
        reject(error as Error)
      }
    })
  }

  terminate(): Promise<void> {
    if (this.termination) return this.termination
    this.stopped = true
    const instance = this.worker
    this.worker = undefined
    this.rejectPending(new Error('OpenCode database reader stopped'))
    this.termination = instance
      ? Promise.resolve(instance.terminate()).then(() => undefined, () => undefined)
      : Promise.resolve()
    return this.termination
  }
}
