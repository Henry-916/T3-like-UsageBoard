import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/** Windows AV/indexer/reader races surface as these transient rename failures. */
const RENAME_RETRY_DELAYS_MS = [10, 20, 40, 80] as const

function isTransientRenameError(error: unknown): boolean {
  if (process.platform !== 'win32') return false
  const code = (error as NodeJS.ErrnoException).code
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
}

function retryDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Bounded backoff for transient Windows rename failures (~150ms total). A
 * permanent error still rejects immediately and the caller's cleanup runs.
 */
async function renameWithTransientRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      if (attempt >= RENAME_RETRY_DELAYS_MS.length || !isTransientRenameError(error)) throw error
      await retryDelay(RENAME_RETRY_DELAYS_MS[attempt]!)
    }
  }
}

export async function readJson(file: string): Promise<unknown> {
  return JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, '')) as unknown
}

export function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  return writeFileAtomic(file, JSON.stringify(value))
}

export async function writeFileAtomic(file: string, value: string | Buffer): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`
  await mkdir(dirname(file), { recursive: true })
  try {
    await writeFile(temporary, value, { flag: 'wx', mode: 0o600 })
    await renameWithTransientRetry(temporary, file)
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined)
  }
}
