import { appendFile, mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { mergeUsageCopies } from "../src/main/usage/aggregation";
import { readClaudeFile, readClaudeFileIncremental } from "../src/main/usage/readers/claude";
import type { UsageRecord } from "../src/shared/types";

const timestamp = "2026-10-01T00:00:00Z";
const event = (model: string, usage: object, costUSD?: number) => ({
  type: "assistant",
  timestamp,
  costUSD,
  requestId: "req",
  sessionId: "session",
  message: { id: "msg", model, usage },
});

/** Mirrors the service composition: first copy dimensions, max per numeric channel. */
function merge(records: readonly UsageRecord[]): UsageRecord[] {
  const keyed = new Map<string, UsageRecord>();
  const anonymous: UsageRecord[] = [];
  for (const record of records) {
    if (record.dedupeKey === null) {
      anonymous.push(record);
      continue;
    }
    const held = keyed.get(record.dedupeKey);
    keyed.set(record.dedupeKey, held === undefined ? record : mergeUsageCopies(held, record));
  }
  return [...keyed.values(), ...anonymous];
}

const line = (id: string, requestId: string, usage: object) =>
  JSON.stringify({
    type: "assistant",
    timestamp,
    sessionId: "session",
    requestId,
    message: { id, model: "claude-executor", usage },
  });

test("merges Claude message snapshots channel by channel and prices advisor usage separately", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-claude-"));
  try {
    const file = join(dir, "claude.jsonl");
    const advisor = { type: "advisor_message", model: "advisor", input_tokens: 9 };
    await writeFile(file, [
      event("claude-executor", {
        input_tokens: 10,
        cache_creation_input_tokens: 8,
        cache_creation: { ephemeral_1h_input_tokens: 5 },
        speed: "fast",
        iterations: [{ type: "message" }, advisor],
      }),
      event("claude-executor", {
        input_tokens: 2,
        cache_read_input_tokens: 4,
        output_tokens: 12,
        iterations: [{ type: "message" }, { ...advisor, input_tokens: 4, output_tokens: 3 }],
      }, 0.5),
      event("<synthetic>", { input_tokens: 123 }),
      { ...event("bad-timestamp", { input_tokens: 100 }), timestamp: "invalid" },
    ].map((row) => JSON.stringify(row)).join("\n"));
    const records = await readClaudeFile(file);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      dedupeKey: "msg:req",
      timestampMs: Date.parse(timestamp),
      sessionId: "session",
      speed: "fast",
      cacheCreation1hTokens: 5,
      reportedCostUsd: 0.5,
      totals: {
        uncachedInputTokens: 10, cachedInputTokens: 4, cacheCreationTokens: 8,
        outputTokens: 12, reasoningTokens: 0,
      },
    });
    expect(records[1]).toMatchObject({
      dedupeKey: "msg:req:advisor:1", model: "advisor", reportedCostUsd: null, speed: "fast",
      totals: { uncachedInputTokens: 9, outputTokens: 3 },
    });
    expect(records[1]).not.toHaveProperty("cacheCreation1hTokens");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("continues from the committed byte offset and keeps the unterminated tail provisional", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-claude-"));
  try {
    const file = join(dir, "claude.jsonl");
    const first = line("m1", "r1", { input_tokens: 10, output_tokens: 2 });
    const second = line("m2", "r2", { input_tokens: 20, output_tokens: 4 });
    const tail = line("m3", "r3", { input_tokens: 30, output_tokens: 6 });
    await writeFile(file, `${first}\n${second}\n${tail}`);
    const initial = await readClaudeFileIncremental(file);
    expect(initial.mode).toBe("replace");
    expect(initial.records.map((record) => record.dedupeKey)).toEqual(["m1:r1", "m2:r2"]);
    expect(initial.provisional.map((record) => record.dedupeKey)).toEqual(["m3:r3"]);
    expect(initial.checkpoint?.byteOffset).toBe(Buffer.byteLength(`${first}\n${second}\n`));

    await appendFile(file, `\n${line("m4", "r4", { input_tokens: 40, output_tokens: 8 })}\n`);
    const appended = await readClaudeFileIncremental(file, initial.checkpoint);
    expect(appended.mode).toBe("append");
    expect(appended.records.map((record) => record.dedupeKey)).toEqual(["m3:r3", "m4:r4"]);
    expect(appended.provisional).toEqual([]);
    // Composing committed rows with the appended rows accounts each line once.
    expect(merge([...initial.records, ...appended.records]).map((record) => record.dedupeKey))
      .toEqual(["m1:r1", "m2:r2", "m3:r3", "m4:r4"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("recomputes the provisional tail instead of max-merging it into history", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-claude-"));
  try {
    const file = join(dir, "claude.jsonl");
    const committed = line("m1", "r1", { input_tokens: 10, output_tokens: 2 });
    const tail = line("m2", "r2", { input_tokens: 100, output_tokens: 1 });
    await writeFile(file, `${committed}\n${tail}`);
    const initial = await readClaudeFileIncremental(file);
    expect(initial.provisional).toHaveLength(1);
    expect(initial.provisional[0]?.totals.uncachedInputTokens).toBe(100);

    // Same-size rewrite: strictly-growing is required, so this is a full reread;
    // the old provisional still disappears and is recomputed from the file.
    const smaller = line("m2", "r2", { input_tokens: 5, output_tokens: 1 });
    const rewritten = smaller + " ".repeat(Buffer.byteLength(tail) - Buffer.byteLength(smaller));
    await writeFile(file, `${committed}\n${rewritten}`);
    const lowered = await readClaudeFileIncremental(file, initial.checkpoint);
    expect(lowered.mode).toBe("replace");
    expect(lowered.records.map((record) => record.dedupeKey)).toEqual(["m1:r1"]);
    expect(lowered.provisional).toHaveLength(1);
    expect(lowered.provisional[0]?.totals.uncachedInputTokens).toBe(5);

    // Rewritten to invalid JSON at the same size: the provisional disappears.
    await writeFile(file, `${committed}\n${"x".repeat(Buffer.byteLength(tail))}`);
    const invalid = await readClaudeFileIncremental(file, lowered.checkpoint);
    expect(invalid.mode).toBe("replace");
    expect(invalid.provisional).toEqual([]);

    // The line completes later and the file grew: append reads it once.
    await writeFile(file, `${committed}\n${rewritten}\n`);
    const completed = await readClaudeFileIncremental(file, lowered.checkpoint);
    expect(completed.mode).toBe("append");
    expect(completed.records.map((record) => record.dedupeKey)).toEqual(["m2:r2"]);
    expect(completed.records[0]?.totals.uncachedInputTokens).toBe(5);
    expect(completed.provisional).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("keeps the first dimensions and the largest channel values across an appended copy", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-claude-"));
  try {
    const file = join(dir, "claude.jsonl");
    const advisor = { type: "advisor_message", model: "advisor", input_tokens: 9 };
    const eventWithIterations = (usage: object) => JSON.stringify({
      type: "assistant", timestamp, sessionId: "session", requestId: "req",
      message: { id: "msg", model: "claude-executor", usage },
    });
    await writeFile(file, `${eventWithIterations({
      input_tokens: 10,
      iterations: [{ type: "message" }, advisor],
    })}\n`);
    const initial = await readClaudeFileIncremental(file);
    expect(initial.records).toHaveLength(2);

    await appendFile(file, `${eventWithIterations({
      input_tokens: 2,
      output_tokens: 12,
      iterations: [{ type: "message" }, { ...advisor, input_tokens: 4, output_tokens: 3 }],
    })}\n`);
    const appended = await readClaudeFileIncremental(file, initial.checkpoint);
    expect(appended.mode).toBe("append");
    expect(appended.records).toHaveLength(2);

    // A last-write-wins merge would report 2/4 here, not 10/9.
    const merged = merge([...initial.records, ...appended.records]);
    expect(merged).toHaveLength(2);
    expect(merged.find((record) => record.dedupeKey === "msg:req")).toMatchObject({
      totals: { uncachedInputTokens: 10, outputTokens: 12 },
    });
    expect(merged.find((record) => record.dedupeKey === "msg:req:advisor:1")?.totals)
      .toMatchObject({ uncachedInputTokens: 9, outputTokens: 3 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("keeps rows with empty message and request ids apart instead of merging them", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-claude-"));
  try {
    const file = join(dir, "claude.jsonl");
    const anonymous = (input: number) => JSON.stringify({
      type: "assistant", timestamp, sessionId: "session", requestId: "",
      message: { id: "", model: "claude-executor", usage: { input_tokens: input, output_tokens: 1 } },
    });
    await writeFile(file, `${anonymous(10)}\n${anonymous(20)}\n`);
    const records = await readClaudeFile(file);
    // `":"` would make two unrelated anonymous rows one merged record.
    expect(records.map((record) => record.dedupeKey)).toEqual([null, null]);
    expect(records.map((record) => record.totals.uncachedInputTokens)).toEqual([10, 20]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("drops a negative reported cost instead of lowering the totals", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-claude-"));
  try {
    const file = join(dir, "claude.jsonl");
    const priced = (id: string, costUSD: number) => JSON.stringify({
      type: "assistant", timestamp, sessionId: "session", requestId: `req-${id}`, costUSD,
      message: { id, model: "claude-executor", usage: { input_tokens: 10, output_tokens: 1 } },
    });
    await writeFile(file, [priced("negative", -1), priced("zero", 0), priced("positive", 0.25)]
      .join("\n"));
    const records = await readClaudeFile(file);
    expect(records.map((record) => record.reportedCostUsd)).toEqual([null, 0, 0.25]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rereads the whole file when the committed region was truncated", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-claude-"));
  try {
    const file = join(dir, "claude.jsonl");
    const first = line("m1", "r1", { input_tokens: 10, output_tokens: 2 });
    const second = line("m2", "r2", { input_tokens: 20, output_tokens: 4 });
    await writeFile(file, `${first}\n${second}\n`);
    const initial = await readClaudeFileIncremental(file);
    expect(initial.records.map((record) => record.dedupeKey)).toEqual(["m1:r1", "m2:r2"]);

    await truncate(file, Buffer.byteLength(`${first}\n`));
    const reread = await readClaudeFileIncremental(file, initial.checkpoint);
    expect(reread.mode).toBe("replace");
    expect(reread.records.map((record) => record.dedupeKey)).toEqual(["m1:r1"]);

    // The full wrapper still counts the unterminated last line (legacy behavior).
    await writeFile(file, `${first}\n${second}`);
    expect((await readClaudeFile(file)).map((record) => record.dedupeKey))
      .toEqual(["m1:r1", "m2:r2"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
