import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AntigravityCredentialSlot } from './antigravityToken'

export interface WindowsCredential {
  userName: string
  comment?: string
  persist: number
  blob: Buffer
}

/**
 * One request/one response timeout. The first request of a generation also pays the one-time
 * `Add-Type` compile (~0.7 s), so this must stay well above a cold compile.
 */
export const WINDOWS_CREDENTIAL_REQUEST_TIMEOUT_MS = 15_000
/** Tray-idle reclaim: a helper with no request for this long releases its PowerShell process. */
export const WINDOWS_CREDENTIAL_IDLE_TIMEOUT_MS = 45_000
const HELPER_CLOSE_GRACE_MS = 2_000
/** A generation that buffers more than this without a frame boundary is desynchronized. */
const MAX_FRAME_CHARS = 1_048_576

/**
 * Compiled once per helper generation on the PowerShell side. Every request still calls
 * `CredReadW` / `CredWriteW` for real; nothing is cached in plaintext here.
 */
const credentialTypeDefinition = String.raw`
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class AntigravityCredential {
  private const string LegacyTarget = "gemini:antigravity";
  private const string UnifiedTarget = "gemini:antigravity-unified";
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct Credential {
    public uint Flags, Type;
    public string TargetName, Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist, AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias, UserName;
  }
  [DllImport("advapi32.dll", ExactSpelling = true, CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredReadW(string target, uint type, uint flags, out IntPtr credential);
  [DllImport("advapi32.dll", ExactSpelling = true, CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredWriteW(ref Credential credential, uint flags);
  [DllImport("advapi32.dll", ExactSpelling = true, CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredDeleteW(string target, uint type, uint flags);
  [DllImport("advapi32.dll")]
  private static extern void CredFree(IntPtr credential);

  public sealed class Entry {
    public string userName { get; set; }
    public string comment { get; set; }
    public uint persist { get; set; }
    public string blob { get; set; }
  }

  private static string TargetFor(string slot) {
    if (String.IsNullOrEmpty(slot) || String.Equals(slot, "legacy", StringComparison.Ordinal)) return LegacyTarget;
    if (String.Equals(slot, "unified", StringComparison.Ordinal)) return UnifiedTarget;
    throw new ArgumentException("unsupported slot", "slot");
  }

  public static Entry Read(string slot) {
    var target = TargetFor(slot);
    IntPtr p;
    if (!CredReadW(target, 1, 0, out p)) {
      int error = Marshal.GetLastWin32Error();
      if (error == 1168) return null;
      throw new Win32Exception(error);
    }
    try {
      var c = (Credential)Marshal.PtrToStructure(p, typeof(Credential));
      var bytes = new byte[c.CredentialBlobSize];
      if (bytes.Length > 0) Marshal.Copy(c.CredentialBlob, bytes, 0, bytes.Length);
      return new Entry { userName = c.UserName ?? "", comment = c.Comment, persist = c.Persist, blob = Convert.ToBase64String(bytes) };
    } finally { CredFree(p); }
  }

  public static void Write(string slot, string user, string comment, uint persist, byte[] bytes) {
    var target = TargetFor(slot);
    var pin = GCHandle.Alloc(bytes, GCHandleType.Pinned);
    try {
      var c = new Credential {
        TargetName = target, Type = 1, UserName = user, Comment = comment, Persist = persist,
        CredentialBlobSize = (uint)bytes.Length,
        CredentialBlob = bytes.Length == 0 ? IntPtr.Zero : pin.AddrOfPinnedObject()
      };
      if (!CredWriteW(ref c, 0)) throw new Win32Exception(Marshal.GetLastWin32Error());
    } finally { pin.Free(); }
  }

  public static bool CompareAndWrite(string slot, string expected, string next) {
    var current = Read(slot);
    if (current == null || !String.Equals(current.blob, expected, StringComparison.Ordinal)) return false;
    Write(slot, current.userName, current.comment, current.persist, Convert.FromBase64String(next));
    return true;
  }

  public static void Delete(string slot) {
    if (CredDeleteW(TargetFor(slot), 1, 0)) return;
    int error = Marshal.GetLastWin32Error();
    // An absent entry is already the desired state: deletion stays idempotent.
    if (error == 1168) return;
    throw new Win32Exception(error);
  }
}
`.trim()

