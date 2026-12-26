// Adapted from T3 Code (MIT), Copyright (c) 2026 T3 Tools Inc.
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { normalizeModelId } from "../../../shared/modelNormalize";
import { totalTokens, type UsageRecord } from "../../../shared/types";

type FieldValue = number | bigint | Uint8Array;
type Fields = Map<number, FieldValue[]>;

function fields(bytes: Uint8Array): Fields {
  let offset = 0;
  const result: Fields = new Map();
  const varint = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const byte = bytes[offset++];
      if (byte === undefined || (shift === 63n && byte > 1)) {
        throw new Error("Invalid Antigravity protobuf varint");
      }
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) {
        return value > BigInt(Number.MAX_SAFE_INTEGER) ? value : Number(value);
      }
    }
    throw new Error("Invalid Antigravity protobuf varint");
  };
  while (offset < bytes.length) {
    const tag = varint();
    if (typeof tag !== "number") throw new Error("Invalid protobuf field");
    const number = Math.floor(tag / 8);
    const wire = tag % 8;
    if (number === 0) throw new Error("Invalid protobuf field");
    let value: FieldValue;
    if (wire === 0) {
      value = varint();
    } else if (wire === 1 || wire === 5 || wire === 2) {
      const length = wire === 2 ? varint() : wire === 1 ? 8 : 4;
      if (typeof length !== "number") throw new Error("Invalid protobuf field length");
      if (length > bytes.length - offset) throw new Error("Truncated protobuf field");
      value = bytes.subarray(offset, offset + length);
      offset += length;
      if (wire !== 2) continue;
    } else {
      throw new Error("Unsupported protobuf wire type");
    }
    const entries = result.get(number) ?? [];
    entries.push(value);
    result.set(number, entries);
  }
  return result;
}

const numberAt = (value: Fields, key: number) => {
  const entry = value.get(key)?.[0];
  return typeof entry === "number" ? entry : 0;
};
const bytesAt = (value: Fields, key: number) => {
  const entry = value.get(key)?.[0];
  return entry instanceof Uint8Array ? entry : undefined;
};
const nested = (value: Fields, key: number) => {
  const bytes = bytesAt(value, key);
  return bytes === undefined ? new Map<number, FieldValue[]>() : fields(bytes);
};
const textAt = (value: Fields, key: number) => {
  const bytes = bytesAt(value, key);
  return bytes === undefined ? "" : new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
};
const timestamp = (value: Fields) => {
  const seconds = numberAt(value, 1);
  return seconds > 0 ? seconds * 1000 + Math.floor(numberAt(value, 2) / 1_000_000) : null;
};

// Offline fallback for records without names. New names are learned from the scanned metadata.
const MODEL_IDS: Record<number, string> = {
  246: "gemini-2.5-pro",
  312: "gemini-2.5-flash",
  313: "gemini-2.5-flash-thinking",
  329: "gemini-2.5-flash-thinking",
  330: "gemini-2.5-flash-lite",
  281: "claude-sonnet-4",
  282: "claude-sonnet-4",
  290: "claude-opus-4",
  291: "claude-opus-4",
  333: "claude-sonnet-4-5",
  334: "claude-sonnet-4-5",
  340: "claude-haiku-4-5",
  341: "claude-haiku-4-5",
  342: "gpt-oss-120b-medium",
  1026: "claude-opus-4-6",
  1035: "claude-sonnet-4-6",
  1016: "gemini-3.1-pro",
  1036: "gemini-3.1-pro",
  1037: "gemini-3.1-pro",
  1018: "gemini-3-flash-preview",
  1084: "gemini-3-flash-preview",
  1047: "gemini-3-flash-preview",
  1020: "gemini-3.5-flash-medium",
  1021: "gemini-3.1-flash-image",
  1050: "gemini-3.1-flash-lite",
  1071: "gemini-3.6-flash-high",
  1072: "gemini-3.6-flash-medium",
  1073: "gemini-3.6-flash-low",
  1132: "gemini-3.5-flash-high",
  1133: "gemini-3.5-flash-high",
  1187: "gemini-3.5-flash-extra-low",
  1196: "gemini-3.6-flash",
  1266: "gemini-3.6-flash",
  1298: "gemini-3.7-flash-high",
  1299: "gemini-3.7-flash-medium",
  1300: "gemini-3.7-flash-low",
  1301: "gemini-3.7-flash-tiered",
  1318: "gemini-3.8-flash-high",
  1319: "gemini-3.8-flash-medium",
  1320: "gemini-3.8-flash-low",
  1322: "gemini-3.8-flash-tiered",
  1401: "claude-opus-5-5",
  1402: "claude-opus-5-5",
  1404: "claude-sonnet-5-5",
  1417: "gemini-4-argon",
  1418: "gemini-4-argon",
  1419: "gemini-4-argon",
  1427: "gemini-4-carbon",
  1437: "gemini-4-carbon",
  1438: "gemini-4-carbon",
  1525: "gemini-4-hydrogen",
  1526: "gemini-4-hydrogen",
  1527: "gemini-4-hydrogen",
  1528: "gemini-4-hydrogen",
  1530: "gemini-4-hydrogen",
  1532: "gemini-4-neon",
  1533: "gemini-4-neon",
  1534: "gemini-4-neon",
  1535: "gemini-4-neon",
  1537: "gemini-pro-orchestrator-neon",
  1556: "gemini-4-helium",
  1557: "gemini-4-helium",
  1559: "gemini-4-helium",
  1669: "gemini-4-hydrogen",
};

