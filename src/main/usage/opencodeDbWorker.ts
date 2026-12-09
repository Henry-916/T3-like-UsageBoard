import { parentPort } from 'node:worker_threads'
import {
  readOpenCodeDatabaseIncremental,
  readOpenCodeDatabaseWindow,
  type OpenCodeIncrementalRead,
} from './readers/opencode'

/**
 * Dedicated OpenCode SQLite reader. It owns no cache and writes nothing: one
 * request runs one read-only transaction in the reader, then the database is
 * closed. Requests are serialized so at most one query is ever active, which
 * also keeps the live database from competing with itself.
 */
export interface OpenCodeDbRequest {
  id: number
  filePath: string
  cutoffMs: number
  /** Present for a narrow-window read; absent for the full retention pass. */
  windowStartMs?: number
}

export type OpenCodeDbResponse = {
  id: number
  result: OpenCodeIncrementalRead
} | {
  id: number
  error: string
}

const port = parentPort

if (port) {
  let queue: Promise<void> = Promise.resolve()

  port.on('message', (message: OpenCodeDbRequest) => {
    const run = async (): Promise<void> => {
      let response: OpenCodeDbResponse
      try {
        const result = message.windowStartMs === undefined
          ? await readOpenCodeDatabaseIncremental(message.filePath, message.cutoffMs)
          : await readOpenCodeDatabaseWindow(message.filePath, message.windowStartMs, message.cutoffMs)
        response = { id: message.id, result }
      } catch (error) {
        // An explicit error lets the client rebuild the worker; a thrown read is
        // never reported as an empty result.
        response = { id: message.id, error: error instanceof Error ? error.message : String(error) }
      }
      port.postMessage(response)
    }
    // Keep the chain alive after a failed run, but never let it reject.
    queue = queue.then(run, run)
  })
}

/**
 * Import-safe entry. The named main build loads this module as a worker, where
 * `parentPort` exists. If it is imported anywhere else, loading must stay inert;
 * a direct call is a programming error rather than a silent empty read.
 */
export default function startOpenCodeDbWorker(): never {
  throw new Error('OpenCode database reader requires a worker')
}
