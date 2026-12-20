// Adapted from T3 Code (MIT), Copyright (c) 2026 T3 Tools Inc.
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { StatementSync } from "node:sqlite";
import { qualifyModelId } from "../../../shared/modelNormalize";
import { tokenCount, totalTokens, type UsageRecord } from "../../../shared/types";
import {
  OPENCODE_READER_VERSION,
  type OpenCodeIncrementalRead as OpenCodeReaderResult,
} from "../readerContract";

type Row = Record<string, unknown>;

/**
 * A full 92-day pass (`complete: true`) or the narrow-window read
 * (`complete: false`). Optional so an injected/legacy reader keeps compiling;
 * the real reader always sets it.
 */
export interface OpenCodeIncrementalRead extends OpenCodeReaderResult {
  complete?: boolean;
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

const text = (value: unknown) => typeof value === "string" ? value : "";
const OPENCODE_GATEWAYS = new Set(["opencode", "opencode-go"]);
const MESSAGE_PAGE_SIZE = 64;
const DEDUPE_PREFIX = "opencode:";
/** Parameter cap for a batched `id IN (...)` point lookup. */
const ID_LOOKUP_BATCH = 300;
/** A fork graph larger than this cannot be resolved safely inside a narrow read. */
const FORK_TREE_LIMIT = 512;
/** Message tables a cursor can exist for. */
const MESSAGE_TABLES = ["message", "session_message"] as const;
type MessageTable = (typeof MESSAGE_TABLES)[number];

/**
 * Project just usage fields: raw messages can be hundreds of MB. Shared by the
 * full scan, the narrow scan and every point lookup so their parse inputs match.
 */
const PROJECTION = `json_object(
  'tokens', data -> '$.tokens', 'cost', data -> '$.cost',
  'model', data -> '$.model', 'modelID', data -> '$.modelID',
  'providerID', data -> '$.providerID', 'time', data -> '$.time',
  'id', data -> '$.id', 'sessionID', data -> '$.sessionID'
) AS data`;

/**
 * The role filter the full scan applies in `projectPage`. Every point lookup a
 * narrow read performs must use the same predicate, or a non-assistant row can
 * claim an id / origin key the full read would never occupy.
 */
const ASSISTANT_ROLE_SQL = `CASE WHEN typeof(data) = 'text' AND json_valid(data)
        THEN json_type(data, '$.role') IS NULL OR data ->> '$.role' = 'assistant' END`;

function parseOpenCodeMessage(
  source: string,
  fallback: { id?: string; sessionId?: string; timestampMs?: number },
): UsageRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    return null;
  }
  const message = object(parsed);
  if (message.role !== undefined && message.role !== "assistant") return null;
  const usage = object(message.tokens);
  const cache = object(usage.cache);
  const modelReference = object(message.model);
  const rawModel = (text(modelReference.id) || text(modelReference.modelID) || text(message.modelID)).trim();
  const providerId = (text(modelReference.providerID) || text(message.providerID)).trim().toLowerCase();
  const timestampMs = object(message.time).created ?? fallback.timestampMs;
  if (!rawModel || typeof timestampMs !== "number" || !Number.isFinite(timestampMs)) return null;
  const reasoningTokens = tokenCount(usage.reasoning);
  const totals = {
    uncachedInputTokens: tokenCount(usage.input),
    cachedInputTokens: tokenCount(cache.read),
    cacheCreationTokens: tokenCount(cache.write),
    outputTokens: tokenCount(usage.output) + reasoningTokens,
    reasoningTokens,
  };
  if (totalTokens(totals) === 0) return null;
  const id = fallback.id || text(message.id);
  const cost = message.cost;
  const model = qualifyModelId(providerId, rawModel);
  const bareModel = providerId ? model.slice(providerId.length + 1) : model;
  const free = OPENCODE_GATEWAYS.has(providerId) && bareModel.endsWith("-free");
  return {
    provider: "opencode",
    timestampMs,
    model,
    sessionId: fallback.sessionId || text(message.sessionID),
    totals,
    // Zero is only authoritative for OpenCode's own free gateway models.
    reportedCostUsd:
      typeof cost === "number" && Number.isFinite(cost) && (cost > 0 || (free && cost === 0))
        ? cost
        : null,
    speed: "standard",
    dedupeKey: id ? `${DEDUPE_PREFIX}${id}` : null,
  };
}