// Effort and routing variants share the base model's price.
export const antigravityRateModel = (model: string) => {
  const normalized = normalizeModelId("antigravity", model);
  return normalized === "gemini-3-flash" ? "gemini-3-flash-preview" : normalized;
};

function modelName(name: string): string {
  const normalized = name
    .toLowerCase()
    .replace(/\s*\(([^)]*)\)\s*$/, "-$1")
    .replace(/\s+/g, "-");
  return normalized.startsWith("claude-")
    ? normalized.replace(/^claude-(\d+(?:\.\d+)?)-(sonnet|opus|haiku)/, "claude-$2-$1")
        .replaceAll(".", "-")
    : normalized;
}

function isConcreteModel(model: string): boolean {
  return /^(?:gemini-(?:\d|(?:neon|carbon|hydrogen|helium|argon)(?:-|$))|claude-(?:sonnet|opus|haiku)-\d|gpt-)/.test(model) &&
    !/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model);
}

interface Metadata {
  model: string;
  modelId: number;
  timestampMs: number | null;
  usages: Fields[];
}

function metadata(bytes: Uint8Array, step: boolean): Metadata {
  const root = fields(bytes);
  if (!step && bytesAt(root, 1) === undefined) {
    throw new Error("Missing Antigravity generation metadata");
  }
  const data = step ? root : nested(root, 1);
  const model = step ? nested(data, 24) : data;
  const usage = bytesAt(data, step ? 9 : 4);
  // Copy before retaining decoded usage so a subarray cannot pin the whole SQLite row.
  const primaryUsage = usage === undefined ? undefined : fields(usage.slice());
  const usages = primaryUsage === undefined ? [] : [primaryUsage];
  for (const retry of data.get(step ? 28 : 17) ?? []) {
    if (!(retry instanceof Uint8Array)) throw new Error("Invalid retry metadata");
    const retryUsage = bytesAt(fields(retry), 2);
    if (retryUsage !== undefined) usages.push(fields(retryUsage.slice()));
  }
  const names = [textAt(model, step ? 12 : 19), textAt(model, step ? 8 : 21)].map(modelName);
  return {
    model:
      names.find(isConcreteModel) ?? names.find((name) => name && !/^model[_-]/.test(name)) ?? "",
    modelId:
      numberAt(model, step ? 1 : 3) || (primaryUsage === undefined ? 0 : numberAt(primaryUsage, 1)),
    timestampMs: step
      ? (timestamp(nested(data, 8)) ?? timestamp(nested(data, 1)))
      : timestamp(nested(nested(data, 9), 4)),
    usages,
  };
}

function blob(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new Error("Invalid Antigravity metadata blob");
  return value;
}

interface UsageCandidate {
  record: UsageRecord;
  modelQuality: number;
  keys: readonly string[];
  timestampQuality: number;
}

type Entry = { idx: number; entry: Metadata };
type ModelObservation = [modelId: number, model: string | null];
const unknownModel = (id: number) => id > 0 ? `antigravity-model-${id}` : "antigravity-unknown";

function rememberModel(models: Map<number, string | null>, id: number, model: string | null) {
  const normalized = model === null ? null : antigravityRateModel(model);
  const previous = models.get(id);
  models.set(id, previous === undefined || previous === normalized ? normalized : null);
}