function powershellExecutable(): string {
  return join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

function encodedCommand(source: string): string {
  return Buffer.from(source, 'utf16le').toString('base64')
}

function buildScript(body: string): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -TypeDefinition @'",
    credentialTypeDefinition,
    "'@",
    body.trim()
  ].join('\n')
}

/**
 * Persistent line-framed helper. `stdin` carries request frames, `stdout` carries one response
 * frame per line. Secrets only ever travel in a frame body: never on the command line, never
 * through a file and never in a log line.
 */
const helperBody = String.raw`
$stdin = [System.IO.StreamReader]::new([Console]::OpenStandardInput(), [System.Text.UTF8Encoding]::new($false), $false)
$stdout = [System.IO.StreamWriter]::new([Console]::OpenStandardOutput(), [System.Text.UTF8Encoding]::new($false))
$stdout.AutoFlush = $true
$stdout.WriteLine('{"ready":true}')
while ($null -ne ($line = $stdin.ReadLine())) {
  if ($line.Length -eq 0) { continue }
  $id = -1
  try {
    $request = ConvertFrom-Json -InputObject $line
    $id = [int]$request.id
    if ($request.op -eq 'read') {
      $response = @{ id = $id; ok = $true; entry = [AntigravityCredential]::Read([string]$request.slot) }
    } elseif ($request.op -eq 'write') {
      $comment = $request.comment
      if ($null -eq $comment) { $comment = [NullString]::Value }
      [AntigravityCredential]::Write([string]$request.slot, [string]$request.userName, $comment, [uint32]$request.persist, [Convert]::FromBase64String([string]$request.blob))
      $response = @{ id = $id; ok = $true }
    } elseif ($request.op -eq 'compareAndWrite') {
      $response = @{ id = $id; ok = $true; result = [bool]([AntigravityCredential]::CompareAndWrite([string]$request.slot, [string]$request.expected, [string]$request.next)) }
    } elseif ($request.op -eq 'delete') {
      [AntigravityCredential]::Delete([string]$request.slot)
      $response = @{ id = $id; ok = $true }
    } else {
      throw 'unsupported operation'
    }
  } catch {
    $response = @{ id = $id; ok = $false; error = 'request_failed' }
  }
  $stdout.WriteLine((ConvertTo-Json -InputObject $response -Compress))
}
`

/** Read-only fallback for a dead/timed-out helper. Writes never reach this path. */
function oneShotBody(slot: AntigravityCredentialSlot): string {
  // The slot is a literal from a closed union, so it can never carry script material.
  const target = slot === 'unified' ? 'unified' : 'legacy'
  return String.raw`
[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$data = [AntigravityCredential]::Read('${target}')
if ($null -ne $data) { $data | ConvertTo-Json -Compress }
`
}

type Timer = ReturnType<typeof setTimeout>

/** Fake and DOM timers may not expose `unref`; an idle helper must never pin the process. */
function unref(timer: Timer): void {
  (timer as unknown as { unref?: () => void }).unref?.()
}

interface HelperFrame {
  ready?: unknown
  id?: unknown
  ok?: unknown
  entry?: unknown
  result?: unknown
}

type HelperOperation = 'read' | 'write' | 'compareAndWrite' | 'delete'

interface PendingCall {
  /** The response shape this request accepts; anything else is a protocol error. */
  operation: HelperOperation
  timer: Timer
  resolve: (frame: HelperFrame) => void
  reject: (error: Error) => void
}

interface HelperGeneration {
  child: ChildProcess
  buffer: string
  pending: Map<number, PendingCall>
  nextId: number
  /** The single `{"ready":true}` line must arrive before any response frame. */
  handshaken: boolean
  dead: boolean
}