export async function readOpenCodeJson(filePath: string): Promise<UsageRecord[]> {
  const record = parseOpenCodeMessage(await readFile(filePath, "utf8"), {
    id: basename(filePath, ".json"),
  });
  return record === null ? [] : [record];
}

export type OpenCodeCursors = Record<string, number>

interface Fork {
  parent: string;
  lastCopiedSeq: number;
  created: number;
}

interface OriginalResolution {
  /** Session at the root of the fork chain the row was copied from. */
  session: string;
  key: string;
  hops: number;
}

interface Snapshot {
  db: DatabaseSync;
  tables: Set<string>;
  columnsOf: (table: MessageTable | "session_v2") => Set<string>;
  /** One reusable full-page projection statement per table (connection-scoped). */
  pageStatements: Map<MessageTable, StatementSync>;
  forks: Map<string, Fork>;
  /** Reverse fork edges, used to bound the sessions that can hold a copy. */
  children: Map<string, string[]>;
  resolveOriginal: (sessionId: string, seq: number, created: number) => OriginalResolution;
}

/**
 * One read-only transaction covers schema, fork metadata and projected data.
 * `busy_timeout` keeps a busy live database from failing the read outright.
 */
function createSnapshot(db: DatabaseSync): Snapshot {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => String(r.name)));
  const columnCache = new Map<string, Set<string>>();
  const columnsOf = (table: MessageTable | "session_v2"): Set<string> => {
    let columns = columnCache.get(table);
    if (!columns) {
      columns = new Set<string>(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => String(r.name)));
      columnCache.set(table, columns);
    }
    return columns;
  };
  const forks = new Map<string, Fork>();
  if (
    tables.has("session_v2") && tables.has("session_message") &&
    columnsOf("session_message").has("seq") && columnsOf("session_v2").has("fork_boundary")
  ) {
    // Resolve copied fork messages to their original (session, seq).
    const rows = db.prepare(`
      SELECT fork.id, fork.fork_session_id AS parent, fork.time_created AS created,
        (SELECT MAX(copied.seq) FROM session_message AS copied
         WHERE copied.session_id = fork.fork_session_id
           AND CASE json_extract(fork.fork_boundary, '$.type')
             WHEN 'through' THEN copied.seq <= boundary.seq
             WHEN 'before' THEN copied.seq < boundary.seq
           END) AS last_copied_seq
      FROM session_v2 AS fork
      JOIN session_message AS boundary
        ON boundary.session_id = fork.fork_session_id
       AND boundary.id = CASE WHEN json_valid(fork.fork_boundary)
         THEN json_extract(fork.fork_boundary, '$.messageID') END
      WHERE fork.fork_session_id IS NOT NULL AND json_valid(fork.fork_boundary)
    `).iterate();
    for (const row of rows) {
      if (typeof row.last_copied_seq !== "number" || typeof row.created !== "number") continue;
      forks.set(text(row.id), {
        parent: text(row.parent), lastCopiedSeq: row.last_copied_seq, created: row.created,
      });
    }
  }
  const children = new Map<string, string[]>();
  for (const [session, fork] of forks) {
    const held = children.get(fork.parent);
    if (held) held.push(session);
    else children.set(fork.parent, [session]);
  }
  const resolveOriginal = (sessionId: string, seq: number, created: number): OriginalResolution => {
    const visited = new Set<string>();
    let session = sessionId;
    let hops = 0;
    for (
      let fork = forks.get(session);
      fork && seq <= fork.lastCopiedSeq && created < fork.created && !visited.has(session);
      fork = forks.get(session)
    ) {
      visited.add(session);
      session = fork.parent;
      hops++;
    }
    return { session, key: `${session}:${seq}`, hops };
  };
  return { db, tables, columnsOf, pageStatements: new Map(), forks, children, resolveOriginal };
}

