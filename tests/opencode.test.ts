import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test } from "vitest";
import { OPENCODE_READER_VERSION } from "../src/main/usage/readerContract";
import {
  readOpenCodeDatabase, readOpenCodeDatabaseIncremental, readOpenCodeJson,
} from "../src/main/usage/readers/opencode";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "usage-opencode-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const tokens = { input: 11, output: 4, reasoning: 3, cache: { read: 7, write: 2 } };

const messageData = (usage: object = tokens) => JSON.stringify({
  role: "assistant",
  model: { modelID: "test", providerID: "CPA" },
  cost: 0.1,
  tokens: usage,
  time: { created: 5000 },
});

function createMessageTable(path: string, withUpdatedAt: boolean): DatabaseSync {
  const writer = new DatabaseSync(path);
  writer.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE message(
      id TEXT, session_id TEXT, time_created INTEGER,
      ${withUpdatedAt ? "time_updated INTEGER," : ""} data TEXT
    );
  `);
  return writer;
}

test("reads legacy assistant JSON with basename identity and gateway pricing", async () => {
  const path = join(dir, "msg-1.json");
  await writeFile(path, JSON.stringify({
    id: "internal", role: "assistant", sessionID: "session", time: { created: 5000 },
    model: { id: " OpenCode-Go/test-free ", providerID: " OpenCode-Go " }, tokens, cost: 0,
  }));
  expect(await readOpenCodeJson(path)).toEqual([{
    provider: "opencode", model: "opencode-go/test-free",
    sessionId: "session", timestampMs: 5000, reportedCostUsd: 0, speed: "standard",
    dedupeKey: "opencode:msg-1",
    totals: {
      uncachedInputTokens: 11, cachedInputTokens: 7, cacheCreationTokens: 2,
      outputTokens: 7, reasoningTokens: 3,
    },
  }]);
  await writeFile(path, "{broken");
  expect(await readOpenCodeJson(path)).toEqual([]);
});

test.each([
  ["test", undefined, "test", null],
  ["google/Gemini", " OpenRouter ", "openrouter/google/Gemini", null],
  ["test-free", "CPA", "cpa/test-free", null],
])("reads JSON model %s and qualifies it only when a provider is present", async (modelID, providerID, model, reportedCostUsd) => {
  const path = join(dir, "msg-2.json");
  await writeFile(path, JSON.stringify({ time: { created: 5000 }, modelID, providerID, tokens, cost: 0 }));
  expect(await readOpenCodeJson(path)).toMatchObject([{ model, reportedCostUsd }]);
});

test("paginates v1 rows and reads live WAL, excluding invalid, user and pre-cutoff rows", async () => {
  const path = join(dir, "opencode.db");
  const writer = new DatabaseSync(path);
  try {
    writer.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE message(id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    `);
    const insert = writer.prepare("INSERT INTO message VALUES (?, ?, ?, ?)");
    const valid = JSON.stringify({ role: "assistant", modelID: "test", providerID: "CPA", cost: 0, tokens });
    for (let i = 0; i < 65; i++) insert.run(`id-${i}`, "session", 5000 + i, valid);
    insert.run("old", "session", 4999, valid);
    insert.run("malformed", "session", 5000, "{broken");
    insert.run("user", "session", 5000, JSON.stringify({ role: "user", modelID: "test", tokens }));
    const records = await readOpenCodeDatabase(path, 5000);
    expect(records).toHaveLength(65);
    expect(records[0]).toMatchObject({ model: "cpa/test", timestampMs: 5000, reportedCostUsd: null });
    expect(records.at(-1)?.dedupeKey).toBe("opencode:id-64");
  } finally {
    writer.close();
  }
});

test("retains v2 compaction spend but skips copied fork messages", async () => {
  const path = join(dir, "opencode-v2.db");
  const writer = new DatabaseSync(path);
  try {
    writer.exec(`
      CREATE TABLE session_v2(id TEXT, fork_session_id TEXT, time_created INTEGER, fork_boundary TEXT);
      CREATE TABLE session_message(id TEXT, session_id TEXT, time_created INTEGER, seq INTEGER, type TEXT, data TEXT);
    `);
    writer.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?)").run(
      "fork", "root", 6000, JSON.stringify({ type: "through", messageID: "orig" }),
    );
    const insert = writer.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)");
    const data = JSON.stringify({ model: { modelID: "OpenCode/test", providerID: "OPENCODE" }, cost: 0.25, tokens });
    insert.run("orig", "root", 5000, 1, "assistant", data);
    insert.run("copy", "fork", 5000, 1, "assistant", data);
    insert.run("summary", "fork", 6001, 2, "compaction", data);
    expect(await readOpenCodeDatabase(path)).toMatchObject([
      { dedupeKey: "opencode:orig", model: "opencode/test", reportedCostUsd: 0.25 },
      { dedupeKey: "opencode:summary", model: "opencode/test", reportedCostUsd: 0.25 },
    ]);
  } finally {
    writer.close();
  }
});


