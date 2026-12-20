import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { buildModelsDevSnapshot, type SnapshotRate } from "../src/main/usage/modelsDev";

// A purely synthetic catalog: the shapes matter (read-only, declared write, flat
// array, context tier, v1 ladder, partial v2 ladder), the numbers do not
// describe any real vendor.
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
      "v1-tiers": {
        id: "v1-tiers",
        canonical_id: "deepseek/v1-tiers",
        cost: {
          input: 10,
          output: 20,
          cache_read: 1,
          cache_write: 2,
          context_over_200k: { input: 15, output: 30 },
          tiers: [{ tier: { type: "context", size: 300000 }, input: 30, output: 60 }],
        },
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
      // A ladder whose upper band moves one side only, plus a regional special
      // that must never become a global context tier.
      "v2-ladder": {
        id: "v2-ladder",
        canonical_id: "anthropic/v2-ladder",
        cost: {
          text: {
            input: {
              price: 3,
              cache: { read: 0.3, write: { "5m": 3.75, "1h": 6 } },
              overrides: [
                // Only restates the 5m write price; 1h must survive the merge.
                { when: { context: { gt: 100000 } }, price: 6, cache: { write: { "5m": 7 } } },
                { when: { region: { in: ["us"] } }, price: 99 },
              ],
            },
            output: {
              price: 15,
              overrides: [{ when: { context: { gt: 200000 } }, price: 30 }],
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
      "object-factor": {
        id: "object-factor",
        canonical_id: "openai/object-factor",
        cost: {
          text: { input: { price: 1 }, output: { price: 2 } },
          multipliers: [
            { when: { utc_hours: { gte: "14:00" } }, factor: { text: { input: 0.5, output: 0.5 } } },
            { when: { region: { in: ["eu"] } }, factor: 2 },
          ],
        },
      },
      // Two aliases of one canonical id at the same price share a row; a
      // differently priced variant must not void the shared canonical key.
      "gpt-alias-a": { id: "gpt-alias-a", canonical_id: "openai/gpt-shared", cost: cost(5, 10) },
      "gpt-alias-b": { id: "gpt-alias-b", canonical_id: "openai/gpt-shared", cost: cost(5, 10) },
      "gpt-variant": { id: "gpt-variant", canonical_id: "openai/gpt-shared", cost: cost(9, 18) },
      // An exact first-party id must never be overridden by another model's
      // canonical slug of the same name.
      "gpt-pointer": { id: "gpt-pointer", canonical_id: "openai/gpt-target", cost: cost(3, 6) },
      "gpt-target": { id: "gpt-target", canonical_id: "openai/gpt-elsewhere", cost: cost(2, 4) },
    },
  },
};

function cost(input: number, output: number) {
  return { text: { input: { price: input }, output: { price: output } } };
}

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
  it("generates the same v8 rows as the runtime builder from a stubbed catalogue", async () => {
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
      expect(generated.version).toBe(8);
      expect(Number.isFinite(Date.parse(generated.fetchedAt))).toBe(true);
      expect(generated.fetchedAt).toBe(runtime.fetchedAt);

      const row = (key: string): SnapshotRate => generated.rates.rows[generated.rates.keys[key]];
      const index = (key: string): number | undefined => generated.rates.keys[key];

      // v7 stores only declared cache prices.
      expect(row("deepseek/read-only")).toEqual({ i: 10, o: 20, r: 1 });
      expect(row("openai/flat-array")).toEqual({ i: 40, o: 80, r: 10 });
      expect(row("anthropic/write-declared")).toMatchObject({ i: 30, o: 150, r: 3, w: 37.5, w1: 60 });
      expect(row("anthropic/write-declared").t?.[0]).toMatchObject({
        n: 200000, i: 60, o: 300, r: 6, w: 75, w1: 120,
      });

      // A v1 ladder keeps its flat cache fields and ignores the legacy
      // `context_over_200k` shortcut once a real context tier exists.
      expect(row("deepseek/v1-tiers")).toEqual({
        i: 10, o: 20, r: 1, w: 2, w1: 2,
        t: [{ n: 300000, i: 30, o: 60, r: 1, w: 2, w1: 2 }],
      });

      // A v2 ladder inherits the neighbouring band and drops the regional special;
      // a band that only restates 5m keeps the inherited 1h write price.
      expect(row("anthropic/v2-ladder").t).toEqual([
        { n: 200000, i: 6, o: 30, r: 0.3, w: 3.75, w1: 6 },
        { n: 100000, i: 6, o: 15, r: 0.3, w: 7, w1: 6 },
      ]);

      // An object `factor.text` folds to a scalar; an unevaluable rule is dropped.
      expect(row("openai/object-factor").m).toEqual([
        { when: { utc_hours: { gte: "14:00" } }, factor: 0.5 },
      ]);

      // Identical prices share one row instead of voiding each other's alias.
      expect(index("openai/gpt-alias-a")).toBe(index("openai/gpt-alias-b"));
      // The shared canonical slug is ambiguous across price variants, so no bare
      // shorthand is published for it.
      expect(index("gpt-shared")).toBeUndefined();
      expect(index("openai/gpt-shared")).toBeUndefined();
      // An exact first-party id beats another model's canonical alias.
      expect(index("gpt-target")).toBe(index("openai/gpt-target"));
      expect(row("gpt-target")).toMatchObject({ i: 2, o: 4 });
      expect(index("gpt-pointer")).toBe(index("openai/gpt-pointer"));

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