function maxRowId(db: DatabaseSync, table: string): number {
  const row = db.prepare(`SELECT MAX(rowid) AS max FROM ${table}`).get() as Row | undefined;
  return typeof row?.max === "number" ? row.max : 0;
}

/**
 * Candidate metadata only. The ranged branch uses the time_created index (when
 * one exists), the NULL branch keeps rows that never got a created time, and
 * the combined list is sorted by rowid so the original priority order survives.
 * A single rowid-first WHERE (or an OR over the time column) would make SQLite
 * scan by rowid and never use the time index. No index is written to the source.
 */
function loadCandidates(
  db: DatabaseSync,
  table: MessageTable,
  hasTimestamp: boolean,
  lineage: string,
  lowerBoundMs: number,
): Row[] {
  const typeFilter = table === "session_message" ? "type IN ('assistant', 'compaction')" : "";
  let candidates: Row[];
  if (hasTimestamp) {
    const ranged = db.prepare(`
      SELECT rowid AS row_id, time_created AS created, ${lineage} AS seq FROM ${table}
      WHERE time_created >= ? ${typeFilter ? `AND ${typeFilter}` : ""}
    `).all(lowerBoundMs) as Row[];
    const undated = db.prepare(`
      SELECT rowid AS row_id, NULL AS created, ${lineage} AS seq FROM ${table}
      WHERE time_created IS NULL ${typeFilter ? `AND ${typeFilter}` : ""}
    `).all() as Row[];
    candidates = [...ranged, ...undated];
  } else {
    candidates = db.prepare(`
      SELECT rowid AS row_id, NULL AS created, ${lineage} AS seq FROM ${table}
      ${typeFilter ? `WHERE ${typeFilter}` : ""}
    `).all() as Row[];
  }
  candidates.sort((left, right) => Number(left.row_id) - Number(right.row_id));
  return candidates;
}

function pageSql(table: MessageTable, count: number): string {
  return `
    SELECT rowid AS row_id, id, session_id, ${PROJECTION}
    FROM ${table}
    WHERE rowid IN (${Array.from({ length: count }, () => "?").join(", ")})
      AND ${ASSISTANT_ROLE_SQL}
    ORDER BY rowid
  `;
}

/**
 * Project one page of candidate rowids, preserving rowid order. A full page
 * always has the same 64 placeholders, so its statement is prepared once per
 * table and per read connection; a shorter tail page is prepared on the spot.
 */
function projectPage(snapshot: Snapshot, table: MessageTable, rowIds: readonly unknown[]): Row[] {
  const args = rowIds.map((row) => Number(row));
  if (rowIds.length === MESSAGE_PAGE_SIZE) {
    let statement = snapshot.pageStatements.get(table);
    if (!statement) {
      statement = snapshot.db.prepare(pageSql(table, MESSAGE_PAGE_SIZE));
      snapshot.pageStatements.set(table, statement);
    }
    return statement.all(...args) as Row[];
  }
  return snapshot.db.prepare(pageSql(table, rowIds.length)).all(...args) as Row[];
}

function pageMetadata(batch: readonly Row[]): Map<unknown, Row> {
  return new Map(batch.map((row) => [row.row_id, row]));
}

function parseProjectedRow(row: Row): UsageRecord | null {
  const created = row.created;
  return parseOpenCodeMessage(text(row.data), {
    id: text(row.id),
    sessionId: text(row.session_id),
    ...(typeof created === "number" ? { timestampMs: created } : {}),
  });
}

