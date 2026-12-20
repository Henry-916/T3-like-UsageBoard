import type { UsageRecord } from "../../../shared/types";
import { parseTimestampMs, tokenCount } from "../../../shared/types";
import type { ClaudeIncrementalRead, JsonlCheckpoint } from "../readerContract";
import { asObject, readJsonl, readJsonlIncremental } from "../transcriptReader";

function tokens(usage: Record<string, unknown>) {
  const oneHour = tokenCount(asObject(usage.cache_creation)?.ephemeral_1h_input_tokens);
  return {
    totals: {
      uncachedInputTokens: tokenCount(usage.input_tokens),
      cachedInputTokens: tokenCount(usage.cache_read_input_tokens),
      cacheCreationTokens: tokenCount(usage.cache_creation_input_tokens),
      outputTokens: tokenCount(usage.output_tokens),
      reasoningTokens: 0,
    },
    ...(oneHour > 0 ? { cacheCreation1hTokens: oneHour } : {}),
  };
}

function isModel(model: unknown): model is string {
  return typeof model === "string" && model !== "" && model !== "<synthetic>";
}

/** An empty or blank id is no id at all: `":".concat` would collide unrelated rows. */
function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function parseClaudeRecord(value: unknown): UsageRecord[] {
  const record = asObject(value);
  if (record?.type !== "assistant") return [];
  const message = asObject(record.message);
  const usage = asObject(message?.usage);
  const model = message?.model;
  const timestampMs = parseTimestampMs(record.timestamp);
  if (!usage || !isModel(model) || timestampMs === null) return [];

  const messageId = nonEmptyString(message?.id);
  const requestId = nonEmptyString(record.requestId);
  const dedupeKey =
    messageId === null && requestId === null ? null : `${messageId ?? ""}:${requestId ?? ""}`;
  const cost = record.costUSD;
  const executor: UsageRecord = {
    provider: "claude",
    model,
    timestampMs,
    sessionId: typeof record.sessionId === "string" ? record.sessionId : "",
    ...tokens(usage),
    speed: usage.speed === "fast" ? "fast" : "standard",
    // A negative report is not a price: keep it unknown instead of lowering totals.
    reportedCostUsd: typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : null,
    dedupeKey,
  };

  const records = [executor];
  if (!Array.isArray(usage.iterations)) return records;
  for (const [index, item] of usage.iterations.entries()) {
    const advisor = asObject(item);
    if (advisor?.type !== "advisor_message" || !isModel(advisor.model)) continue;
    records.push({
      provider: "claude",
      timestampMs,
      sessionId: executor.sessionId,
      speed: executor.speed,
      ...tokens(advisor),
      model: advisor.model,
      reportedCostUsd: null,
      dedupeKey: dedupeKey === null ? null : `${dedupeKey}:advisor:${index}`,
    });
  }
  return records;
}

function mergeCopies(first: UsageRecord, copy: UsageRecord): UsageRecord {
  const a = first.totals;
  const b = copy.totals;
  const oneHour = Math.max(first.cacheCreation1hTokens ?? 0, copy.cacheCreation1hTokens ?? 0);
  return {
    ...first,
    ...(oneHour > 0 ? { cacheCreation1hTokens: oneHour } : {}),
    totals: {
      uncachedInputTokens: Math.max(a.uncachedInputTokens, b.uncachedInputTokens),
      cachedInputTokens: Math.max(a.cachedInputTokens, b.cachedInputTokens),
      cacheCreationTokens: Math.max(a.cacheCreationTokens, b.cacheCreationTokens),
      outputTokens: Math.max(a.outputTokens, b.outputTokens),
      reasoningTokens: 0,
    },
    reportedCostUsd:
      first.reportedCostUsd === null || copy.reportedCostUsd === null
        ? (first.reportedCostUsd ?? copy.reportedCostUsd)
        : Math.max(first.reportedCostUsd, copy.reportedCostUsd),
  };
}

/** First copy keeps the dimensions; later copies only raise the numeric channels. */
class ClaudeRecords {
  private readonly records: UsageRecord[] = [];
  private readonly indices = new Map<string, number>();

  add(value: unknown): void {
    for (const record of parseClaudeRecord(value)) {
      if (record.dedupeKey !== null) {
        const index = this.indices.get(record.dedupeKey);
        if (index !== undefined) {
          this.records[index] = mergeCopies(this.records[index]!, record);
          continue;
        }
        this.indices.set(record.dedupeKey, this.records.length);
      }
      this.records.push(record);
    }
  }

  list(): UsageRecord[] {
    return this.records;
  }

  /** Drop everything delivered by an aborted append before the whole-file reread. */
  reset(): void {
    this.records.length = 0;
    this.indices.clear();
  }
}

/** Full read: every line, with the legacy behavior that the unterminated tail also counts. */
export async function readClaudeFile(filePath: string): Promise<UsageRecord[]> {
  const records = new ClaudeRecords();
  await readJsonl(filePath, (value) => records.add(value));
  return records.list();
}

/**
 * Byte-offset continuation. `records` only ever covers LF-terminated lines, so
 * the cache can safely append to it; the unterminated tail is returned apart as
 * `provisional` and recomputed from the same offset on the next read. A tail that
 * completes, changes, shrinks or turns invalid therefore replaces the old
 * provisional rows instead of stacking another copy onto committed history.
 */
export async function readClaudeFileIncremental(
  filePath: string,
  checkpoint?: JsonlCheckpoint,
): Promise<ClaudeIncrementalRead> {
  const committed = new ClaudeRecords();
  const provisional = new ClaudeRecords();
  const result = await readJsonlIncremental(filePath, checkpoint, {
    visit: (value) => committed.add(value),
    visitProvisional: (value) => provisional.add(value),
    reset: () => committed.reset(),
  });
  return {
    mode: result.mode,
    records: committed.list(),
    checkpoint: result.checkpoint,
    provisional: provisional.list(),
  };
}
