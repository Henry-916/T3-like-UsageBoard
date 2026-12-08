import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { spawn as spawnType } from 'node:child_process'
import { expect, it, vi } from 'vitest'
import { createWakeupExecutor } from '../src/main/automation/wakeup'

/**
 * A cleanup failure must never be reported as a successful wakeup (SPEC 019 §2.1.1), so the
 * sandbox remover is forced to fail while the CLI itself exits cleanly.
 */
vi.mock('../src/main/accounts/antigravityCli', async importActual => ({
  ...await importActual<typeof import('../src/main/accounts/antigravityCli')>(),
  removeAgyScratch: vi.fn(async () => false)
}))
const spawnMock = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', () => ({ spawn: spawnMock }))

interface FakeChild extends EventEmitter {
  pid: number
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  stdout: PassThrough
  stderr: PassThrough
  stdin: PassThrough
  kill: ReturnType<typeof vi.fn>
}

function child(): FakeChild {
  const fake = new EventEmitter() as FakeChild
  fake.pid = 1234
  fake.exitCode = null
  fake.signalCode = null
  fake.stdout = new PassThrough()
  fake.stderr = new PassThrough()
  fake.stdin = new PassThrough()
  fake.kill = vi.fn(() => true)
  queueMicrotask(() => {
    if (fake.stdout.readableLength === 0) fake.stdout.write('[]')
    fake.exitCode = 0
    fake.emit('close', 0)
  })
  return fake
}

it('maps a failed sandbox cleanup to a failed wakeup even when the CLI succeeded', async () => {
  spawnMock.mockImplementation((() => child()) as unknown as typeof spawnType)
  const bin = join(tmpdir(), 'wakeup-cleanup-bin')
  const executor = createWakeupExecutor({
    readCredential: vi.fn(async () => undefined),
    home: join(tmpdir(), 'wakeup-cleanup-home'),
    tempRoot: tmpdir(),
    resolveCli: vi.fn(async () => join(bin, 'codex.exe')),
    resolveAgyCli: vi.fn(async () => join(bin, 'agy.exe')),
    terminate: vi.fn(async () => undefined),
    modelCache: new Map()
  })
  const result = await executor({
    provider: 'antigravity',
    account: {
      id: 'agy-active', provider: 'antigravity', displayName: 'Active', origin: 'native',
      enabled: true, current: true
    },
    windowId: 'gemini-5h'
  })
  expect(result).toEqual({ ok: false, reason: 'cli_error' })
  expect(spawnMock).toHaveBeenCalled()
})