/** Nothing is spawned until the first real CredMan operation asks for it. */
let generation: HelperGeneration | undefined
let idleTimer: Timer | undefined
/** Set by `closeWindowsCredentialHelper`: no one-shot fallback may start while it is true. */
let shutdown = false
/** Bumped by each shutdown; a read that began before it must never fall back afterwards. */
let transportEpoch = 0
/** One-shot fallback children in flight, so quit can terminate them too. */
const inFlightOneShots = new Set<ChildProcess>()
/** Shutdown marker: a read rejected by it must not spawn a one-shot fallback. */
const HELPER_CLOSED = new Error('windows credential helper closed')

function stopIdleTimer(): void {
  if (idleTimer !== undefined) {
    clearTimeout(idleTimer)
    idleTimer = undefined
  }
}

function startIdleTimer(): void {
  stopIdleTimer()
  if (!generation) return
  idleTimer = setTimeout(() => {
    idleTimer = undefined
    const current = generation
    if (current && current.pending.size === 0) failGeneration(current, new Error('windows credential helper idle timeout'))
  }, WINDOWS_CREDENTIAL_IDLE_TIMEOUT_MS)
  unref(idleTimer)
}

function failGeneration(instance: HelperGeneration, error: Error): void {
  if (instance.dead) return
  instance.dead = true
  if (generation === instance) generation = undefined
  stopIdleTimer()
  for (const call of instance.pending.values()) {
    clearTimeout(call.timer)
    call.reject(error)
  }
  instance.pending.clear()
  try { instance.child.stdin?.end() } catch { /* already gone */ }
  try { instance.child.kill() } catch { /* already gone */ }
}

/** A valid Credential Manager entry: the blob is a base64 string, metadata is typed. */
function isCredentialEntry(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const entry = value as Record<string, unknown>
  return typeof entry.userName === 'string' &&
    (entry.comment === undefined || entry.comment === null || typeof entry.comment === 'string') &&
    typeof entry.persist === 'number' && Number.isInteger(entry.persist) &&
    typeof entry.blob === 'string'
}

/**
 * Every response must match its request: a missing credential is an explicit `entry: null`,
 * never a missing key, and a compare-and-write answer is a real boolean.
 */
function isWellFormed(call: PendingCall, frame: HelperFrame): boolean {
  if (typeof frame.ok !== 'boolean') return false
  if (!frame.ok) return true
  if (call.operation === 'read') {
    return Object.hasOwn(frame, 'entry') && (frame.entry === null || isCredentialEntry(frame.entry))
  }
  if (call.operation === 'compareAndWrite') return typeof frame.result === 'boolean'
  return true
}

function handleFrame(instance: HelperGeneration, line: string): void {
  if (line.length === 0) {
    failGeneration(instance, new Error('windows credential helper sent an empty frame'))
    return
  }
  let frame: HelperFrame
  try {
    const parsed: unknown = JSON.parse(line)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('frame')
    frame = parsed as HelperFrame
  } catch {
    failGeneration(instance, new Error('windows credential helper sent an unreadable frame'))
    return
  }
  if (frame.ready !== undefined) {
    // The handshake is exactly one `{"ready":true}` line, first, and it carries no request id.
    if (frame.ready !== true || instance.handshaken || frame.id !== undefined) {
      failGeneration(instance, new Error('windows credential helper sent an unexpected handshake'))
      return
    }
    instance.handshaken = true
    return
  }
  const id = typeof frame.id === 'number' && Number.isInteger(frame.id) ? frame.id : undefined
  const call = id === undefined ? undefined : instance.pending.get(id)
  if (id === undefined || !instance.handshaken || call === undefined || !isWellFormed(call, frame)) {
    failGeneration(instance, new Error('windows credential helper sent an unexpected frame'))
    return
  }
  instance.pending.delete(id)
  clearTimeout(call.timer)
  if (frame.ok === true) call.resolve(frame)
  else call.reject(new Error('windows credential operation failed'))
  if (instance.pending.size === 0) startIdleTimer()
}