function readFull(snapshot: Snapshot, cutoffMs: number): { records: UsageRecord[]; cursors: OpenCodeCursors } {
  const { db, tables, columnsOf, forks, resolveOriginal } = snapshot;
  const messageTables = MESSAGE_TABLES.filter((table) => tables.has(table));
  const cursors: OpenCodeCursors = {};
  const records: UsageRecord[] = [];
  const ids = new Set<string>();
  const originals = new Set<string>();
  for (const table of messageTables) {
    const tableColumns = columnsOf(table);
    const hasTimestamp = tableColumns.has("time_created");
    const lineage = table === "session_message" && forks.size > 0 ? "seq" : "NULL";
    const candidates = loadCandidates(db, table, hasTimestamp, lineage, cutoffMs);
    const tableMax = maxRowId(db, table);
    for (let start = 0; start < candidates.length; start += MESSAGE_PAGE_SIZE) {
      const batch = candidates.slice(start, start + MESSAGE_PAGE_SIZE);
      const metadata = pageMetadata(batch);
      const rows = projectPage(snapshot, table, batch.map((row) => row.row_id));
      for (const row of rows) {
        const { created, seq } = metadata.get(row.row_id)!;
        const record = parseOpenCodeMessage(text(row.data), {
          id: text(row.id),
          sessionId: text(row.session_id),
          ...(typeof created === "number" ? { timestampMs: created } : {}),
        });
        if (!record || record.timestampMs < cutoffMs) continue;
        if (record.dedupeKey !== null && ids.has(record.dedupeKey)) continue;
        if (typeof seq === "number") {
          const key = resolveOriginal(record.sessionId, seq, record.timestampMs).key;
          if (originals.has(key)) continue;
          originals.add(key);
        }
        if (record.dedupeKey !== null) ids.add(record.dedupeKey);
        records.push(record);
      }
    }
    cursors[table] = tableMax;
  }
  return { records, cursors };
}

/** Narrow-read state shared by the page loop and the fork/id point lookups. */
interface WindowState {
  snapshot: Snapshot;
  cutoffMs: number;
  ids: Set<string>;
  originals: Set<string>;
  /** Original keys an earlier retained row outside the window already owns. */
  suppressed: Set<string>;
  /** Ids a retained `message` row claims, so the same-id `session_message` copy loses. */
  messageClaims: Map<string, boolean>;
  /**
   * Every `message.id` that can still claim its id (retained or undated). Ids
   * outside this set are proven absent, so their point lookup is skipped.
   */
  retainedMessageIds?: Set<string>;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) chunks.push(items.slice(start, start + size));
  return chunks;
}

/**
 * One pass over the retained `message` ids: the ranged branch uses the
 * time_created index, the NULL branch keeps rows whose time only exists in the
 * JSON payload. Any id outside this set has no message row the full read would
 * keep, so a narrow point lookup for it can be answered `false` without SQL.
 */
function loadRetainedMessageIds(db: DatabaseSync, cutoffMs: number): Set<string> {
  const ids = new Set<string>();
  for (const row of db.prepare("SELECT id FROM message WHERE time_created >= ?").iterate(cutoffMs)) {
    ids.add(String(row.id));
  }
  for (const row of db.prepare("SELECT id FROM message WHERE time_created IS NULL").iterate()) {
    ids.add(String(row.id));
  }
  return ids;
}

/**
 * Batch point lookup of `message` ids that did not appear in the narrow result.
 * A row only claims its id when the full read would see it: its time_created is
 * inside the retention window (or NULL) and its parsed record is retained.
 */
