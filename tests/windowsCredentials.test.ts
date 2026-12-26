import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  WINDOWS_CREDENTIAL_IDLE_TIMEOUT_MS, WINDOWS_CREDENTIAL_REQUEST_TIMEOUT_MS, antigravityUnifiedSessionFlagPath,
  closeWindowsCredentialHelper, compareAndWriteAntigravityCredential, createAntigravityCredentialSource,
  deleteAntigravityCredential, detectActiveAntigravitySlot, readActiveAntigravityCredential,
  readAntigravityCredential, writeAntigravityCredential
} from '../src/main/accounts/windowsCredentials'

const { execFile, spawn } = vi.hoisted(() => ({ execFile: vi.fn(), spawn: vi.fn() }))
vi.mock('node:child_process', () => ({ execFile, spawn }))

class FakeStream extends EventEmitter {
  destroyed = false
  setEncoding = vi.fn()
  end = vi.fn(() => { this.destroyed = true })
  write = vi.fn((_chunk: string) => true)
}

type Frame = Record<string, unknown>
type Reply = Frame | string | undefined

class FakeChild extends EventEmitter {
  stdin = new FakeStream()
  stdout = new FakeStream()
  stderr = new FakeStream()
  exitCode: number | null = null
  killed = false
  frames: Frame[] = []
  respond: (frame: Frame) => Reply = () => undefined
  kill = vi.fn(() => {
    this.killed = true
    this.exitCode = 0
    queueMicrotask(() => this.emit('exit', 0, null))
    return true
  })

  constructor(handshake: boolean) {
    super()
    this.stdin.write.mockImplementation((chunk: string) => {
      const frame = JSON.parse(chunk.trim()) as Frame
      this.frames.push(frame)
      queueMicrotask(() => {
        if (this.killed) return
        const reply = this.respond(frame)
        if (reply === undefined) return
        this.push(typeof reply === 'string' ? reply : `${JSON.stringify(reply)}\n`)
      })
      return true
    })
    if (handshake) queueMicrotask(() => { if (!this.killed) this.push('{"ready":true}\n') })
  }

  push(text: string): void {
    this.stdout.emit('data', text)
  }
}

const credentialEntry = (marker: string) => ({
  userName: 'antigravity',
  comment: 'fixture',
  persist: 2,
  blob: Buffer.from(marker).toString('base64')
})

interface OneShotPlan {
  error?: Error
  stdout?: string
  manual?: boolean
}

interface FakeOneShot {
  kill: ReturnType<typeof vi.fn>
  stdin: { end: ReturnType<typeof vi.fn>; once: ReturnType<typeof vi.fn> }
}

let children: FakeChild[]
let responder: (frame: Frame) => Reply
/** Mirrors the real script: the helper emits `{"ready":true}` before answering anything. */
let autoHandshake: boolean
let plan: OneShotPlan
let oneShotCalls: FakeOneShot[]

function spawnCall(index = 0): { file: string; args: string[]; options: Record<string, unknown> } {
  const call = spawn.mock.calls[index] as [string, string[], Record<string, unknown>]
  return { file: call[0], args: call[1], options: call[2] }
}

function helperScript(index = 0): string {
  const { args } = spawnCall(index)
  return Buffer.from(args[args.length - 1], 'base64').toString('utf16le')
}

function oneShotReply(value: unknown, error: Error | null = null): void {
  plan = { error: error ?? undefined, stdout: typeof value === 'string' ? value : JSON.stringify(value) }
}

function oneShotPending(): void {
  plan = { manual: true }
}