function receive(instance: HelperGeneration, chunk: string): void {
  if (instance.dead) return
  instance.buffer += chunk
  let boundary = instance.buffer.indexOf('\n')
  while (!instance.dead && boundary >= 0) {
    const line = instance.buffer.slice(0, boundary).replace(/\r$/, '')
    instance.buffer = instance.buffer.slice(boundary + 1)
    handleFrame(instance, line)
    boundary = instance.buffer.indexOf('\n')
  }
  if (!instance.dead && instance.buffer.length > MAX_FRAME_CHARS) {
    // Never let a desynchronized (or hostile) helper grow an unbounded partial frame.
    failGeneration(instance, new Error('windows credential helper sent an oversized frame'))
  }
}

function startGeneration(): HelperGeneration {
  const child = spawn(
    powershellExecutable(),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedCommand(buildScript(helperBody))],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
  )
  const instance: HelperGeneration = {
    child, buffer: '', pending: new Map(), nextId: 1, handshaken: false, dead: false
  }
  generation = instance
  const fail = (): void => failGeneration(instance, new Error('windows credential helper unavailable'))
  child.on('error', fail)
  child.on('exit', fail)
  child.stdin?.on('error', fail)
  child.stdout?.on('error', fail)
  // Never surface helper stderr: it could hold credential material.
  child.stderr?.on('data', () => { /* discarded on purpose */ })
  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', (chunk: string) => receive(instance, chunk))
  return instance
}

function send(operation: HelperOperation, fields: Record<string, unknown> = {}): Promise<HelperFrame> {
  // A deliberate request reopens the transport; `readOnce` (the read-only fallback) never
  // clears shutdown, so no fallback can start across quit.
  shutdown = false
  const instance = generation ?? startGeneration()
  const id = instance.nextId++
  return new Promise<HelperFrame>((resolve, reject) => {
    const timer = setTimeout(() => {
      // A timed-out generation is suspect in both directions: destroy it, never reuse a half
      // written frame. Callers decide whether a retry is safe; writes never retry.
      failGeneration(instance, new Error('windows credential helper timed out'))
    }, WINDOWS_CREDENTIAL_REQUEST_TIMEOUT_MS)
    unref(timer)
    instance.pending.set(id, { operation, timer, resolve, reject })
    stopIdleTimer()
    const stdin = instance.child.stdin
    if (!stdin || stdin.destroyed) {
      failGeneration(instance, new Error('windows credential helper unavailable'))
      return
    }
    try {
      stdin.write(`${JSON.stringify({ id, op: operation, ...fields })}\n`, 'utf8')
    } catch {
      failGeneration(instance, new Error('windows credential helper unavailable'))
    }
  })
}

function toCredential(value: unknown): WindowsCredential {
  if (!value || typeof value !== 'object') throw new Error('无法解析 Antigravity 的 Windows 凭据')
  const entry = value as { userName?: unknown; comment?: unknown; persist?: unknown; blob?: unknown }
  if (typeof entry.blob !== 'string') throw new Error('无法解析 Antigravity 的 Windows 凭据')
  return {
    userName: typeof entry.userName === 'string' ? entry.userName : '',
    comment: typeof entry.comment === 'string' ? entry.comment : undefined,
    persist: typeof entry.persist === 'number' && Number.isFinite(entry.persist) ? entry.persist : 0,
    blob: Buffer.from(entry.blob, 'base64')
  }
}

function parseCredentialOutput(output: string): WindowsCredential {
  try {
    return toCredential(JSON.parse(output))
  } catch {
    throw new Error('无法解析 Antigravity 的 Windows 凭据')
  }
}