function lookupMessageClaims(state: WindowState, keys: Iterable<string>): void {
  const snapshot = state.snapshot;
  if (!snapshot.tables.has("message") || !snapshot.columnsOf("message").has("id")) {
    for (const key of keys) state.messageClaims.set(key, false);
    return;
  }
  const retained = state.retainedMessageIds;
  const missing: string[] = [];
  for (const key of new Set(keys)) {
    if (state.messageClaims.has(key)) continue;
    // No retained message row owns this id: skip the SQLite point lookup.
    if (retained !== undefined && !retained.has(key.slice(DEDUPE_PREFIX.length))) {
      state.messageClaims.set(key, false);
      continue;
    }
    missing.push(key);
  }
  for (const group of chunk(missing, ID_LOOKUP_BATCH)) {
    const ids = group.map((key) => key.slice(DEDUPE_PREFIX.length));
    const rows = snapshot.db.prepare(`
      SELECT rowid AS row_id, time_created AS created, id, session_id, ${PROJECTION}
      FROM message
      WHERE id IN (${ids.map(() => "?").join(", ")})
        AND (time_created IS NULL OR time_created >= ?)
        AND ${ASSISTANT_ROLE_SQL}
      ORDER BY rowid
    `).all(...ids, state.cutoffMs) as Row[];
    for (const row of rows) {
      const record = parseProjectedRow(row);
      if (record === null || record.dedupeKey === null) continue;
      if (record.timestampMs < state.cutoffMs) continue;
      state.messageClaims.set(record.dedupeKey, true);
    }
    for (const key of group) {
      if (!state.messageClaims.has(key)) state.messageClaims.set(key, false);
    }
  }
}

function claimsMessage(state: WindowState, record: UsageRecord): boolean {
  return record.dedupeKey !== null && state.messageClaims.get(record.dedupeKey) === true;
}

/** Sessions that can hold a copy of an origin row: the origin plus its fork descendants. */
function forkTree(snapshot: Snapshot, root: string): Set<string> | null {
  const seen = new Set<string>([root]);
  const queue = [root];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const child of snapshot.children.get(current) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      if (seen.size > FORK_TREE_LIMIT) return null;
      queue.push(child);
    }
  }
  return seen;
}

function originRow(state: WindowState, originSession: string, seq: number): Row | undefined {
  return state.snapshot.db.prepare(`
    SELECT rowid AS row_id, time_created AS created, id, session_id, ${PROJECTION}
    FROM session_message
    WHERE session_id = ? AND seq = ? AND type IN ('assistant', 'compaction')
      AND (time_created IS NULL OR time_created >= ?)
      AND ${ASSISTANT_ROLE_SQL}
    ORDER BY rowid
  `).get(originSession, seq, state.cutoffMs) as Row | undefined;
}

/**
 * Would the full read keep this fork copy, or would an earlier retained row
 * already own its original `(session, seq)` key? `null` means the case cannot be
 * proven from the narrow window and the caller must fall back to the full read.
 */
function forkCopySurvives(
  state: WindowState,
  record: UsageRecord,
  rowId: number,
  seq: number,
  resolution: OriginalResolution,
): boolean | null {
  const origin = originRow(state, resolution.session, seq);
  if (origin !== undefined) {
    const originRecord = parseProjectedRow(origin);
    if (originRecord !== null && originRecord.timestampMs >= state.cutoffMs) {
      // The full read resolves the origin row through the fork chain too. When it
      // lands on an ancestor key (the origin's timestamp is older than
      // `originFork.created` while the copy's is not), it never occupies
      // `resolution.key`, so it cannot evict this copy.
      const originResolution = state.snapshot.resolveOriginal(originRecord.sessionId, seq, originRecord.timestampMs);
      if (originResolution.key === resolution.key) {
        const originRowId = Number(origin.row_id);
        // A copy that precedes its origin is not a shape this reader can prove.
        if (originRowId >= rowId) return null;
        if (originRecord.dedupeKey !== null) lookupMessageClaims(state, [originRecord.dedupeKey]);
        // A message-table row already owns the origin id, so the origin row never
        // claims its original key and neither row suppresses this copy.
        if (!claimsMessage(state, originRecord)) return false;
      }
    }
  }

  const sessions = forkTree(state.snapshot, resolution.session);
  if (sessions === null) return null;
  const placeholders = [...sessions].map(() => "?").join(", ");
  const earlier = state.snapshot.db.prepare(`
    SELECT rowid AS row_id, time_created AS created, id, session_id, ${PROJECTION}
    FROM session_message
    WHERE seq = ? AND rowid < ? AND session_id IN (${placeholders})
      AND type IN ('assistant', 'compaction')
      AND (time_created IS NULL OR time_created >= ?)
      AND ${ASSISTANT_ROLE_SQL}
    ORDER BY rowid
  `).all(seq, rowId, ...sessions, state.cutoffMs) as Row[];
  for (const row of earlier) {
    const earlierRecord = parseProjectedRow(row);
    if (earlierRecord === null || earlierRecord.timestampMs < state.cutoffMs) continue;
    const earlierResolution = state.snapshot.resolveOriginal(earlierRecord.sessionId, seq, earlierRecord.timestampMs);
    if (earlierResolution.hops > 1) return null;
    if (earlierResolution.key !== resolution.key) continue;
    if (earlierRecord.dedupeKey !== null) lookupMessageClaims(state, [earlierRecord.dedupeKey]);
    if (claimsMessage(state, earlierRecord)) continue;
    return false;
  }
  return true;
}

