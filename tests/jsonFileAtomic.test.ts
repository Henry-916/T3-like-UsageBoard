import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { writeFileAtomic } from '../src/main/jsonFile'

/** Rename failures injected per call; an empty queue delegates to the real rename. */
const renames = vi.hoisted(() => ({ codes: [] as (string | undefined)[], calls: 0 }))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    async rename(from: string, to: string) {
      renames.calls++
      const code = renames.codes.shift()
      if (code) {
        const error = new Error(`simulated rename failure ${code}`) as NodeJS.ErrnoException
        error.code = code
        throw error
      }
      return actual.rename(from, to)
    },
  }
})

const cleanups: (() => Promise<void>)[] = []

beforeEach(() => {
  renames.codes = []
  renames.calls = 0
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

async function tempFiles(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter(name => name.endsWith('.tmp'))
}

async function withPlatform<T>(platform: NodeJS.Platform, run: () => Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { value: platform, configurable: true, enumerable: descriptor.enumerable })
  try {
    return await run()
  } finally {
    Object.defineProperty(process, 'platform', descriptor)
  }
}

async function failure(promise: Promise<void>): Promise<NodeJS.ErrnoException | undefined> {
  try {
    await promise
    return undefined
  } catch (error) {
    return error as NodeJS.ErrnoException
  }
}

async function fixture(): Promise<{ dir: string; target: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'json-file-atomic-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }))
  return { dir, target: join(dir, 'data.json') }
}

describe('writeFileAtomic rename handling', () => {
  it('retries transient Windows rename errors before succeeding', async () => {
    const { dir, target } = await fixture()
    renames.codes = ['EPERM', 'EBUSY', 'EACCES']

    await withPlatform('win32', () => writeFileAtomic(target, '{"ok":true}'))

    expect(renames.calls).toBe(4)
    expect(await readFile(target, 'utf8')).toBe('{"ok":true}')
    expect(await tempFiles(dir)).toEqual([])
  })

  it('stops after four retries and keeps the permanent rejection and cleanup', async () => {
    const { dir, target } = await fixture()
    renames.codes = ['EPERM', 'EPERM', 'EPERM', 'EPERM', 'EPERM']

    const error = await withPlatform('win32', () => failure(writeFileAtomic(target, 'data')))

    expect(error?.code).toBe('EPERM')
    expect(renames.calls).toBe(5)
    await expect(readFile(target, 'utf8')).rejects.toThrow()
    expect(await tempFiles(dir)).toEqual([])
  })

  it('never retries outside Windows or for non-transient codes', async () => {
    const { dir, target } = await fixture()

    renames.codes = ['EPERM']
    const linux = await withPlatform('linux', () => failure(writeFileAtomic(target, 'x')))
    expect(linux?.code).toBe('EPERM')
    expect(renames.calls).toBe(1)

    renames.calls = 0
    renames.codes = ['ENOENT']
    const missing = await withPlatform('win32', () => failure(writeFileAtomic(target, 'x')))
    expect(missing?.code).toBe('ENOENT')
    expect(renames.calls).toBe(1)
    expect(await tempFiles(dir)).toEqual([])
  })
})