function usageRecords(
  sessionId: string,
  generations: Entry[],
  steps: Entry[],
  trajectoryTimestamp: number | null,
  fallbackTimestamp: number,
): UsageRecord[] {
  const records: UsageRecord[] = [];
  const generationModels = new Map(generations.map(({ idx, entry }) => [idx, entry]));
  for (const [source, entries] of [["step", steps], ["generation", generations]] as const) {
    for (const [index, { idx, entry }] of entries.entries()) {
      for (const [usageIndex, usage] of entry.usages.entries()) {
        const modelId = numberAt(usage, 1) || entry.modelId;
        const generation = source === "step" ? generationModels.get(idx) : undefined;
        // A retry can use a different model than its enclosing generation or step.
        const matches = (item: Metadata) => modelId === 0 || item.modelId === modelId;
        const name = matches(entry) && entry.model ? entry.model
          : generation && matches(generation) ? generation.model : "";
        const outputTokens = Math.max(numberAt(usage, 3), numberAt(usage, 9) + numberAt(usage, 10));
        const totals = {
          uncachedInputTokens: numberAt(usage, 2),
          cachedInputTokens: numberAt(usage, 5),
          cacheCreationTokens: numberAt(usage, 4),
          outputTokens,
          reasoningTokens: Math.min(outputTokens, numberAt(usage, 9)),
        };
        if (totalTokens(totals) === 0) continue;
        const keys = [11, 12, 7].flatMap((key) => {
          const id = textAt(usage, key);
          return id ? [`antigravity:${key}:${id}`] : [];
        });
        records.push({
          provider: "antigravity",
          sessionId,
          timestampMs: entry.timestampMs ?? trajectoryTimestamp ?? fallbackTimestamp,
          model: name || unknownModel(modelId),
          totals,
          reportedCostUsd: null,
          speed: "standard",
          dedupeKey: keys[0] ?? `antigravity:${sessionId}:${source}:${index}:${usageIndex}`,
          antigravity: {
            modelId,
            modelQuality: isConcreteModel(name) ? 4 : name ? 1 : 0,
            keys,
            timestampQuality: entry.timestampMs !== null ? 2 : trajectoryTimestamp !== null ? 1 : 0,
          },
        });
      }
    }
  }
  return records;
}

/**
 * Losslessly collapse intra-file duplicate records (e.g. matching step and
 * generation rows) before writing the scan cache. Only collapses a connected
 * component when cross-file model resolution is guaranteed invariant; returns
 * the original array reference unchanged when nothing collapses.
 */