/**
 * The narrow pass must equal "read all 92 retained days, then keep records whose
 * timestamp is at/after `windowStartMs`". Candidates come from the two indexed
 * time_created branches, while cross-table ids and copies from outside the
 * window are re-checked by point lookup so deletions/fork eviction stay exact.
 * Returns `null` whenever equivalence cannot be proven and a full read is needed.
 */
function readWindow(
  snapshot: Snapshot,
  windowStartMs: number,
  cutoffMs: number,
): { records: UsageRecord[]; cursors: OpenCodeCursors } | null {
  const { db, tables, columnsOf, forks, resolveOriginal } = snapshot;
  for (const table of MESSAGE_TABLES) {
    if (!tables.has(table)) continue;
    const columns = columnsOf(table);
    // Old schemas without a usable time column cannot be split by window.
    if (!columns.has("time_created")) return null;
    if (table === "session_message" && !columns.has("type")) return null;
  }
  const lowerBoundMs = Math.max(windowStartMs, cutoffMs);
  const state: WindowState = {
    snapshot,
    cutoffMs,
    ids: new Set(),
    originals: new Set(),
    suppressed: new Set(),
    messageClaims: new Map(),
  };
  if (tables.has("message") && columnsOf("message").has("id")) {
    state.retainedMessageIds = loadRetainedMessageIds(db, cutoffMs);
  }
  const records: UsageRecord[] = [];
  const cursors: OpenCodeCursors = {};
  const messageTables = MESSAGE_TABLES.filter((table) => tables.has(table));
  const hasMessageTable = tables.has("message");
  for (const table of messageTables) {
    const tableColumns = columnsOf(table);
    const hasTimestamp = tableColumns.has("time_created");
    const lineage = table === "session_message" && forks.size > 0 ? "seq" : "NULL";
    const candidates = loadCandidates(db, table, hasTimestamp, lineage, lowerBoundMs);
    const tableMax = maxRowId(db, table);
    for (let start = 0; start < candidates.length; start += MESSAGE_PAGE_SIZE) {
      const batch = candidates.slice(start, start + MESSAGE_PAGE_SIZE);
      const metadata = pageMetadata(batch);
      const rows = projectPage(snapshot, table, batch.map((row) => row.row_id));
      const parsed: { record: UsageRecord; rowId: number; seq: number | null }[] = [];
      for (const row of rows) {
        const { created, seq } = metadata.get(row.row_id)!;
        const record = parseOpenCodeMessage(text(row.data), {
          id: text(row.id),
          sessionId: text(row.session_id),
          ...(typeof created === "number" ? { timestampMs: created } : {}),
        });
        if (!record || record.timestampMs < windowStartMs || record.timestampMs < cutoffMs) continue;
        parsed.push({ record, rowId: Number(row.row_id), seq: typeof seq === "number" ? seq : null });
      }
      if (table === "session_message" && hasMessageTable) {
        const keys: string[] = [];
        for (const { record } of parsed) {
          if (record.dedupeKey !== null && !state.ids.has(record.dedupeKey)) keys.push(record.dedupeKey);
        }
        if (keys.length > 0) lookupMessageClaims(state, keys);
      }
      for (const { record, rowId, seq } of parsed) {
        if (record.dedupeKey !== null && state.ids.has(record.dedupeKey)) continue;
        // Full-read precedence: the message table owns a shared id.
        if (claimsMessage(state, record)) continue;
        if (seq !== null) {
          const resolution = resolveOriginal(record.sessionId, seq, record.timestampMs);
          if (state.originals.has(resolution.key)) continue;
          if (resolution.session !== record.sessionId) {
            // Multi-hop forks are allowed by the full read but are not provable
            // from the window alone.
            if (resolution.hops > 1) return null;
            if (state.suppressed.has(resolution.key)) continue;
            const survives = forkCopySurvives(state, record, rowId, seq, resolution);
            if (survives === null) return null;
            if (!survives) {
              state.suppressed.add(resolution.key);
              continue;
            }
          }
          state.originals.add(resolution.key);
        }
        if (record.dedupeKey !== null) state.ids.add(record.dedupeKey);
        records.push(record);
      }
    }
    cursors[table] = tableMax;
  }
  return { records, cursors };
}

