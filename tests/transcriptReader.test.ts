import { appendFile, mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { JsonlCheckpoint } from "../src/main/usage/readerContract";
import { readJsonl, readJsonlIncremental } from "../src/main/usage/transcriptReader";

test("streams UTF-8 JSONL, tolerates framing damage, and propagates I/O errors", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-jsonl-"));
  try {
    const file = join(dir, "transcript.jsonl");
    // The first Chinese character crosses the default 64 KiB file-stream boundary.
    const value = `${"a".repeat(65_531)}你`;
    await writeFile(file, `\uFEFF"${value}"\r\nbroken\r\n42`);
    const values: unknown[] = [];
    await readJsonl(file, (entry) => values.push(entry));
    expect(values).toEqual([value, 42]);
    await expect(readJsonl(join(dir, "missing"), () => {})).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("splits on LF bytes so a BOM, CRLF and a multibyte char straddling the chunk boundary survive", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-jsonl-"));
  try {
    const file = join(dir, "transcript.jsonl");
    // Place 你 exactly across the incremental reader's 256 KiB window: its first
    // byte lands in chunk one and the continuation bytes in chunk two. BOM is 3
    // bytes, quote 1.
    const boundary = 256 * 1024;
    const value = `${"a".repeat(boundary - 3 - 1 - 1)}你`;
    await writeFile(file, `\uFEFF"${value}"\r\n42\r\n`);
    const result = await read(file);
    expect(result.committed).toEqual([value, 42]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

interface IncrementalResult {
  mode: "replace" | "append";
  checkpoint: JsonlCheckpoint;
  committed: unknown[];
  provisional: unknown[];
}

async function read(file: string, checkpoint?: JsonlCheckpoint): Promise<IncrementalResult> {
  const committed: unknown[] = [];
  const provisional: unknown[] = [];
  const result = await readJsonlIncremental(file, checkpoint, {
    visit: (value) => committed.push(value),
    visitProvisional: (value) => provisional.push(value),
    reset: () => {
      committed.length = 0;
      provisional.length = 0;
    },
  });
  return { ...result, committed, provisional };
}

test("resumes at the last LF and rereads whole after a truncation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-jsonl-"));
  try {
    const file = join(dir, "transcript.jsonl");
    await writeFile(file, '{"n":1}\n{"n":2}\n');
    const first = await read(file);
    expect(first.mode).toBe("replace");
    expect(first.committed).toEqual([{ n: 1 }, { n: 2 }]);
    expect(first.provisional).toEqual([]);
    expect(first.checkpoint.byteOffset).toBe(Buffer.byteLength('{"n":1}\n{"n":2}\n'));
    expect(first.checkpoint.size).toBe(first.checkpoint.byteOffset);

    await appendFile(file, '{"n":3}\n');
    const second = await read(file, first.checkpoint);
    expect(second.mode).toBe("append");
    expect(second.committed).toEqual([{ n: 3 }]);
    expect(second.provisional).toEqual([]);

    await truncate(file, 5);
    const third = await read(file, second.checkpoint);
    expect(third.mode).toBe("replace");
    expect(third.committed).toEqual([]);
    expect(third.provisional).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("never commits the unterminated tail and re-reads it from the last LF", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-jsonl-"));
  try {
    const file = join(dir, "transcript.jsonl");
    await writeFile(file, '{"n":1}\n{"n":2}');
    const first = await read(file);
    expect(first.mode).toBe("replace");
    expect(first.committed).toEqual([{ n: 1 }]);
    expect(first.provisional).toEqual([{ n: 2 }]);
    expect(first.checkpoint.byteOffset).toBe(Buffer.byteLength('{"n":1}\n'));

    await appendFile(file, "\n");
    const second = await read(file, first.checkpoint);
    expect(second.mode).toBe("append");
    expect(second.committed).toEqual([{ n: 2 }]);
    expect(second.provisional).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("falls back to a full read when the committed prefix or the file identity changed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-jsonl-"));
  try {
    const file = join(dir, "transcript.jsonl");
    await writeFile(file, '{"aaaa":1}\n{"bbbb":2}\n');
    const first = await read(file);
    expect(first.mode).toBe("replace");

    // Same size, but the last 64 bytes before the boundary changed.
    await writeFile(file, '{"aaaa":1}\n{"cccc":2}\n');
    const rewritten = await read(file, first.checkpoint);
    expect(rewritten.mode).toBe("replace");
    expect(rewritten.committed).toEqual([{ aaaa: 1 }, { cccc: 2 }]);

    // A different (actually copied) file never resumes from another file's offset.
    const copy = join(dir, "copy.jsonl");
    await writeFile(copy, '{"aaaa":1}\n{"bbbb":2}\n{"c":3}\n');
    const other = await read(copy, first.checkpoint);
    expect(other.mode).toBe("replace");
    expect(other.committed).toEqual([{ aaaa: 1 }, { bbbb: 2 }, { c: 3 }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rereads a same-size rewrite even when the last committed hash is intact", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-jsonl-"));
  try {
    const file = join(dir, "transcript.jsonl");
    // The edited tag sits far before the last 64 committed bytes, so only the
    // strict size check can catch this same-size overwrite.
    const early = (tag: string) => JSON.stringify({ tag, pad: "x".repeat(120) });
    await writeFile(file, `${early("old")}\n{"tag":"last"}\n`);
    const first = await read(file);
    expect(first.mode).toBe("replace");

    await writeFile(file, `${early("new")}\n{"tag":"last"}\n`);
    const second = await read(file, first.checkpoint);
    expect(second.mode).toBe("replace");
    expect(second.committed[0]).toMatchObject({ tag: "new" });
    expect(second.committed[1]).toEqual({ tag: "last" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
