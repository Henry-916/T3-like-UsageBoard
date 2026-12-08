import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import type { BigIntStats } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import type { JsonlCheckpoint } from "./readerContract";

/** Bump when the byte-offset checkpoint contract changes; old checkpoints then force a full read. */
export const JSONL_CHECKPOINT_VERSION = 1;

/** Bytes hashed immediately before the committed boundary, to prove the prefix did not change. */
const TAIL_BYTES = 64;
/** Read window: a line is decoded only once its terminating LF is in hand. */
const CHUNK_BYTES = 256 * 1024;

export interface JsonlReadResult {
  /** `replace`: read the whole file (checkpoint unusable or missing). */
  mode: "replace" | "append";
  checkpoint: JsonlCheckpoint;
}

export interface JsonlIncrementalReadOptions {
  visit: (value: unknown) => void;
  /** The unterminated final line is provisional: the next read starts from the last LF and re-reads it. */
  visitProvisional?: (value: unknown) => void;
  /**
   * Discard everything `visit` delivered so far, used when an append is aborted
   * and the whole file is reread. Required so a short read never leaves partial
   * rows behind in the caller's accumulator.
   */
  reset: () => void;
}

const EMPTY_TAIL_HASH = createHash("sha256").digest("hex");
const decoder = new TextDecoder("utf-8");

function fileIdentity(info: BigIntStats): string {
  // A zero device or inode means the platform could not identify the file (or
  // the filesystem does not expose one); never resume from such a checkpoint.
  return info.dev === 0n || info.ino === 0n ? "" : `${info.dev}:${info.ino}`;
}

async function hashRange(handle: FileHandle, start: number, end: number): Promise<string> {
  const hash = createHash("sha256");
  let position = start;
  while (position < end) {
    const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, end - position));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) break;
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  return hash.digest("hex");
}

async function hashTail(handle: FileHandle, byteOffset: number): Promise<string> {
  const length = Math.min(TAIL_BYTES, byteOffset);
  if (length === 0) return EMPTY_TAIL_HASH;
  return hashRange(handle, byteOffset - length, byteOffset);
}

/**
 * A continuation is trusted only for the same file that grew. `byteOffset`
 * always sits on an LF, so the bytes it covers were committed previously and the
 * 64 bytes just before it must still hash the same. Anything else rereads whole.
 */
async function trustedAppend(
  handle: FileHandle,
  checkpoint: JsonlCheckpoint,
  identity: string,
  size: number,
): Promise<boolean> {
  return checkpoint.version === JSONL_CHECKPOINT_VERSION &&
    identity !== "" &&
    checkpoint.identity === identity &&
    Number.isSafeInteger(size) &&
    Number.isSafeInteger(checkpoint.byteOffset) &&
    Number.isSafeInteger(checkpoint.size) &&
    checkpoint.byteOffset >= 0 &&
    checkpoint.size >= 0 &&
    checkpoint.byteOffset <= checkpoint.size &&
    // SPEC requires strictly growing. A same-size rewrite is never a resume,
    // even when the last committed 64 bytes happen to still hash the same.
    size > checkpoint.size &&
    (await hashTail(handle, checkpoint.byteOffset)) === checkpoint.tailHash;
}

/** Strip a CRLF's CR and a leading BOM, then parse; damaged lines are not read failures. */
function parseLine(bytes: Buffer): unknown {
  let end = bytes.length;
  if (end > 0 && bytes[end - 1] === 0x0d) end--;
  const text = decoder.decode(bytes.subarray(0, end)).replace(/^\uFEFF/, "");
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

interface PumpResult {
  /** Absolute offset just past the last committed LF. */
  committedEnd: number;
  /** Whether every byte up to the fixed EOF was read. */
  complete: boolean;
  /** Bytes after the last LF; the replaceable provisional line. */
  tail: Buffer | undefined;
}

/**
 * Stream `[start, end)` through a byte-level line splitter. Splitting on the LF
 * byte is UTF-8 safe: continuation bytes are always >= 0x80, never 0x0A.
 */
async function pump(
  handle: FileHandle,
  start: number,
  end: number,
  visit: (value: unknown) => void,
): Promise<PumpResult> {
  let fragments: Buffer[] = [];
  let committedEnd = start;
  let position = start;
  while (position < end) {
    const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, end - position));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) break;
    const chunk = buffer.subarray(0, bytesRead);
    let from = 0;
    for (;;) {
      const lf = chunk.indexOf(0x0a, from);
      if (lf < 0) break;
      fragments.push(chunk.subarray(from, lf));
      const line = fragments.length === 1 ? fragments[0]! : Buffer.concat(fragments);
      fragments = [];
      const value = parseLine(line);
      if (value !== undefined) visit(value);
      committedEnd = position + lf + 1;
      from = lf + 1;
    }
    if (from < bytesRead) fragments.push(chunk.subarray(from));
    position += bytesRead;
  }
  return {
    committedEnd,
    complete: position >= end,
    tail: fragments.length === 0 ? undefined : Buffer.concat(fragments),
  };
}

