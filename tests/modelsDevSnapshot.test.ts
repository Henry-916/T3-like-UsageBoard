import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { buildModelsDevSnapshot, type SnapshotRate } from "../src/main/usage/modelsDev";

// A purely synthetic catalog: the shapes matter (read-only, declared write, flat
// array, context tier), the numbers do not describe any real vendor.
const catalog = {
  deepseek: {
    models: {
      "read-only": {
        id: "read-only",
        canonical_id: "deepseek/read-only",
        release_date: "2026-01-01",
        modalities: { output: ["text"] },
        cost: { text: { input: { price: 10, cache: { read: 1 } }, output: { price: 20 } } },
      },
    },
  },
  anthropic: {
    models: {
      "write-declared": {
        id: "write-declared",
        canonical_id: "anthropic/write-declared",
        release_date: "2026-02-01",
        modalities: { output: ["text"] },
        cost: {
          text: {
            input: {
              price: 30,
              cache: { read: 3, write: { "5m": 37.5, "1h": 60 } },
              overrides: [{
                when: { context: { gt: 200000 } },
                price: 60,
                cache: { read: 6, write: { "5m": 75, "1h": 120 } },
              }],
            },
            output: {
              price: 150,
              overrides: [{ when: { context: { gt: 200000 } }, price: 300 }],
            },
          },
        },
      },
    },
  },
  openai: {
    models: {
      "flat-array": {
        id: "flat-array",
        canonical_id: "openai/flat-array",
        release_date: "2026-03-01",
        modalities: { output: ["text"] },
        cost: [{ input: 40, output: 80, cache: { read: 10 } }],
      },
    },
  },
};

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [
      key, canonical((value as Record<string, unknown>)[key]),
    ]));
  }
  return value;
}

/** The v6 generator filled absent cache prices with the input price; v7 omits them. */
function legacyRate(row: SnapshotRate) {
  return {
    ...row,
    r: row.r ?? row.i,
    w: row.w ?? row.i,
    w1: row.w1 ?? row.w ?? row.i,
    ...(row.t ? {
      t: row.t.map((tier) => ({
        ...tier,
        r: tier.r ?? tier.i,
        w: tier.w ?? tier.i,
        w1: tier.w1 ?? tier.w ?? tier.i,
      })),
    } : {}),
  };
}

describe("bundled snapshot generator", () => {
  it("generates the same v7 rows as the runtime builder from a stubbed catalogue", async () => {
    const root = await mkdtemp(join(tmpdir(), "models-dev-generator-"));
    try {
      const scriptDir = join(root, "scripts");
      const resources = join(root, "resources");
      await mkdir(scriptDir, { recursive: true });
      await mkdir(resources, { recursive: true });
      // Run the unchanged production script from a temporary copy rooted beside
      // a real `resources` directory, with only its network call stubbed.
      await copyFile(resolve("scripts/update-models-dev.mjs"), join(scriptDir, "update-models-dev.mjs"));
      await writeFile(join(root, "catalog.json"), JSON.stringify(catalog));
      await writeFile(join(root, "runner.mjs"), [
        'import { readFile } from "node:fs/promises";',
        'const body = await readFile(new URL("./catalog.json", import.meta.url), "utf8");',
        "globalThis.fetch = async (url) => {",
        '  if (!String(url).includes("experimental/v2.0")) throw new Error("unexpected catalogue path");',
        '  return new Response(body, { status: 200, headers: { etag: \'"synthetic"\' } });',
        "};",
        'await import("./scripts/update-models-dev.mjs");',
      ].join("\n"));
      execFileSync(process.execPath, [join(root, "runner.mjs")], { cwd: root, stdio: "pipe" });

      const generated = JSON.parse(await readFile(join(resources, "models-dev-snapshot.json"), "utf8"));
      const runtime = buildModelsDevSnapshot(catalog, {
        source: generated.source,
        fetchedAt: generated.fetchedAt,
        ...(generated.etag ? { etag: generated.etag } : {}),
      })!;

      // Same input: the script and the runtime parser must agree on everything,
      // including key derivation, adoption and preset catalog metadata.
      expect(canonical(generated)).toEqual(canonical(runtime));
      expect(generated.version).toBe(7);
      expect(Number.isFinite(Date.parse(generated.fetchedAt))).toBe(true);
      expect(generated.fetchedAt).toBe(runtime.fetchedAt);

      const row = (key: string): SnapshotRate => generated.rates.rows[generated.rates.keys[key]];

      // v7 stores only declared cache prices.
      expect(row("deepseek/read-only")).toEqual({ i: 10, o: 20, r: 1 });
      expect(row("openai/flat-array")).toEqual({ i: 40, o: 80, r: 10 });
      expect(row("anthropic/write-declared")).toMatchObject({ i: 30, o: 150, r: 3, w: 37.5, w1: 60 });
      expect(row("anthropic/write-declared").t?.[0]).toMatchObject({
        n: 200000, i: 60, o: 300, r: 6, w: 75, w1: 120,
      });

      // Same input under the old v6 fallback: the effective cache rates are
      // unchanged, so this is a storage/display change, not a billing change.
      expect(legacyRate(row("deepseek/read-only"))).toMatchObject({ r: 1, w: 10, w1: 10 });
      expect(legacyRate(row("openai/flat-array"))).toMatchObject({ r: 10, w: 40, w1: 40 });
      expect(legacyRate(row("anthropic/write-declared"))).toMatchObject({ r: 3, w: 37.5, w1: 60 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});