describe.skipIf(process.platform !== 'win32')('Antigravity credential helper transport (mocked)', () => {
  beforeEach(async () => {
    vi.useRealTimers()
    await closeWindowsCredentialHelper()
    vi.resetAllMocks()
    children = []
    oneShotCalls = []
    autoHandshake = true
    plan = { stdout: '' }
    responder = frame => ({ id: frame.id, ok: true, entry: null })
    spawn.mockImplementation(() => {
      const child = new FakeChild(autoHandshake)
      child.respond = frame => responder(frame)
      children.push(child)
      return child
    })
    execFile.mockImplementation((_path, _args, _options, callback) => {
      const current = plan
      let settled = false
      const finish = (error: Error | null, stdout = ''): void => {
        if (settled) return
        settled = true
        callback(error, stdout)
      }
      if (!current.manual) queueMicrotask(() => finish(current.error ?? null, current.stdout))
      const child: FakeOneShot = {
        kill: vi.fn(() => { finish(current.error ?? new Error('one-shot killed')); return true }),
        stdin: { end: vi.fn(), once: vi.fn() }
      }
      oneShotCalls.push(child)
      return child
    })
  })

  afterEach(async () => {
    vi.useRealTimers()
    await closeWindowsCredentialHelper()
  })

  it('starts nothing until the first real operation and compiles once per generation', async () => {
    expect(spawn).not.toHaveBeenCalled()
    responder = frame => ({ id: frame.id, ok: true, entry: credentialEntry('first') })

    expect(await readAntigravityCredential()).toMatchObject({ blob: Buffer.from('first') })
    responder = frame => ({ id: frame.id, ok: true, entry: credentialEntry('second') })
    expect(await readAntigravityCredential()).toMatchObject({ blob: Buffer.from('second') })

    expect(spawn).toHaveBeenCalledTimes(1)
    expect(children[0].frames.map(frame => frame.id)).toEqual([1, 2])
    expect(children[0].killed).toBe(false)

    const { file, args, options } = spawnCall()
    expect(file).toMatch(/WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/)
    expect(args).toContain('-NoProfile')
    expect(args).toContain('-NonInteractive')
    expect(args).toContain('-EncodedCommand')
    expect(options).toMatchObject({ windowsHide: true })
    const script = helperScript()
    expect(script).toContain('Add-Type -TypeDefinition')
    expect(script).toContain('Marshal.Copy(c.CredentialBlob, bytes, 0, bytes.Length)')
    // One compile per generation, then a frame loop over stdin.
    expect(script).toContain('while ($null -ne ($line = $stdin.ReadLine()))')
    expect(script.match(/Add-Type/g)).toHaveLength(1)
  })

  it('reads the exact blob bytes and Windows entry metadata', async () => {
    const blob = Buffer.from('{"id_token_email":"fixture@example.com","writer_id":"测试"}')
    responder = frame => ({ id: frame.id, ok: true, entry: { userName: 'antigravity', comment: 'fixture', persist: 2, blob: blob.toString('base64') } })
    expect(await readAntigravityCredential()).toEqual({ userName: 'antigravity', comment: 'fixture', persist: 2, blob })
    expect(children[0].frames).toEqual([{ id: 1, op: 'read' }])
  })

  it('treats an explicit null entry as "no credential", not as a broken frame', async () => {
    responder = frame => ({ id: frame.id, ok: true, entry: null })
    expect(await readAntigravityCredential()).toBeUndefined()
    expect(children[0].killed).toBe(false)
    expect(execFile).not.toHaveBeenCalled()
  })

  it('destroys the generation when a read answer omits the entry field', async () => {
    responder = frame => ({ id: frame.id, ok: true })
    oneShotReply(undefined, new Error('fallback fixture failed'))
    await expect(readAntigravityCredential()).rejects.toThrow(/^无法读取 Antigravity 的 Windows 凭据$/)
    expect(children[0].killed).toBe(true)
    expect(execFile).toHaveBeenCalledTimes(1)
  })

  it('destroys the generation when a read answer has an untyped entry', async () => {
    responder = frame => ({ id: frame.id, ok: true, entry: { userName: 'antigravity', persist: 'two', blob: 7 } })
    oneShotReply(undefined, new Error('fallback fixture failed'))
    await expect(readAntigravityCredential()).rejects.toThrow(/^无法读取 Antigravity 的 Windows 凭据$/)
    expect(children[0].killed).toBe(true)
  })

  it.each(['bad', 1, null])('destroys the generation for a non-boolean ok (%s)', async ok => {
    responder = frame => ({ id: frame.id, ok })
    oneShotReply(undefined, new Error('fallback fixture failed'))
    await expect(readAntigravityCredential()).rejects.toThrow(/^无法读取 Antigravity 的 Windows 凭据$/)
    expect(children[0].killed).toBe(true)
    expect(execFile).toHaveBeenCalledTimes(1)
  })

  it('keeps the blob off the command line and out of the error text', async () => {
    const blob = Buffer.from('{"fixture":"测试"}')
    const entry = { userName: 'antigravity', comment: 'fixture', persist: 2, blob }
    responder = frame => ({ id: frame.id, ok: true })
    await writeAntigravityCredential(entry)

    const sent = JSON.stringify(children[0].frames[0])
    expect(sent).toContain(blob.toString('base64'))
    expect(children[0].frames[0]).toMatchObject({ op: 'write', userName: 'antigravity', comment: 'fixture', persist: 2 })

    const { file, args, options } = spawnCall()
    expect(JSON.stringify([file, args, options])).not.toContain(blob.toString('base64'))
    expect(JSON.stringify([file, args, options])).not.toContain('fixture')

    responder = frame => ({ id: frame.id, ok: false })
    await expect(writeAntigravityCredential(entry)).rejects.toThrow(/^无法写入 Antigravity 的 Windows 凭据$/)
    // A well-formed operation failure does not kill the generation: the next request reuses it.
    responder = frame => ({ id: frame.id, ok: true })
    await writeAntigravityCredential(entry)
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(children[0].killed).toBe(false)
  })

  it.each([false, true])('returns compare-and-write result %s on one warm helper', async result => {
    responder = frame => ({ id: frame.id, ok: true, result })
    const expected = Buffer.from('old fixture')
    const next = Buffer.from('new fixture')
    expect(await compareAndWriteAntigravityCredential(expected, next)).toBe(result)
    expect(await compareAndWriteAntigravityCredential(expected, next)).toBe(result)
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(children[0].frames[0]).toEqual({
      id: 1, op: 'compareAndWrite', expected: expected.toString('base64'), next: next.toString('base64')
    })
  })

  it('addresses the unified target entry and keeps the legacy frame shape untouched', async () => {
    const blob = Buffer.from('{"unified":true}')
    responder = frame => ({ id: frame.id, ok: true, entry: credentialEntry('unified') })
    expect(await readAntigravityCredential('unified')).toMatchObject({ blob: Buffer.from('unified') })
    responder = frame => ({ id: frame.id, ok: true, result: true })
    await writeAntigravityCredential({ userName: 'antigravity-unified', persist: 2, blob }, 'unified')
    await expect(compareAndWriteAntigravityCredential(Buffer.from('old'), Buffer.from('new'), 'unified')).resolves.toBe(true)
    await deleteAntigravityCredential('unified')

    expect(children[0].frames[0]).toEqual({ id: 1, op: 'read', slot: 'unified' })
    expect(children[0].frames[1]).toMatchObject({ op: 'write', slot: 'unified', userName: 'antigravity-unified' })
    expect(children[0].frames[2]).toEqual({
      id: 3, op: 'compareAndWrite', slot: 'unified', expected: Buffer.from('old').toString('base64'),
      next: Buffer.from('new').toString('base64')
    })
    expect(children[0].frames[3]).toEqual({ id: 4, op: 'delete', slot: 'unified' })

    // Legacy requests stay on the historical, slot-less frame so old tests and helpers agree.
    responder = frame => ({ id: frame.id, ok: true, entry: null })
    await readAntigravityCredential()
    expect(children[0].frames[4]).toEqual({ id: 5, op: 'read' })
  })

  it('treats an absent entry as an idempotent delete and surfaces a real failure', async () => {
    responder = frame => ({ id: frame.id, ok: true })
    await expect(deleteAntigravityCredential('legacy')).resolves.toBeUndefined()
    expect(children[0].frames[0]).toEqual({ id: 1, op: 'delete' })

    responder = frame => ({ id: frame.id, ok: false })
    await expect(deleteAntigravityCredential('legacy')).rejects.toThrow(/^无法删除 Antigravity 的 Windows 凭据$/)
  })

  it('maps both slots onto their own CredMan target in one compiled helper', async () => {
    responder = frame => ({ id: frame.id, ok: true })
    await deleteAntigravityCredential('legacy')
    const script = helperScript()
    expect(script).toContain('"gemini:antigravity-unified"')
    expect(script).toContain('"gemini:antigravity"')
    expect(script).toContain('CredDeleteW')
    expect(script).toContain('ArgumentException')
    expect(script).toContain('error == 1168')
  })

  it('reads whichever slot the marker file selects', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'credman-slot-'))
    const flagPath = join(directory, 'antigravity-unified-session')
    try {
      responder = frame => ({ id: frame.id, ok: true, entry: credentialEntry('unified') })
      await writeFile(flagPath, '')
      expect(await detectActiveAntigravitySlot(flagPath)).toBe('unified')
      expect(await readActiveAntigravityCredential(flagPath))
        .toMatchObject({ slot: 'unified', blob: Buffer.from('unified') })
      expect(children[0].frames[0]).toEqual({ id: 1, op: 'read', slot: 'unified' })

      await rm(flagPath)
      expect(await detectActiveAntigravitySlot(flagPath)).toBe('legacy')
      responder = frame => ({ id: frame.id, ok: true, entry: credentialEntry('legacy') })
      expect(await readActiveAntigravityCredential(flagPath))
        .toMatchObject({ slot: 'legacy', blob: Buffer.from('legacy') })
      expect(children[0].frames[1]).toEqual({ id: 2, op: 'read' })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('falls back to the unified slot only without a marker and never back to legacy', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'credman-slot-fallback-'))
    const flagPath = join(directory, 'antigravity-unified-session')
    try {
      responder = frame => ({
        id: frame.id, ok: true,
        entry: frame.slot === 'unified' ? credentialEntry('unified') : null
      })
      expect(await readActiveAntigravityCredential(flagPath))
        .toMatchObject({ slot: 'unified', blob: Buffer.from('unified') })
      expect(children[0].frames.map(frame => frame.slot)).toEqual([undefined, 'unified'])

      await writeFile(flagPath, '')
      responder = frame => ({
        id: frame.id, ok: true,
        entry: frame.slot === 'unified' ? null : credentialEntry('legacy')
      })
      expect(await readActiveAntigravityCredential(flagPath)).toBeUndefined()
      expect(children[0].frames.slice(2)).toEqual([{ id: 3, op: 'read', slot: 'unified' }])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it.each([
    ['missing', { id: 1, ok: true }],
    ['a string', { id: 1, ok: true, result: 'true' }],
    ['null', { id: 1, ok: true, result: null }]
  ])('destroys the generation for a compare-and-write result that is %s', async (_label, reply) => {
    responder = () => reply
    await expect(compareAndWriteAntigravityCredential(Buffer.from('old'), Buffer.from('new')))
      .rejects.toThrow(/^无法确认 Antigravity 的 Windows 凭据写入结果$/)
    expect(children[0].killed).toBe(true)
    expect(execFile).not.toHaveBeenCalled()   // never blindly retried

    responder = frame => ({ id: frame.id, ok: true, result: true })
    await expect(compareAndWriteAntigravityCredential(Buffer.from('old'), Buffer.from('new'))).resolves.toBe(true)
    expect(spawn).toHaveBeenCalledTimes(2)
  })

  it('reassembles split and CRLF-terminated frames', async () => {
    autoHandshake = false
    responder = () => undefined
    const read = readAntigravityCredential()
    children[0].push('{"ready":true}\r\n')
    const text = `${JSON.stringify({ id: 1, ok: true, entry: credentialEntry('split') })}\r\n`
    children[0].push(text.slice(0, 17))
    children[0].push(text.slice(17))
    await expect(read).resolves.toMatchObject({ blob: Buffer.from('split') })
  })

  it('requires the handshake before any response frame', async () => {
    autoHandshake = false
    responder = frame => ({ id: frame.id, ok: true, entry: credentialEntry('no handshake') })
    oneShotReply(undefined, new Error('fallback fixture failed'))
    await expect(readAntigravityCredential()).rejects.toThrow(/^无法读取 Antigravity 的 Windows 凭据$/)
    expect(children[0].killed).toBe(true)
  })

  it('rejects a repeated handshake', async () => {
    autoHandshake = false
    responder = () => undefined
    oneShotReply(undefined, new Error('fallback fixture failed'))
    const read = readAntigravityCredential()
    children[0].push('{"ready":true}\n')
    children[0].push('{"ready":true}\n')
    await expect(read).rejects.toThrow(/^无法读取 Antigravity 的 Windows 凭据$/)
    expect(children[0].killed).toBe(true)
  })

  it('rejects a handshake that carries a request id', async () => {
    autoHandshake = false
    responder = () => undefined
    oneShotReply(undefined, new Error('fallback fixture failed'))
    const read = readAntigravityCredential()
    children[0].push('{"ready":true,"id":1}\n')
    await expect(read).rejects.toThrow(/^无法读取 Antigravity 的 Windows 凭据$/)
    expect(children[0].killed).toBe(true)
  })

  it('destroys the generation on an empty frame', async () => {
    responder = () => undefined
    oneShotReply(undefined, new Error('fallback fixture failed'))
    const read = readAntigravityCredential()
    children[0].push('\n')
    await expect(read).rejects.toThrow(/^无法读取 Antigravity 的 Windows 凭据$/)
    expect(children[0].killed).toBe(true)
  })

  it('caps an unbounded partial frame instead of buffering stdout forever', async () => {
    responder = () => undefined
    oneShotReply(undefined, new Error('fallback fixture failed'))
    const read = readAntigravityCredential()
    children[0].push('x'.repeat(2 * 1024 * 1024))
    await expect(read).rejects.toThrow(/^无法读取 Antigravity 的 Windows 凭据$/)
    expect(children[0].killed).toBe(true)
  })

  it('destroys a timed-out helper and falls back to one one-shot read', async () => {
    vi.useFakeTimers()
    responder = () => undefined
    oneShotReply(credentialEntry('fallback'))
    const read = readAntigravityCredential()
    await vi.advanceTimersByTimeAsync(WINDOWS_CREDENTIAL_REQUEST_TIMEOUT_MS)
    await expect(read).resolves.toMatchObject({ blob: Buffer.from('fallback') })
    expect(children[0].killed).toBe(true)
    expect(execFile).toHaveBeenCalledTimes(1)
    expect(children[0].stdin.end).toHaveBeenCalled()

    // The dead generation is replaced instead of reused.
    responder = frame => ({ id: frame.id, ok: true, entry: credentialEntry('fresh generation') })
    await expect(readAntigravityCredential()).resolves.toMatchObject({ blob: Buffer.from('fresh generation') })
    expect(spawn).toHaveBeenCalledTimes(2)
    expect(children[1].frames[0]).toMatchObject({ id: 1, op: 'read' })
  })

  it('never blindly retries a timed-out write', async () => {
    vi.useFakeTimers()
    responder = () => undefined
    const pending = writeAntigravityCredential({ userName: 'antigravity', persist: 2, blob: Buffer.from('fixture') })
    const assertion = expect(pending).rejects.toThrow(/^无法写入 Antigravity 的 Windows 凭据$/)
    await vi.advanceTimersByTimeAsync(WINDOWS_CREDENTIAL_REQUEST_TIMEOUT_MS)
    await assertion
    expect(execFile).not.toHaveBeenCalled()
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(children[0].killed).toBe(true)
  })

  it('never blindly retries a timed-out compare-and-write', async () => {
    vi.useFakeTimers()
    responder = () => undefined
    const pending = compareAndWriteAntigravityCredential(Buffer.from('old'), Buffer.from('new'))
    const assertion = expect(pending).rejects.toThrow(/^无法确认 Antigravity 的 Windows 凭据写入结果$/)
    await vi.advanceTimersByTimeAsync(WINDOWS_CREDENTIAL_REQUEST_TIMEOUT_MS)
    await assertion
    expect(execFile).not.toHaveBeenCalled()
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(children[0].killed).toBe(true)
  })

  it('reads the same slot in the one-shot fallback', async () => {
    vi.useFakeTimers()
    responder = () => undefined
    oneShotReply(credentialEntry('unified fallback'))
    const pending = readAntigravityCredential('unified')
    await vi.advanceTimersByTimeAsync(WINDOWS_CREDENTIAL_REQUEST_TIMEOUT_MS)
    await expect(pending).resolves.toMatchObject({ blob: Buffer.from('unified fallback') })
    const args = execFile.mock.calls[0][1] as string[]
    const script = Buffer.from(args[args.length - 1], 'base64').toString('utf16le')
    expect(script).toContain("[AntigravityCredential]::Read('unified')")
  })

  it('treats an unreadable frame as a dead generation', async () => {
    responder = () => '{not json}\n'
    oneShotReply(credentialEntry('recovered'))
    await expect(readAntigravityCredential()).resolves.toMatchObject({ blob: Buffer.from('recovered') })
    expect(children[0].killed).toBe(true)
    expect(execFile).toHaveBeenCalledTimes(1)

    responder = frame => ({ id: frame.id, ok: false })
    await expect(writeAntigravityCredential({ userName: 'antigravity', persist: 2, blob: Buffer.from('fixture') }))
      .rejects.toThrow(/^无法写入 Antigravity 的 Windows 凭据$/)
    expect(children[0].killed).toBe(true)
  })

  it('reclaims an idle helper after 45 seconds without a request', async () => {
    expect(WINDOWS_CREDENTIAL_IDLE_TIMEOUT_MS).toBe(45_000)
    vi.useFakeTimers()
    await readAntigravityCredential()
    expect(children[0].killed).toBe(false)

    await vi.advanceTimersByTimeAsync(WINDOWS_CREDENTIAL_IDLE_TIMEOUT_MS - 1)
    expect(children[0].killed).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(children[0].killed).toBe(true)

    responder = frame => ({ id: frame.id, ok: true, entry: credentialEntry('after idle') })
    await expect(readAntigravityCredential()).resolves.toMatchObject({ blob: Buffer.from('after idle') })
    expect(spawn).toHaveBeenCalledTimes(2)
  })

  it('closes the helper on demand and rejects an in-flight read without a fallback spawn', async () => {
    responder = () => undefined
    const read = readAntigravityCredential()
    const assertion = expect(read).rejects.toBeInstanceOf(Error)
    const closing = closeWindowsCredentialHelper()
    await assertion
    await closing
    expect(children[0].killed).toBe(true)
    expect(execFile).not.toHaveBeenCalled()

    // A later deliberate read starts a new generation instead of staying broken.
    responder = frame => ({ id: frame.id, ok: true, entry: credentialEntry('restarted') })
    await expect(readAntigravityCredential()).resolves.toMatchObject({ blob: Buffer.from('restarted') })
    expect(spawn).toHaveBeenCalledTimes(2)
  })

  it('kills an in-flight one-shot fallback at shutdown and starts no new process', async () => {
    vi.useFakeTimers()
    responder = () => undefined
    oneShotPending()
    const read = readAntigravityCredential()
    await vi.advanceTimersByTimeAsync(WINDOWS_CREDENTIAL_REQUEST_TIMEOUT_MS)
    expect(execFile).toHaveBeenCalledTimes(1)
    expect(oneShotCalls).toHaveLength(1)

    const assertion = expect(read).rejects.toThrow(/^无法读取 Antigravity 的 Windows 凭据$/)
    await closeWindowsCredentialHelper()
    await assertion
    expect(oneShotCalls[0].kill).toHaveBeenCalledTimes(1)
    // No fallback may start across shutdown: the one-shot is never respawned.
    expect(execFile).toHaveBeenCalledTimes(1)
  })

  it('never falls back for a read whose helper died before a shutdown, even if a later request reopens', async () => {
    vi.useFakeTimers()
    responder = () => undefined
    const stale = readAntigravityCredential()
    // Fires the request timeout without flushing microtasks, so the stale read is still queued
    // to enter its fallback when shutdown and the reopening request happen.
    vi.advanceTimersByTime(WINDOWS_CREDENTIAL_REQUEST_TIMEOUT_MS)
    const staleAssertion = expect(stale).rejects.toThrow(/timed out/)
    const closing = closeWindowsCredentialHelper()
    responder = frame => ({ id: frame.id, ok: true, entry: credentialEntry('reopened') })
    const reopened = readAntigravityCredential()

    await vi.advanceTimersByTimeAsync(0)
    await expect(reopened).resolves.toMatchObject({ blob: Buffer.from('reopened') })
    await staleAssertion
    await closing
    // The stale read saw a dead generation but must not spawn a one-shot after quit began.
    expect(execFile).not.toHaveBeenCalled()
  })

  it('sanitizes a failed spawn: reads fall back, writes do not retry', async () => {
    spawn.mockImplementation(() => { throw new Error('spawn fixture failed: secret') })
    oneShotReply(credentialEntry('after spawn failure'))
    await expect(readAntigravityCredential()).resolves.toMatchObject({ blob: Buffer.from('after spawn failure') })
    expect(execFile).toHaveBeenCalledTimes(1)

    spawn.mockImplementation(() => { throw new Error('spawn fixture failed: secret') })
    await expect(writeAntigravityCredential({ userName: 'antigravity', persist: 2, blob: Buffer.from('fixture') }))
      .rejects.toThrow(/^无法写入 Antigravity 的 Windows 凭据$/)
    expect(execFile).toHaveBeenCalledTimes(1)
  })
})