/** One-shot read-only fallback for a dead helper generation (SPEC 019 transport, unchanged). */
function readOnce(slot: AntigravityCredentialSlot): Promise<string> {
  // Never start a process once quit has begun, even if a request failed just before it.
  if (shutdown) return Promise.reject(HELPER_CLOSED)
  return new Promise((resolve, reject) => {
    const fail = (): void => reject(new Error('无法读取 Antigravity 的 Windows 凭据'))
    const child = execFile(
      powershellExecutable(),
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedCommand(buildScript(oneShotBody(slot)))],
      { windowsHide: true, timeout: WINDOWS_CREDENTIAL_REQUEST_TIMEOUT_MS },
      (error, stdout) => {
        inFlightOneShots.delete(child)
        if (error) fail()
        else resolve(stdout.trim())
      }
    )
    inFlightOneShots.add(child)
    child.stdin?.once('error', fail)
    child.stdin?.end()
  })
}

/** `legacy` stays on the historical frame shape so older helpers keep working. */
function slotFields(slot: AntigravityCredentialSlot): Record<string, unknown> {
  return slot === 'unified' ? { slot: 'unified' } : {}
}

export async function readAntigravityCredential(
  slot: AntigravityCredentialSlot = 'legacy'
): Promise<WindowsCredential | undefined> {
  if (process.platform !== 'win32') return undefined
  const epoch = transportEpoch
  let frame: HelperFrame
  try {
    frame = await send('read', slotFields(slot))
  } catch (error) {
    // Read-only requests may fall back to one shot, but never across a shutdown: neither when
    // quit has begun, nor for a read that began before one (a later request reopening the
    // transport must not revive this stale read).
    if (shutdown || error === HELPER_CLOSED || epoch !== transportEpoch) throw error
    const output = await readOnce(slot)
    if (!output) return undefined
    return parseCredentialOutput(output)
  }
  if (frame.entry === null) return undefined
  return toCredential(frame.entry)
}

export async function writeAntigravityCredential(
  entry: WindowsCredential, slot: AntigravityCredentialSlot = 'legacy'
): Promise<void> {
  if (process.platform !== 'win32') throw new Error('仅 Windows 支持写入 Antigravity 系统凭据')
  try {
    await send('write', {
      ...slotFields(slot),
      userName: entry.userName,
      comment: entry.comment ?? null,
      persist: entry.persist,
      blob: entry.blob.toString('base64')
    })
  } catch {
    // Never retried: the switch transaction re-reads the credential to verify the outcome.
    throw new Error('无法写入 Antigravity 的 Windows 凭据')
  }
}

/** Call under the main-process transaction lock; external writers are not locked. */
export async function compareAndWriteAntigravityCredential(
  expected: Buffer, next: Buffer, slot: AntigravityCredentialSlot = 'legacy'
): Promise<boolean> {
  if (process.platform !== 'win32') return false
  let frame: HelperFrame
  try {
    frame = await send('compareAndWrite', {
      ...slotFields(slot),
      expected: expected.toString('base64'),
      next: next.toString('base64')
    })
  } catch {
    // Never retried: a blind replay could overwrite a credential this transaction did not read.
    throw new Error('无法确认 Antigravity 的 Windows 凭据写入结果')
  }
  if (typeof frame.result !== 'boolean') throw new Error('无法确认 Antigravity 的 Windows 凭据写入结果')
  return frame.result
}

/**
 * Deletes one slot's CredMan entry. `ERROR_NOT_FOUND` is success: the transaction only needs the
 * entry gone, no matter who removed it first.
 */
export async function deleteAntigravityCredential(slot: AntigravityCredentialSlot): Promise<void> {
  if (process.platform !== 'win32') return
  try {
    await send('delete', slotFields(slot))
  } catch {
    throw new Error('无法删除 Antigravity 的 Windows 凭据')
  }
}

/** The marker file Antigravity 2.42.0 writes while it uses the `unified` slot. */
export function antigravityUnifiedSessionFlagPath(home = homedir()): string {
  return join(home, '.gemini', 'antigravity-unified-session')
}

/**
 * Presence of the marker file is the only reliable active-slot signal: a missing file is the
 * legacy slot, anything else (a permission error, a junction) must surface to the caller.
 */
export async function detectActiveAntigravitySlot(
  flagPath = antigravityUnifiedSessionFlagPath()
): Promise<AntigravityCredentialSlot> {
  try {
    await lstat(flagPath)
    return 'unified'
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'legacy'
    throw error
  }
}