async function checkpointFor(
  handle: FileHandle,
  committedEnd: number,
  size: number,
  identity: string,
): Promise<JsonlCheckpoint> {
  return {
    version: JSONL_CHECKPOINT_VERSION,
    byteOffset: committedEnd,
    size,
    identity,
    tailHash: await hashTail(handle, committedEnd),
  };
}

async function readJsonlFromBytes(
  filePath: string,
  checkpoint: JsonlCheckpoint | undefined,
  options: JsonlIncrementalReadOptions,
): Promise<JsonlReadResult> {
  const handle = await open(filePath, "r");
  try {
    const first = await handle.stat({ bigint: true });
    const size = Number(first.size);
    const identity = fileIdentity(first);
    if (checkpoint && (await trustedAppend(handle, checkpoint, identity, size))) {
      const delta = await pump(handle, checkpoint.byteOffset, size, options.visit);
      if (delta.complete) {
        const tail = delta.tail === undefined ? undefined : parseLine(delta.tail);
        if (tail !== undefined) options.visitProvisional?.(tail);
        return { mode: "append", checkpoint: await checkpointFor(handle, delta.committedEnd, size, identity) };
      }
      // A truncation/rewrite raced the append: discard the partial rows and reread.
      options.reset();
    }
    // Fixed EOF comes from the reopened stat: a concurrent append stays for next time.
    const current = await handle.stat({ bigint: true });
    const fullSize = Number(current.size);
    const full = await pump(handle, 0, fullSize, options.visit);
    if (!full.complete) {
      // The file shrank or was replaced mid-read. Never commit a partial view as
      // the whole file: the caller keeps its previous data and retries next scan.
      throw new Error("JSONL file changed while it was being read");
    }
    const tail = full.tail === undefined ? undefined : parseLine(full.tail);
    if (tail !== undefined) options.visitProvisional?.(tail);
    return {
      mode: "replace",
      checkpoint: await checkpointFor(handle, full.committedEnd, fullSize, fileIdentity(current)),
    };
  } finally {
    await handle.close();
  }
}

/**
 * Streaming full read, kept for the providers that do not need byte offsets
 * (Codex). The unterminated last line is visited too, matching the legacy
 * contract; a damaged or partial final line is simply not a read failure.
 */
export async function readJsonl(filePath: string, visit: (value: unknown) => void): Promise<void> {
  let tail = "";
  function parse(line: string) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      // A damaged line (including a partially written final line) is not a read failure.
      return;
    }
    visit(value);
  }

  for await (const chunk of createReadStream(filePath, { encoding: "utf8" })) {
    const lines = (tail + chunk).split("\n");
    tail = lines.pop()!;
    for (const line of lines) parse(line.replace(/^\uFEFF/, ""));
  }
  if (tail.length) parse(tail.replace(/^\uFEFF/, ""));
}

/**
 * Byte-offset continuation used by Claude. Resume only when the same file grew
 * and the bytes before the committed boundary still hash the same; otherwise
 * reread the whole file. A file that changes mid-read throws instead of
 * returning a partial whole-file result.
 */
export async function readJsonlIncremental(
  filePath: string,
  checkpoint: JsonlCheckpoint | undefined,
  options: JsonlIncrementalReadOptions,
): Promise<JsonlReadResult> {
  return readJsonlFromBytes(filePath, checkpoint, options);
}

export function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
