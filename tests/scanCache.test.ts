import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
  fileFingerprint, readScanCache, writeProviderScanCache, writeScanCache, type ScanCacheEntry,
} from "../src/main/usage/scanCache";
import { EMPTY_TOTALS, type UsageRecord } from "../src/shared/types";

const record = (provider: ScanCacheEntry["provider"], model: string): UsageRecord => ({
  provider, model, timestampMs: Date.parse("2026-11-22T11:00:00Z"), sessionId: "fixture",
  speed: "standard", dedupeKey: null, reportedCostUsd: null, totals: { ...EMPTY_TOTALS, uncachedInputTokens: 10 },
});

const entry = (provider: ScanCacheEntry["provider"], name: string): ScanCacheEntry => ({
  provider, root: "fixture", fingerprint: `${provider}-${name}`, records: [record(provider, name)],
});

const shard = (provider: string) => `scan-cache-${provider}.json`;

test("reads and writes one shard per provider, excluding foreign entries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-scan-cache-"));
  try {
    const opencode = entry("opencode", "fixture-model");
    opencode.cursors = { message: 42 };
    opencode.models = [[1071, "gemini-3.6-flash"]];
    const cache = new Map<string, ScanCacheEntry>([
      ["claude:fixture", entry("claude", "claude-sonnet-4-6")],
      ["opencode:fixture", opencode],
    ]);

    await writeProviderScanCache(dir, cache, "opencode");
    expect(await readdir(dir)).toEqual([shard("opencode")]);
    const written = JSON.parse(await readFile(join(dir, shard("opencode")), "utf8"));
    expect(written.version).toBe(4);
    expect(Object.keys(written.files)).toEqual(["opencode:fixture"]);
    expect(written.files["opencode:fixture"].cursors).toEqual({ message: 42 });

    expect(await readScanCache(dir)).toEqual(new Map([["opencode:fixture", opencode]]));

    await writeScanCache(dir, cache);
    expect((await readdir(dir)).sort()).toEqual(
      ["scan-cache-antigravity.json", "scan-cache-claude.json", "scan-cache-codex.json", shard("opencode")].sort()
    );
    expect(await readScanCache(dir)).toEqual(cache);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("round-trips reader versions and Claude continuation state", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-scan-cache-"));
  try {
    const claude = entry("claude", "claude-sonnet-4-6");
    claude.checkpoint = { version: 1, byteOffset: 12, size: 20, identity: "device:1", tailHash: "abc" };
    claude.provisional = [record("claude", "claude-sonnet-4-6-provisional")];
    const opencode = entry("opencode", "gpt-5");
    opencode.readerVersion = 2;
    // An unreliable file identity is still a valid checkpoint (the reader then
    // rereads whole instead of trusting the offset).
    const unreliable = {
      ...entry("claude", "unreliable"), checkpoint: { version: 1, byteOffset: 0, size: 0, identity: "", tailHash: "abc" },
    };

    await writeProviderScanCache(dir, new Map([["claude:fixture", claude], ["claude:unreliable", unreliable]]), "claude");
    await writeProviderScanCache(dir, new Map([["opencode:fixture", opencode]]), "opencode");
    const cache = await readScanCache(dir);
    expect(cache.get("claude:fixture")).toEqual(claude);
    expect(cache.get("claude:unreliable")).toEqual(unreliable);
    expect(cache.get("opencode:fixture")).toEqual(opencode);
    expect(cache.get("claude:fixture")?.provisional).toHaveLength(1);

    // A provisional tail without a checkpoint cannot be continued, and an
    // invalid offset is not a checkpoint: both entries are dropped.
    await writeFile(join(dir, shard("claude")), JSON.stringify({
      version: 4,
      files: {
        orphan: { ...entry("claude", "orphan"), provisional: [record("claude", "orphan")] },
        badOffset: { ...entry("claude", "bad-offset"), checkpoint: { ...claude.checkpoint, byteOffset: -1 } },
      },
    }));
    const reread = await readScanCache(dir);
    expect(reread.size).toBe(1);
    expect(reread.has("opencode:fixture")).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("drops corrupt entries, foreign-provider entries, and pre-v4 shards", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-scan-cache-"));
  try {
    const path = join(dir, shard("claude"));
    await writeFile(path, JSON.stringify({ version: 3, files: { fixture: entry("claude", "old") } }));
    expect(await readScanCache(dir)).toEqual(new Map());

    const valid = entry("claude", "claude-sonnet-4-6");
    const badTotals = { ...entry("claude", "bad-totals"), records: [{ ...record("claude", "bad"), totals: { input: 1 } }] };
    const badProvider = { ...entry("claude", "bad-provider"), provider: "nope" };
    const foreign = entry("codex", "gpt-5");
    await writeFile(path, JSON.stringify({
      version: 4,
      files: { valid, badTotals, badProvider, foreign, scalar: 3, missingRecords: { provider: "claude", root: "r" } },
    }));
    expect(await readScanCache(dir)).toEqual(new Map([["valid", valid]]));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("migrates a legacy v4 monolith into shards and cleans deprecated caches", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-scan-cache-"));
  try {
    const claude = entry("claude", "claude-sonnet-4-6");
    const codex = entry("codex", "gpt-5");
    await writeFile(join(dir, "scan-cache.json"), JSON.stringify({
      version: 4,
      files: { "claude:fixture": claude, "codex:fixture": codex, "broken": { provider: "claude" } },
    }));
    await writeFile(join(dir, "litellm-rates-cache.json"), JSON.stringify({ version: 2 }));

    const cache = await readScanCache(dir);
    expect(cache).toEqual(new Map([["claude:fixture", claude], ["codex:fixture", codex]]));

    const names = await readdir(dir);
    expect(names).not.toContain("scan-cache.json");
    expect(names).toEqual(expect.arrayContaining([
      "scan-cache-antigravity.json", "scan-cache-claude.json", "scan-cache-codex.json", "scan-cache-opencode.json",
    ]));
    const claudeShard = JSON.parse(await readFile(join(dir, shard("claude")), "utf8"));
    expect(Object.keys(claudeShard.files)).toEqual(["claude:fixture"]);

    // The next cold start reads shards only and still sees the same entries.
    expect(await readScanCache(dir)).toEqual(cache);
    // Deprecated litellm cache cleanup is fire-and-forget.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(await readdir(dir)).not.toContain("litellm-rates-cache.json");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("keeps the legacy monolith when a shard cannot be written", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-scan-cache-"));
  try {
    await writeFile(join(dir, "scan-cache.json"), JSON.stringify({
      version: 4, files: { "claude:fixture": entry("claude", "claude-sonnet-4-6") },
    }));
    // A directory in place of the shard path makes the atomic rename fail.
    await mkdir(join(dir, shard("claude")));
    const cache = await readScanCache(dir);
    expect(cache).toEqual(new Map([["claude:fixture", entry("claude", "claude-sonnet-4-6")]]));
    expect(await readdir(dir)).toContain("scan-cache.json");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("defers the legacy split and never overwrites a shard written meanwhile", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-scan-cache-"));
  try {
    const claude = entry("claude", "legacy-claude");
    const codex = entry("codex", "legacy-codex");
    await writeFile(join(dir, "scan-cache.json"), JSON.stringify({
      version: 4, files: { "claude:fixture": claude, "codex:fixture": codex },
    }));
    let migrate: ((latest: Map<string, ScanCacheEntry>) => Promise<void>) | undefined;
    const cache = await readScanCache(dir, { deferMigration: (run) => { migrate = run; } });
    expect(cache).toEqual(new Map([["claude:fixture", claude], ["codex:fixture", codex]]));
    // The cold read returns without writing the split.
    expect(await readdir(dir)).toEqual(["scan-cache.json"]);
    expect(migrate).toBeTypeOf("function");

    // A newer scan commits the claude shard before the deferred split runs.
    const newer = { ...entry("claude", "newer-claude"), fingerprint: "newer" };
    await writeProviderScanCache(dir, new Map([["claude:fixture", newer]]), "claude");
    await migrate!(cache);

    expect(await readdir(dir)).not.toContain("scan-cache.json");
    const reread = await readScanCache(dir);
    expect(reread.get("claude:fixture")).toEqual(newer);
    expect(reread.get("codex:fixture")).toEqual(codex);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("imports a legacy fallback for a corrupt shard and keeps it while deferred", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-scan-cache-"));
  try {
    const claude = entry("claude", "legacy-claude");
    await writeFile(join(dir, shard("claude")), JSON.stringify({ version: 3, files: {} }));
    await writeFile(join(dir, "scan-cache.json"), JSON.stringify({
      version: 4, files: { "claude:fixture": claude },
    }));
    let migrate: ((latest: Map<string, ScanCacheEntry>) => Promise<void>) | undefined;
    const cache = await readScanCache(dir, { deferMigration: (run) => { migrate = run; } });
    expect(cache.get("claude:fixture")).toEqual(claude);
    // A corrupt shard must not let the fallback disappear before a rewrite.
    expect(await readdir(dir)).toContain("scan-cache.json");
    await migrate!(cache);
    expect(await readdir(dir)).not.toContain("scan-cache.json");
    const written = JSON.parse(await readFile(join(dir, shard("claude")), "utf8"));
    expect(written.files["claude:fixture"].fingerprint).toBe(claude.fingerprint);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("retires a leftover monolith once every shard is valid", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-scan-cache-"));
  try {
    const cache = new Map<string, ScanCacheEntry>([["claude:fixture", entry("claude", "claude-sonnet-4-6")]]);
    await writeScanCache(dir, cache);
    expect(await readdir(dir)).not.toContain("scan-cache.json");
    // Simulate a crash after the split but before unlink: the next read only
    // stats the file and retires it without parsing it again.
    await writeFile(join(dir, "scan-cache.json"), "not json");
    expect(await readScanCache(dir)).toEqual(cache);
    expect(await readdir(dir)).not.toContain("scan-cache.json");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ignores an empty -wal in the SQLite fingerprint but tracks a non-empty one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-fingerprint-"));
  try {
    const file = join(dir, "opencode.db");
    const wal = `${file}-wal`;
    await writeFile(file, "sqlite");
    const absent = await fileFingerprint(file, true);

    // Opening a database read-only can recreate a 0-byte `-wal`; the fingerprint
    // must not change, or every unchanged database is rescanned forever.
    await writeFile(wal, "");
    expect(await fileFingerprint(file, true)).toBe(absent);
    await rm(wal);
    await writeFile(wal, "");
    await utimes(wal, new Date(1_000), new Date(1_000));
    expect(await fileFingerprint(file, true)).toBe(absent);

    // A non-empty WAL still carries its own identity...
    await writeFile(wal, "frame-1");
    const nonEmpty = await fileFingerprint(file, true);
    expect(nonEmpty).not.toBe(absent);
    // ...and truncating it back to zero must change the fingerprint again.
    await writeFile(wal, "");
    const truncated = await fileFingerprint(file, true);
    expect(truncated).not.toBe(nonEmpty);
    expect(truncated).toBe(absent);
    // A non-SQLite file never looks at a `-wal` at all.
    expect(await fileFingerprint(file, false)).not.toContain("|");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