export function compactAntigravityRecords(records: UsageRecord[]): UsageRecord[] {
  if (records.length <= 1) return records;
  const parent = records.map((_, index) => index);
  const size = records.map(() => 1);
  const find = (index: number): number => {
    let root = index;
    while (parent[root]! !== root) root = parent[root]!;
    while (index !== root) {
      const next = parent[index]!;
      parent[index] = root;
      index = next;
    }
    return root;
  };
  const union = (left: number, right: number) => {
    let a = find(left);
    let b = find(right);
    if (a === b) return;
    if (size[a]! < size[b]!) [a, b] = [b, a];
    parent[b] = a;
    size[a] = size[a]! + size[b]!;
  };
  const identities = new Map<string, number>();
  for (let index = 0; index < records.length; index++) {
    const keys = records[index]!.antigravity?.keys;
    if (!keys?.length) continue;
    for (const key of keys) {
      const existing = identities.get(key);
      if (existing !== undefined) union(index, existing);
      identities.set(key, index);
    }
  }
  const components = new Map<number, number[]>();
  for (let index = 0; index < records.length; index++) {
    const root = find(index);
    const list = components.get(root);
    if (list) list.push(index);
    else components.set(root, [index]);
  }
  if (components.size === records.length) return records;

  const canCollapse = (indices: readonly number[]): boolean => {
    let concrete = false;
    let sharedModelId = 0;
    let zeroIdNamed = false;
    for (const index of indices) {
      const ag = records[index]!.antigravity;
      if (!ag) return false;
      if (ag.modelQuality === 4) {
        concrete = true;
        continue;
      }
      if (ag.modelId > 0) {
        if (sharedModelId !== 0 && sharedModelId !== ag.modelId) return false;
        sharedModelId = ag.modelId;
      } else if (ag.modelQuality > 0) {
        zeroIdNamed = true;
      }
    }
    if (concrete) return true;
    return !(sharedModelId > 0 && zeroIdNamed);
  };

  let collapsed = false;
  const emitted: { owner: number; record: UsageRecord }[] = [];
  for (const indices of components.values()) {
    if (indices.length === 1 || !canCollapse(indices)) {
      for (const index of indices) emitted.push({ owner: index, record: records[index]! });
      continue;
    }
    collapsed = true;
    const first = records[indices[0]!]!;
    let bestModel = first;
    let bestModelQuality = first.antigravity!.modelQuality;
    let bestModelId = first.antigravity!.modelId;
    let bestTime = first;
    let bestTimeQuality = first.antigravity!.timestampQuality;
    const totals = { ...first.totals };
    const keys = new Set<string>(first.antigravity!.keys);

    for (let i = 1; i < indices.length; i++) {
      const candidate = records[indices[i]!]!;
      const ag = candidate.antigravity!;
      if (ag.modelQuality > bestModelQuality) {
        bestModel = candidate;
        bestModelQuality = ag.modelQuality;
        bestModelId = ag.modelId;
      } else if (ag.modelQuality === bestModelQuality && bestModelId === 0 && ag.modelId > 0) {
        bestModelId = ag.modelId;
      }
      if (ag.timestampQuality > bestTimeQuality ||
        (ag.timestampQuality === bestTimeQuality && candidate.timestampMs < bestTime.timestampMs)) {
        bestTime = candidate;
        bestTimeQuality = ag.timestampQuality;
      }
      totals.uncachedInputTokens = Math.max(totals.uncachedInputTokens, candidate.totals.uncachedInputTokens);
      totals.cachedInputTokens = Math.max(totals.cachedInputTokens, candidate.totals.cachedInputTokens);
      totals.cacheCreationTokens = Math.max(totals.cacheCreationTokens, candidate.totals.cacheCreationTokens);
      totals.outputTokens = Math.max(totals.outputTokens, candidate.totals.outputTokens);
      totals.reasoningTokens = Math.max(totals.reasoningTokens, candidate.totals.reasoningTokens);
      for (const key of ag.keys) keys.add(key);
    }

    emitted.push({
      owner: indices[0]!,
      record: {
        ...first,
        model: bestModel.model,
        timestampMs: bestTime.timestampMs,
        totals,
        antigravity: {
          modelId: bestModelId,
          modelQuality: bestModelQuality,
          timestampQuality: bestTimeQuality,
          keys: [...keys],
        },
      },
    });
  }
  if (!collapsed) return records;
  return emitted.sort((a, b) => a.owner - b.owner).map((item) => item.record);
}

/** Resolve models and all identity aliases across cached scans before applying the time window. */
export function mergeAntigravityRecords(
  records: UsageRecord[],
  cutoffMs = -Infinity,
  observations: readonly ModelObservation[] = [],
): UsageRecord[] {
  const models = new Map<number, string | null>();
  for (const [id, model] of observations) rememberModel(models, id, model);
  const identities = new Map<string, number>();
  const groups: Array<UsageCandidate & { parent: number; size: number; owner: number }> = [];
  const find = (index: number): number => {
    let root = index;
    while (groups[root]!.parent !== root) root = groups[root]!.parent;
    while (index !== root) {
      const parent = groups[index]!.parent;
      groups[index]!.parent = root;
      index = parent;
    }
    return root;
  };
  const merge = (left: number, right: number) => {
    let a = find(left);
    let b = find(right);
    if (a === b) return;
    if (groups[a]!.size < groups[b]!.size) [a, b] = [b, a];
    const target = groups[a]!;
    const source = groups[b]!;
    const first = target.owner < source.owner ? target : source;
    const bestModel = source.modelQuality === target.modelQuality ? first
      : source.modelQuality > target.modelQuality ? source : target;
    const bestTime = source.timestampQuality > target.timestampQuality ||
      (source.timestampQuality === target.timestampQuality &&
        source.record.timestampMs < target.record.timestampMs)
      ? source : target;
    const x = target.record.totals;
    const y = source.record.totals;
    target.record = {
      ...first.record,
      model: bestModel.record.model,
      timestampMs: bestTime.record.timestampMs,
      totals: {
        uncachedInputTokens: Math.max(x.uncachedInputTokens, y.uncachedInputTokens),
        cachedInputTokens: Math.max(x.cachedInputTokens, y.cachedInputTokens),
        cacheCreationTokens: Math.max(x.cacheCreationTokens, y.cacheCreationTokens),
        outputTokens: Math.max(x.outputTokens, y.outputTokens),
        reasoningTokens: Math.max(x.reasoningTokens, y.reasoningTokens),
      },
    };
    target.timestampQuality = bestTime.timestampQuality;
    target.modelQuality = bestModel.modelQuality;
    target.owner = first.owner;
    target.size += source.size;
    source.parent = a;
  };
  for (const { antigravity, ...record } of records) {
    let candidate: UsageCandidate = {
      record, modelQuality: 0, keys: [], timestampQuality: 0,
    };
    if (antigravity) {
      const { modelId, modelQuality, keys, timestampQuality } = antigravity;
      const learned = models.get(modelId);
      const fallback = learned === null ? undefined : MODEL_IDS[modelId];
      const model = (modelQuality === 4 ? record.model : "") || learned || fallback ||
        (modelQuality === 1 ? record.model : unknownModel(modelId));
      candidate = {
        record: { ...record, model },
        modelQuality: modelQuality === 4 ? 4 : learned ? 3 : fallback ? 2 : modelQuality,
        keys,
        timestampQuality,
      };
    }
    const index = groups.length;
    groups.push({ ...candidate, parent: index, size: 1, owner: index });
    for (const key of candidate.keys) {
      const existing = identities.get(key);
      if (existing !== undefined) merge(index, existing);
      identities.set(key, index);
    }
  }
  return groups.flatMap(({ parent, record }, index) => {
    if (parent !== index || record.timestampMs < cutoffMs) return [];
    const rateModel = record.rateModel ?? antigravityRateModel(record.model);
    return [rateModel === record.model ? record : { ...record, rateModel }];
  });
}