/** Reads whichever slot the marker file currently selects, and reports which one it was. */
export async function readActiveAntigravityCredential(
  flagPath = antigravityUnifiedSessionFlagPath()
): Promise<(WindowsCredential & { slot: AntigravityCredentialSlot }) | undefined> {
  const slot = await detectActiveAntigravitySlot(flagPath)
  const entry = await readAntigravityCredential(slot)
  if (entry) return { ...entry, slot }
  if (slot !== 'legacy') return undefined
  const unifiedEntry = await readAntigravityCredential('unified')
  return unifiedEntry ? { ...unifiedEntry, slot: 'unified' } : undefined
}

/**
 * Shut down the persistent helper (`app.on('before-quit')` / `'will-quit'`). Killing is
 * synchronous on Windows; the promise settles when the child reports exit (or after a short
 * grace period) so a quit handler may await it without being held up.
 */
export function closeWindowsCredentialHelper(): Promise<void> {
  stopIdleTimer()
  shutdown = true
  transportEpoch += 1
  const instance = generation
  generation = undefined
  // An in-flight one-shot read is a child process too: quit must not leave it behind.
  for (const child of inFlightOneShots) {
    try { child.kill() } catch { /* already gone */ }
  }
  inFlightOneShots.clear()
  if (!instance) return Promise.resolve()
  const exited = new Promise<void>(resolve => {
    if (instance.child.exitCode !== null) {
      resolve()
      return
    }
    let timer: Timer | undefined
    const done = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      resolve()
    }
    timer = setTimeout(done, HELPER_CLOSE_GRACE_MS)
    unref(timer)
    instance.child.once('exit', done)
    instance.child.once('error', done)
  })
  failGeneration(instance, HELPER_CLOSED)
  return exited
}

export interface AntigravityCredentialReadOptions {
  /**
   * One refresh cycle's shared scope: every discovery pass in that cycle reuses the first
   * snapshot instead of reading the credential again (`CredReadW` on the warm helper).
   */
  scope?: object
  /** Bypass both scope reuse and in-flight coalescing; always read the live credential. */
  fresh?: boolean
}

/** The only invariant callers need: a credential carries a raw blob. */
export interface AntigravityCredentialBlob {
  blob: Buffer
}

export interface AntigravityCredentialSource<T extends AntigravityCredentialBlob = WindowsCredential> {
  read(options?: AntigravityCredentialReadOptions): Promise<T | undefined>
}

/**
 * Read policy for the active Antigravity credential (SPEC 019 §2.2.2).
 *
 * - Concurrent discovery passes share one in-flight read.
 * - A refresh cycle passes the same `scope` object to its first probe pass and its identity
 *   reconciliation pass, so the second pass reuses the snapshot (no long-lived plaintext cache).
 * - `fresh` (account switch) never joins either layer and always reads the live Windows
 *   credential.
 *
 * The exported `readAntigravityCredential` stays a plain direct read, so switch rollback/verify
 * paths cannot accidentally reuse another caller's snapshot.
 */
export function createAntigravityCredentialSource<T extends AntigravityCredentialBlob = WindowsCredential>(
  read: () => Promise<T | undefined> = readAntigravityCredential as unknown as () => Promise<T | undefined>
): AntigravityCredentialSource<T> {
  const snapshots = new WeakMap<object, Promise<T | undefined>>()
  let pending: Promise<T | undefined> | undefined

  function coalesced(): Promise<T | undefined> {
    if (pending) return pending
    const job = read()
    pending = job
    const settle = (): void => { if (pending === job) pending = undefined }
    void job.then(settle, settle)
    return job
  }

  return {
    async read(options = {}) {
      if (options.fresh) {
        const job = read()
        if (options.scope) snapshots.set(options.scope, job)
        return job
      }
      if (options.scope) {
        const saved = snapshots.get(options.scope)
        if (saved) return saved
        const job = coalesced()
        snapshots.set(options.scope, job)
        return job
      }
      return coalesced()
    }
  }
}