async function readDatabase(
  filePath: string,
  cutoffMs: number,
  windowStartMs?: number,
): Promise<OpenCodeIncrementalRead> {
  const db = new DatabaseSync(filePath, { readOnly: true });
  try {
    // One read-only snapshot covers schema, candidates and projected data.
    db.exec("PRAGMA busy_timeout = 100; BEGIN");
    const snapshot = createSnapshot(db);
    if (!snapshot.tables.has("message") && !snapshot.tables.has("session_message")) {
      throw new Error("OpenCode database has no message table");
    }
    const narrow = windowStartMs === undefined ? null : readWindow(snapshot, windowStartMs, cutoffMs);
    const scan = narrow ?? readFull(snapshot, cutoffMs);
    return {
      mode: "replace",
      records: scan.records,
      cursors: scan.cursors,
      readerVersion: OPENCODE_READER_VERSION,
      complete: narrow === null,
    };
  } finally {
    db.close();
  }
}

export async function readOpenCodeDatabase(filePath: string, cutoffMs = -Infinity): Promise<UsageRecord[]> {
  return (await readDatabase(filePath, cutoffMs)).records;
}

/**
 * The database is a live, mutable SQLite file: messages can be rewritten in
 * place and old rows deleted without changing the maximum rowid or timestamp.
 * No cheap local check proves "appended only" (a content hash of the prior
 * prefix would mean reading the whole 92-day payload every scan), so this reader
 * always returns `mode: 'replace'`: a whole read that the caller must use as-is.
 *
 * The explicit `mode` contract stays so the service never has to infer a union
 * from the presence of cursors, and a future reader that can prove safe appends
 * can return `delta` with the same shape. `cursors` is reported for diagnostics
 * and a future proof; it is not a continuation guarantee.
 */
export async function readOpenCodeDatabaseIncremental(
  filePath: string,
  cutoffMs = -Infinity,
  _previous?: OpenCodeCursors,
  _previousReaderVersion?: number,
): Promise<OpenCodeIncrementalRead> {
  return readDatabase(filePath, cutoffMs);
}

/**
 * Narrow-window read: returns records the 92-day full read would keep at or
 * after `windowStartMs`. `complete` is `false` only when the narrow plan was
 * safe; a schema or fork shape the window cannot prove falls back to the full
 * read with `complete: true`, and the caller keeps the same result fields.
 */
export async function readOpenCodeDatabaseWindow(
  filePath: string,
  windowStartMs: number,
  retentionCutoffMs = -Infinity,
): Promise<OpenCodeIncrementalRead> {
  return readDatabase(filePath, retentionCutoffMs, windowStartMs);
}