describe('active Antigravity slot marker', () => {
  it('places the marker beside the Gemini profile and treats only ENOENT as legacy', async () => {
    expect(antigravityUnifiedSessionFlagPath(join('C:', 'Users', 'fixture')))
      .toBe(join('C:', 'Users', 'fixture', '.gemini', 'antigravity-unified-session'))
    const directory = await mkdtemp(join(tmpdir(), 'slot-flag-'))
    try {
      const flagPath = join(directory, 'antigravity-unified-session')
      expect(await detectActiveAntigravitySlot(flagPath)).toBe('legacy')
      await writeFile(flagPath, '')
      expect(await detectActiveAntigravitySlot(flagPath)).toBe('unified')
      // Existence is the whole signal: whether it is a plain file or a directory does not matter.
      const directoryFlag = join(directory, 'directory-flag')
      await mkdir(directoryFlag)
      expect(await detectActiveAntigravitySlot(directoryFlag)).toBe('unified')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})

describe('Antigravity credential read coalescing', () => {
  const blob = (marker: string) => ({ blob: Buffer.from(marker) })

  it('shares one in-flight read between concurrent discovery passes', async () => {
    let release!: (value: { blob: Buffer } | undefined) => void
    const read = vi.fn(() => new Promise<{ blob: Buffer } | undefined>(resolve => { release = resolve }))
    const source = createAntigravityCredentialSource(read)
    const first = source.read()
    const second = source.read()
    expect(read).toHaveBeenCalledTimes(1)
    release(blob('fixture'))
    await expect(first).resolves.toMatchObject({ blob: Buffer.from('fixture') })
    await expect(second).resolves.toMatchObject({ blob: Buffer.from('fixture') })
    // Once settled, a later read starts a fresh one instead of caching plaintext for long.
    void source.read()
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('reuses one refresh scope but not a different scope', async () => {
    const read = vi.fn(async () => blob('scope'))
    const source = createAntigravityCredentialSource(read)
    const scope = {}
    await source.read({ scope })
    await source.read({ scope })
    expect(read).toHaveBeenCalledTimes(1)
    await source.read({ scope: {} })
    expect(read).toHaveBeenCalledTimes(2)
    await source.read()
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('forces a live read while another coalesced read is still in flight', async () => {
    const resolvers: Array<(value: { blob: Buffer } | undefined) => void> = []
    const read = vi.fn(() => new Promise<{ blob: Buffer } | undefined>(resolve => { resolvers.push(resolve) }))
    const source = createAntigravityCredentialSource(read)
    const scope = {}
    const coalesced = source.read({ scope })
    expect(read).toHaveBeenCalledTimes(1)

    // A switch must see the newly written credential even though an older read is pending.
    const fresh = source.read({ fresh: true, scope })
    expect(read).toHaveBeenCalledTimes(2)
    resolvers[1](blob('switched'))
    await expect(fresh).resolves.toMatchObject({ blob: Buffer.from('switched') })

    // The stale in-flight read cannot overwrite the fresher snapshot for this scope.
    resolvers[0](blob('stale'))
    await expect(coalesced).resolves.toMatchObject({ blob: Buffer.from('stale') })
    await expect(source.read({ scope })).resolves.toMatchObject({ blob: Buffer.from('switched') })
  })

  it('does not cache a failed read', async () => {
    const read = vi.fn()
      .mockRejectedValueOnce(new Error('powershell failed'))
      .mockResolvedValueOnce(blob('recovered'))
    const source = createAntigravityCredentialSource(read)
    await expect(source.read()).rejects.toThrow('powershell failed')
    await expect(source.read()).resolves.toMatchObject({ blob: Buffer.from('recovered') })
    expect(read).toHaveBeenCalledTimes(2)
  })
})
