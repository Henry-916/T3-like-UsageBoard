import type { UsageRecord } from '../../shared/types'

/**
 * The OpenCode SQLite cache contract version. Bump when a reader result can no
 * longer be combined with entries written by an older reader. A cached entry
 * with a missing or different version is read once more, even when the file
 * fingerprint is unchanged, and is never unioned with the fresh result.
 */
export const OPENCODE_READER_VERSION = 2

/** A whole-database pass, or a pass proven safe to append to the cached rows. */
export interface OpenCodeIncrementalRead {
  mode: 'replace' | 'delta'
  records: UsageRecord[]
  cursors: Record<string, number>
  readerVersion: number
}

/**
 * The continuation point of one JSONL file. `byteOffset` always sits on a LF
 * boundary, so `provisional` (the unterminated tail) is re-read rather than
 * committed. `tailHash` guards the bytes just before the offset.
 */
export interface JsonlCheckpoint {
  version: number
  byteOffset: number
  size: number
  identity: string
  tailHash: string
}

export interface ClaudeIncrementalRead {
  /** `append` only when same-file growth and a matching tail were verified. */
  mode: 'replace' | 'append'
  /** Records from the committed region only (through the last LF). */
  records: UsageRecord[]
  checkpoint?: JsonlCheckpoint
  /** Records parsed from the unterminated last line; replaceable, never committed. */
  provisional: UsageRecord[]
}