/** Unfiltered cache payload. Model observations include metadata rows with no tokens. */
export async function scanAntigravityDatabase(
  filePath: string,
): Promise<{ records: UsageRecord[]; models: ModelObservation[] }> {
  const { mtimeMs } = await stat(filePath);
  const db = new DatabaseSync(filePath, { readOnly: true });
  let generations: Entry[];
  let steps: Entry[];
  let trajectoryTimestamp: number | null = null;
  try {
    db.exec("PRAGMA busy_timeout = 100; BEGIN");
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    if (!tables.has("gen_metadata") && !tables.has("steps")) return { records: [], models: [] };
    const readMetadata = (step: boolean): Entry[] => {
      const table = step ? "steps" : "gen_metadata";
      if (!tables.has(table)) return [];
      const column = step ? "metadata" : "data";
      // Stream rows in rowid order: generation rows can carry megabytes of
      // context, so decoding each row in place avoids holding a page of raw
      // BLOBs in an array. Only the projected usage fields are retained.
      const query = db.prepare(`
        SELECT idx, ${column} AS data FROM ${table} ORDER BY rowid
      `);
      const entries: Entry[] = [];
      for (const row of query.iterate()) {
        if (step && row.data === null) continue;
        if (typeof row.idx !== "number") throw new Error("Invalid Antigravity metadata index");
        entries.push({ idx: row.idx, entry: metadata(blob(row.data), step) });
      }
      return entries.sort((a, b) => a.idx - b.idx);
    };
    generations = readMetadata(false);
    if (tables.has("trajectory_metadata_blob")) {
      for (const row of db.prepare("SELECT data FROM trajectory_metadata_blob").iterate()) {
        trajectoryTimestamp = timestamp(nested(fields(blob(row.data)), 2));
        if (trajectoryTimestamp !== null) break;
      }
    }
    steps = readMetadata(true);
  } finally {
    db.close();
  }
  const models = new Map<number, string | null>();
  for (const entries of [generations, steps]) {
    for (const { entry } of entries) {
      if (entry.modelId > 0 && isConcreteModel(entry.model)) {
        rememberModel(models, entry.modelId, entry.model);
      }
    }
  }
  return {
    records: compactAntigravityRecords(usageRecords(
      basename(filePath, ".db") || basename(filePath),
      generations, steps, trajectoryTimestamp, mtimeMs,
    )),
    models: [...models],
  };
}

export async function readAntigravityDatabase(filePath: string, cutoffMs?: number): Promise<UsageRecord[]> {
  const { records, models } = await scanAntigravityDatabase(filePath);
  return mergeAntigravityRecords(records, cutoffMs, models);
}