test("always replaces a live database and reports cursors without trusting them", async () => {
  const path = join(dir, "opencode-replace.db");
  const writer = createMessageTable(path, true);
  try {
    const insert = writer.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)");
    insert.run("a", "session", 1000, 1000, messageData());
    insert.run("b", "session", 2000, 2000, messageData());

    const first = await readOpenCodeDatabaseIncremental(path);
    expect(first.mode).toBe("replace");
    expect(first.readerVersion).toBe(OPENCODE_READER_VERSION);
    expect(first.records.map((record) => record.dedupeKey)).toEqual(["opencode:a", "opencode:b"]);
    expect(first.cursors).toEqual({ message: 2 });

    // Cursors and a matching version never turn a mutable database into a delta.
    insert.run("c", "session", 3000, 3000, messageData());
    const second = await readOpenCodeDatabaseIncremental(path, -Infinity, first.cursors, first.readerVersion);
    expect(second.mode).toBe("replace");
    expect(second.records.map((record) => record.dedupeKey))
      .toEqual(["opencode:a", "opencode:b", "opencode:c"]);
    expect(second.cursors).toEqual({ message: 3 });
  } finally {
    writer.close();
  }
});

test("rereads when an old row changes without advancing the maximum timestamp", async () => {
  const path = join(dir, "opencode-inplace.db");
  const writer = createMessageTable(path, true);
  try {
    const insert = writer.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)");
    insert.run("old", "session", 1000, 1000, messageData());
    insert.run("new", "session", 2000, 2000, messageData());
    const first = await readOpenCodeDatabaseIncremental(path);

    // `old` is rewritten but stays below `new`'s timestamp, so MAX(time_updated)
    // is unchanged; a cursor/count heuristic would have kept the stale tokens.
    writer.prepare("UPDATE message SET time_updated = ?, data = ? WHERE id = ?")
      .run(1500, messageData({ ...tokens, input: 55 }), "old");
    insert.run("appended", "session", 3000, 3000, messageData());
    const second = await readOpenCodeDatabaseIncremental(path, -Infinity, first.cursors, first.readerVersion);
    expect(second.mode).toBe("replace");
    expect(second.records.find((record) => record.dedupeKey === "opencode:old")?.totals)
      .toMatchObject({ uncachedInputTokens: 55 });
    expect(second.records.map((record) => record.dedupeKey))
      .toEqual(["opencode:old", "opencode:new", "opencode:appended"]);
  } finally {
    writer.close();
  }
});

test("never resurrects a deleted row when new rows were appended", async () => {
  const path = join(dir, "opencode-delete.db");
  const writer = createMessageTable(path, true);
  try {
    const insert = writer.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)");
    insert.run("a", "session", 1000, 1000, messageData());
    insert.run("b", "session", 2000, 2000, messageData());
    const first = await readOpenCodeDatabaseIncremental(path);
    writer.prepare("DELETE FROM message WHERE id = ?").run("a");
    insert.run("c", "session", 3000, 3000, messageData());
    const second = await readOpenCodeDatabaseIncremental(path, -Infinity, first.cursors, first.readerVersion);
    expect(second.mode).toBe("replace");
    expect(second.records.map((record) => record.dedupeKey)).toEqual(["opencode:b", "opencode:c"]);
  } finally {
    writer.close();
  }
});

test("applies the time_created range with the NULL fallback and rowid order", async () => {
  const path = join(dir, "opencode-range.db");
  const writer = new DatabaseSync(path);
  try {
    writer.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE message(id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE INDEX message_created ON message(time_created);
    `);
    const insert = writer.prepare("INSERT INTO message VALUES (?, ?, ?, ?)");
    insert.run("old", "session", 100, messageData());
    insert.run("no-time", "session", null, messageData());
    for (let i = 0; i < 70; i++) insert.run(`fresh-${i}`, "session", 5000 + i, messageData());
    const records = await readOpenCodeDatabase(path, 5000);
    expect(records).toHaveLength(71);
    expect(records[0]?.dedupeKey).toBe("opencode:no-time");
    expect(records[1]?.dedupeKey).toBe("opencode:fresh-0");
    expect(records.at(-1)?.dedupeKey).toBe("opencode:fresh-69");
    expect(records.some((record) => record.dedupeKey === "opencode:old")).toBe(false);
  } finally {
    writer.close();
  }
});

test("keeps fork eviction correct for the v2 message table", async () => {
  const path = join(dir, "opencode-fork.db");
  const writer = new DatabaseSync(path);
  try {
    writer.exec(`
      CREATE TABLE session_v2(id TEXT, fork_session_id TEXT, time_created INTEGER, fork_boundary TEXT);
      CREATE TABLE session_message(
        id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER,
        seq INTEGER, type TEXT, data TEXT
      );
    `);
    writer.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?)").run(
      "fork", "root", 6000, JSON.stringify({ type: "through", messageID: "orig" }),
    );
    const insert = writer.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)");
    insert.run("orig", "root", 5000, 5000, 1, "assistant", messageData());
    insert.run("copy", "fork", 5000, 5000, 1, "assistant", messageData());
    insert.run("summary", "fork", 6001, 6001, 2, "compaction", messageData());
    const first = await readOpenCodeDatabaseIncremental(path);
    expect(first.mode).toBe("replace");
    expect(first.records.map((record) => record.dedupeKey))
      .toEqual(["opencode:orig", "opencode:summary"]);
    insert.run("next", "root", 6002, 6002, 3, "assistant", messageData());
    const second = await readOpenCodeDatabaseIncremental(path, -Infinity, first.cursors, first.readerVersion);
    expect(second.mode).toBe("replace");
    expect(second.records.map((record) => record.dedupeKey))
      .toEqual(["opencode:orig", "opencode:summary", "opencode:next"]);
  } finally {
    writer.close();
  }
});
