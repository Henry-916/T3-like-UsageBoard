import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, test } from 'vitest'
import {
  readOpenCodeDatabaseIncremental,
  readOpenCodeDatabaseWindow,
} from '../src/main/usage/readers/opencode'

let dir: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'usage-opencode-window-')) })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

const tokens = { input: 11, output: 4, reasoning: 3, cache: { read: 7, write: 2 } }

function messageData(timestampMs: number, input = 11): string {
  return JSON.stringify({
    role: 'assistant',
    model: { modelID: 'test', providerID: 'CPA' },
    cost: 0.1,
    tokens: { ...tokens, input },
    time: { created: timestampMs },
  })
}

/**
 * Real SQLite fixture with the live schema shape: message/session_message ids
 * are primary keys, session_message has the unique (session, seq) index the
 * fork lookup relies on, and both tables have a time_created index.
 */
function createDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path)
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE message(
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER, data TEXT NOT NULL
    );
    CREATE INDEX message_time_created_idx ON message(time_created);
    CREATE TABLE session_message(
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
      seq INTEGER NOT NULL, time_created INTEGER, data TEXT NOT NULL
    );
    CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message(session_id, seq);
    CREATE INDEX session_message_time_created_idx ON session_message(time_created);
    CREATE TABLE session_v2(
      id TEXT PRIMARY KEY, fork_session_id TEXT, time_created INTEGER, fork_boundary TEXT
    );
  `)
  return db
}

function insertMessage(db: DatabaseSync, id: string, session: string, timeCreated: number | null, timestamp: number): void {
  db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(id, session, timeCreated, messageData(timestamp))
}

function insertSessionMessage(
  db: DatabaseSync, id: string, session: string, seq: number,
  timeCreated: number | null, timestamp: number, type = 'assistant',
): void {
  db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, session, type, seq, timeCreated, messageData(timestamp))
}

function insertFork(
  db: DatabaseSync, id: string, parent: string, created: number, boundaryMessageId: string,
  boundaryType: 'through' | 'before' = 'through',
): void {
  db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?)').run(
    id, parent, created, JSON.stringify({ type: boundaryType, messageID: boundaryMessageId }),
  )
}

/** Narrow output must equal the full retention read filtered by the window start. */
async function expectParity(path: string, windowStartMs: number, cutoffMs: number) {
  const full = await readOpenCodeDatabaseIncremental(path, cutoffMs)
  const expected = full.records.filter((record) => record.timestampMs >= windowStartMs)
  const narrow = await readOpenCodeDatabaseWindow(path, windowStartMs, cutoffMs)
  expect(narrow.records).toEqual(expected)
  expect(narrow.cursors).toEqual(full.cursors)
  expect(narrow.readerVersion).toBe(full.readerVersion)
  return { full, expected, narrow }
}
/** A fallback returns the whole retention read and marks it complete. */
async function expectFullFallback(path: string, windowStartMs: number, cutoffMs: number) {
  const full = await readOpenCodeDatabaseIncremental(path, cutoffMs)
  const narrow = await readOpenCodeDatabaseWindow(path, windowStartMs, cutoffMs)
  expect(narrow.complete).toBe(true)
  expect(narrow.records).toEqual(full.records)
  expect(narrow.cursors).toEqual(full.cursors)
  return { full, narrow }
}

test('reports the full read as complete and the narrow read as incomplete', async () => {
  const path = join(dir, 'opencode.db')
  const db = createDatabase(path)
  try {
    insertMessage(db, 'old', 'session', 2000, 2000)
    insertMessage(db, 'fresh', 'session', 9000, 9000)
  } finally {
    db.close()
  }
  const full = await readOpenCodeDatabaseIncremental(path, 1000)
  expect(full.complete).toBe(true)
  const narrow = await readOpenCodeDatabaseWindow(path, 8000, 1000)
  expect(narrow.complete).toBe(false)
  expect(narrow.records.map((record) => record.dedupeKey)).toEqual(['opencode:fresh'])
});

test('matches the full read at an exact window boundary including NULL time_created rows', async () => {
  const path = join(dir, 'boundary.db')
  const db = createDatabase(path)
  try {
    insertMessage(db, 'below-retention', 'session', 500, 500)
    insertMessage(db, 'before-window', 'session', 7999, 7999)
    insertMessage(db, 'at-window', 'session', 8000, 8000)
    insertMessage(db, 'after-window', 'session', 9000, 9000)
    // NULL time_created: the JSON time decides whether the row is retained/in-window.
    insertMessage(db, 'null-in', 'session', null, 8100)
    insertMessage(db, 'null-out', 'session', null, 7000)
    insertMessage(db, 'null-old', 'session', null, 400)
  } finally {
    db.close()
  }
  const { expected, narrow } = await expectParity(path, 8000, 1000)
  expect(narrow.complete).toBe(false)
  expect(expected.map((record) => record.dedupeKey))
    .toEqual(['opencode:at-window', 'opencode:after-window', 'opencode:null-in'])
});

test('applies message > session_message id precedence inside and outside retention', async () => {
  const path = join(dir, 'cross-table.db')
  const db = createDatabase(path)
  try {
    // Shared id, message row retained but outside the window: the full read keeps
    // the message copy (then filters it) and drops the session copy.
    insertMessage(db, 'shared-retained', 'root', 2000, 2000)
    insertSessionMessage(db, 'shared-retained', 'session', 1, 9000, 9000)
    // Shared id, message row outside retention: the session copy survives.
    insertMessage(db, 'shared-expired', 'root', 500, 500)
    insertSessionMessage(db, 'shared-expired', 'session', 2, 9100, 9100)
    // Shared id, both inside the window: the message row wins.
    insertMessage(db, 'shared-window', 'root', 9500, 9500)
    insertSessionMessage(db, 'shared-window', 'session', 3, 9600, 9600)
  } finally {
    db.close()
  }
  const { expected, narrow } = await expectParity(path, 8000, 1000)
  expect(narrow.complete).toBe(false)
  expect(expected.map((record) => record.dedupeKey))
    .toEqual(['opencode:shared-window', 'opencode:shared-expired'])
});
test('suppresses a fork copy when its original row is retained outside the window', async () => {
  const path = join(dir, 'fork-retained.db')
  const db = createDatabase(path)
  try {
    insertMessage(db, 'unrelated', 'root', 500, 500)
    insertSessionMessage(db, 'origin', 'root', 1, 2000, 2000)
    insertFork(db, 'fork', 'root', 12_000, 'origin')
    insertSessionMessage(db, 'copy', 'fork', 1, 9000, 9000)
  } finally {
    db.close()
  }
  const { expected, narrow } = await expectParity(path, 8000, 1000)
  expect(narrow.complete).toBe(false)
  expect(expected).toEqual([])
});

test('keeps a fork copy when its original row is outside the retention window', async () => {
  const path = join(dir, 'fork-expired.db')
  const db = createDatabase(path)
  try {
    insertSessionMessage(db, 'origin', 'root', 1, 500, 500)
    insertFork(db, 'fork', 'root', 12_000, 'origin')
    insertSessionMessage(db, 'copy', 'fork', 1, 9000, 9000)
  } finally {
    db.close()
  }
  const { expected, narrow } = await expectParity(path, 8000, 1000)
  expect(narrow.complete).toBe(false)
  expect(expected.map((record) => record.dedupeKey)).toEqual(['opencode:copy'])
});

test('keeps the fork copy when a message row owns the original id', async () => {
  const path = join(dir, 'fork-message-precedence.db')
  const db = createDatabase(path)
  try {
    // The message row wins the shared id, so the origin session row never claims
    // the original key and cannot evict the copy that forked from it.
    insertMessage(db, 'origin', 'root', 2000, 2000)
    insertSessionMessage(db, 'origin', 'root', 1, 2000, 2000)
    insertFork(db, 'fork', 'root', 12_000, 'origin')
    insertSessionMessage(db, 'copy', 'fork', 1, 9000, 9000)
  } finally {
    db.close()
  }
  const { expected, narrow } = await expectParity(path, 8000, 1000)
  expect(narrow.complete).toBe(false)
  expect(expected.map((record) => record.dedupeKey)).toEqual(['opencode:copy'])
});
test('keeps a copy whose origin row resolves past the fork to a grandparent', async () => {
  const path = join(dir, 'fork-grandparent.db')
  const db = createDatabase(path)
  try {
    // Rowid order: grandparent row, parent row, copy row.
    insertSessionMessage(db, 'grandparent-origin', 'grandparent', 1, 2000, 2000)
    insertSessionMessage(db, 'parent-origin', 'parent', 1, 3000, 3000)
    insertSessionMessage(db, 'copy', 'copy', 1, 9000, 9000)
    // `parent` is a fork of `grandparent` created at 5_000: the parent origin row
    // (3_000) still resolves up to the grandparent key, while the copy (9_000)
    // stops at `parent` and legitimately owns `parent:1`.
    insertFork(db, 'parent', 'grandparent', 5_000, 'grandparent-origin')
    insertFork(db, 'copy', 'parent', 13_000, 'parent-origin')
  } finally {
    db.close()
  }
  const { expected, narrow } = await expectParity(path, 8000, 1000)
  // The window proves this one-hop shape itself, so no full-read fallback.
  expect(narrow.complete).toBe(false)
  expect(expected.map((record) => record.dedupeKey)).toEqual(['opencode:copy'])
  expect(narrow.records.map((record) => record.dedupeKey)).toEqual(['opencode:copy'])
})

test('falls back to the full read for a multi-hop fork chain', async () => {
  const path = join(dir, 'fork-multi-hop.db')
  const db = createDatabase(path)
  try {
    insertSessionMessage(db, 'origin', 'root', 1, 2000, 2000)
    insertFork(db, 'fork-a', 'root', 12_000, 'origin')
    insertSessionMessage(db, 'copy-a', 'fork-a', 1, 9000, 9000)
    insertFork(db, 'fork-b', 'fork-a', 13_000, 'copy-a')
    insertSessionMessage(db, 'copy-b', 'fork-b', 1, 10_000, 10_000)
  } finally {
    db.close()
  }
  const { narrow } = await expectFullFallback(path, 8000, 1000)
  // The window cannot prove the two-hop resolution, so it reports a full pass.
  expect(narrow.records.map((record) => record.dedupeKey)).toEqual(['opencode:origin'])
});

test('falls back when a copy precedes its origin row', async () => {
  const path = join(dir, 'fork-copy-first.db')
  const db = createDatabase(path)
  try {
    // The copy has the lower rowid, so the full read keeps it and suppresses the
    // later origin; that ordering is not provable from the window candidate set.
    insertSessionMessage(db, 'copy', 'fork', 1, 9000, 9000)
    insertSessionMessage(db, 'origin', 'root', 1, 2000, 2000)
    insertFork(db, 'fork', 'root', 12_000, 'origin')
  } finally {
    db.close()
  }
  const { narrow } = await expectFullFallback(path, 8000, 1000)
  expect(narrow.records.map((record) => record.dedupeKey)).toEqual(['opencode:copy'])
});

test('falls back to the full read for a schema without time_created', async () => {
  const path = join(dir, 'legacy.db')
  const db = new DatabaseSync(path)
  try {
    db.exec('CREATE TABLE message(id TEXT, session_id TEXT, data TEXT)')
    db.prepare('INSERT INTO message VALUES (?, ?, ?)').run('old', 'session', messageData(2000))
    db.prepare('INSERT INTO message VALUES (?, ?, ?)').run('fresh', 'session', messageData(9000))
  } finally {
    db.close()
  }
  const { narrow } = await expectFullFallback(path, 8000, 1000)
  expect(narrow.records.map((record) => record.dedupeKey)).toEqual([
    'opencode:old', 'opencode:fresh',
  ])
});

test('matches the full read for a session_message-only database', async () => {
  const path = join(dir, 'v2-only.db')
  const db = new DatabaseSync(path)
  try {
    db.exec(`
      CREATE TABLE session_message(
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
        seq INTEGER NOT NULL, time_created INTEGER, data TEXT NOT NULL
      );
      CREATE INDEX session_message_time_created_idx ON session_message(time_created);
    `)
    const insert = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)')
    insert.run('old', 'session', 'assistant', 1, 7000, messageData(7000))
    insert.run('compaction', 'session', 'compaction', 2, 9000, messageData(9000))
    insert.run('null-in', 'session', 'assistant', 3, null, messageData(8500))
    insert.run('null-old', 'session', 'assistant', 4, null, messageData(500))
  } finally {
    db.close()
  }
  const { expected, narrow } = await expectParity(path, 8000, 1000)
  expect(narrow.complete).toBe(false)
  expect(expected.map((record) => record.dedupeKey))
    .toEqual(['opencode:compaction', 'opencode:null-in'])
});

test('ignores non-assistant rows that share an id or seq with assistant rows', async () => {
  const path = join(dir, 'roles.db')
  const db = new DatabaseSync(path)
  const dataWithRole = (role: string, timestampMs: number) => JSON.stringify({
    role,
    model: { modelID: 'test', providerID: 'CPA' },
    cost: 0.1,
    tokens: { ...tokens },
    time: { created: timestampMs },
  })
  try {
    // No unique (session, seq) index: a prompt row and an assistant row can share
    // one lineage slot, which is exactly what the role filter must disambiguate.
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE message(
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER, data TEXT NOT NULL
      );
      CREATE INDEX message_time_created_idx ON message(time_created);
      CREATE TABLE session_message(
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
        seq INTEGER NOT NULL, time_created INTEGER, data TEXT NOT NULL
      );
      CREATE INDEX session_message_time_created_idx ON session_message(time_created);
      CREATE TABLE session_v2(
        id TEXT PRIMARY KEY, fork_session_id TEXT, time_created INTEGER, fork_boundary TEXT
      );
    `)
    const insertMessageRow = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)')
    const insertSessionRow = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)')
    // Same id in both tables, but the `message` row is a user prompt.
    insertMessageRow.run('prompt', 'root', 9000, dataWithRole('user', 9000))
    insertSessionRow.run('prompt', 'session', 'assistant', 1, 9000, dataWithRole('assistant', 9000))
    // The same seq holds a user row before the assistant origin row it copied.
    insertSessionRow.run('origin-user', 'root2', 'assistant', 5, 2000, dataWithRole('user', 2000))
    insertSessionRow.run('origin', 'root2', 'assistant', 5, 2000, dataWithRole('assistant', 2000))
    insertFork(db, 'fork2', 'root2', 12_000, 'origin')
    insertSessionRow.run('copy', 'fork2', 'assistant', 5, 9000, dataWithRole('assistant', 9000))
  } finally {
    db.close()
  }
  const { full, expected, narrow } = await expectParity(path, 8000, 1000)
  expect(narrow.complete).toBe(false)
  // The legal assistant row survives its same-id prompt row, while the fork copy
  // stays suppressed by the retained origin it was copied from.
  expect(expected.map((record) => record.dedupeKey)).toEqual(['opencode:prompt'])
  // The full read sees the same rows: the user prompt rows are invisible to both.
  expect(full.records.map((record) => record.dedupeKey)).toEqual(['opencode:prompt', 'opencode:origin'])
});

test('matches the full read when every message row is older than retention', async () => {
  const path = join(dir, 'expired-message.db')
  const db = createDatabase(path)
  try {
    // No retained message row owns these ids, so their retained session copies
    // must survive in the narrow read exactly as in the full read.
    insertMessage(db, 'shared-expired', 'root', 500, 500)
    insertMessage(db, 'undated-expired', 'root', null, 400)
    insertSessionMessage(db, 'shared-expired', 'session', 1, 9000, 9000)
    insertSessionMessage(db, 'undated-expired', 'session', 2, 9100, 9100)
  } finally {
    db.close()
  }
  const { expected, narrow } = await expectParity(path, 8000, 1000)
  expect(narrow.complete).toBe(false)
  expect(expected.map((record) => record.dedupeKey))
    .toEqual(['opencode:shared-expired', 'opencode:undated-expired'])
  // Parity above already proves the empty retained-id set skipped the lookups.
  expect(narrow.records.map((record) => record.dedupeKey)).toEqual(expected.map((record) => record.dedupeKey))
})

test('matches the full read for undated and non-assistant message rows sharing an id', async () => {
  const path = join(dir, 'undated-message.db')
  const db = createDatabase(path)
  const dataWithRole = (role: string, timestampMs: number) => JSON.stringify({
    role,
    model: { modelID: 'test', providerID: 'CPA' },
    cost: 0.1,
    tokens: { ...tokens },
    time: { created: timestampMs },
  })
  try {
    // time_created IS NULL but the JSON time is inside retention: the message
    // row still claims its id and suppresses the in-window session copy.
    db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)')
      .run('undated-claimed', 'root', null, messageData(7000))
    insertSessionMessage(db, 'undated-claimed', 'session', 1, 9000, 9000)
    // A non-assistant message row never claims its id, so the assistant copy wins.
    db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)')
      .run('prompt', 'root', 9600, dataWithRole('user', 9600))
    insertSessionMessage(db, 'prompt', 'session', 2, 9600, 9600)
    insertSessionMessage(db, 'fresh', 'session', 3, 9700, 9700)
  } finally {
    db.close()
  }
  const { expected, narrow } = await expectParity(path, 8000, 1000)
  expect(narrow.complete).toBe(false)
  expect(expected.map((record) => record.dedupeKey)).toEqual(['opencode:prompt', 'opencode:fresh'])
})

test('matches the full read on DST-shifted day boundaries and hour anchors', async () => {
  const path = join(dir, 'dst.db')
  const db = createDatabase(path)
  // Europe/Berlin springs forward at 01:00Z on 2026-03-29 (03:00 local).
  const windowStart = Date.parse('2026-03-29T01:00:00Z')
  try {
    insertMessage(db, 'hour-before', 'session', windowStart - 1, windowStart - 1)
    insertMessage(db, 'hour-edge', 'session', windowStart, windowStart)
    insertMessage(db, 'hour-after', 'session', windowStart + 1, windowStart + 1)
    insertMessage(db, 'null-hour-before', 'session', null, windowStart - 1)
    insertMessage(db, 'null-hour-edge', 'session', null, windowStart)
  } finally {
    db.close()
  }
  const { expected, narrow } = await expectParity(path, windowStart, 1000)
  expect(narrow.complete).toBe(false)
  expect(expected.map((record) => record.dedupeKey)).toEqual([
    'opencode:hour-edge', 'opencode:hour-after', 'opencode:null-hour-edge',
  ])
});
