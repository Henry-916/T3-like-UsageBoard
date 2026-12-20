# SPEC 038: 用量刷新延迟优化（WAL 零字节指纹、本地账本窄窗与扫描热路径）

## 目标

修复 0 字节 `-wal` 导致的 Antigravity 大批量缓存失配、消除 `opencsg` 本地账本每 5 分钟全量 92 天扫描对 OpenCode 窄窗队列的阻塞，并优化 OpenCode 窄窗点查与聚合汇总热路径，将 24h/7d 用量刷新拉回百毫秒级。

## 允许修改的文件范围

- `src/main/usage/scanCache.ts`
- `src/main/usage/readers/opencode.ts`
- `src/main/usage/service.ts`
- `src/main/channels/localLedger.ts`
- `src/main/index.ts`
- 对应测试：`tests/scanCache.test.ts`、`tests/opencodeWindow.test.ts`、`tests/channelLocalLedger.test.ts`、`tests/usageService.test.ts`、`tests/usageTwoPhase.test.ts`

## 硬契约

### 1. `fileFingerprint()` 忽略 0 字节 `-wal`（`src/main/usage/scanCache.ts`）
- 在 `fileFingerprint(path, sqlite)` 中，将：
  ```ts
  return `${main}|${wal ? statKey(wal) : ''}`
  ```
  改为：
  ```ts
  return `${main}|${wal && wal.size > 0 ? statKey(wal) : ''}`
  ```
- 保证：
  - 不存在 `-wal`（`ENOENT`）与存在 0 字节 `-wal`（`wal.size === 0`）生成完全相同的指纹 `${main}|`；
  - 任何 `wal.size > 0` 的 `-wal` 仍携带完整 `statKey(wal)`；从非空 `-wal` checkpoint/截断回 0 字节时指纹仍必然变化并触发重扫。

### 2. `localLedger` 在 `startedAt` ≤ 30 天时走 OpenCode 单源窄窗刷新（`src/main/channels/localLedger.ts`、`src/main/usage/service.ts`、`src/main/index.ts`）
- **`src/main/channels/localLedger.ts`**：
  - 导出 `LocalUsageSummaryPanelGetter = (input: UsageSummaryInput, options?: UsageSummaryPanelOptions) => Promise<UsageSummaryPanelResult>`，并在 `LocalUsageSummaryReaderOptions` 新增可选字段 `getSummaryPanel?: LocalUsageSummaryPanelGetter`。
  - 定义 `LOCAL_LEDGER_NARROW_MAX_MS = 30 * 24 * 60 * 60 * 1000`。
  - 当传入 `getSummaryPanel` 且 `nowMs - Math.min(startedMs, nowMs) <= LOCAL_LEDGER_NARROW_MAX_MS` 时，刷新阶段调用：
    `options.getSummaryPanel({ sinceDay: utcDay(Math.min(startedMs, nowMs)), untilDay: utcDay(nowMs), timeZone }, { refresh: true, refreshProvider: 'opencode', twoPhase: true })` 并取其 `.summary`；否则沿用既有 `options.getSummary(refreshInput(nowMs), true, 'opencode')`。
  - 并发单飞（`refreshOnce`）：记录当前在途飞行的覆盖起点 `windowStartMs`（窄窗为 `Math.min(startedMs, nowMs)`，全量为 `-Infinity`）。新请求仅当其所需起点 `>= inflight.windowStartMs` 时复用在途飞行；若新请求需要更早起点，则启动新的更宽飞行（每个飞行的 `finally` 仅在自身仍为当前槽位时清空）。
  - 刷新后的精确小时窗口读取仍调用 `options.getSummary(windowInput(...), false, 'opencode')`；当 `opencode.status !== 'ok'` 时仍直接返回不读取旧快照。
- **`src/main/index.ts`**：
  - `createLocalUsageSummaryReader({ getSummary: usage.getSummary, getSummaryPanel: usage.getSummaryPanel })`。
- **`src/main/usage/service.ts`**：
  - 扩展 `providerOnlySnapshots` 值类型为 `{ result: ScanResult; configSignature: string; windowStartMs?: number; coveredUntilMs?: number }`。
  - 在 `providerPanelTarget('opencode', true, twoPhaseStart, coveredUntilMs)` 中：
    - 若已有同配置 `phase`：调用 `refreshOpenCodeForeground(phase, twoPhaseStart, coveredUntilMs, context)`，保持 SPEC 034 的 `phase.windowStartMs = Math.max(phase.windowStartMs, twoPhaseStart)` 契约不变，并同步将本次 OpenCode 窄窗结果写入 `providerOnlySnapshots.set('opencode', { result: openCodeSingleResult, configSignature, windowStartMs: twoPhaseStart, coveredUntilMs })`（以真实扫描窗口 `twoPhaseStart` 记录，确保主面板停在 24h 时后台 7d 账本仍能命中刚扫出的 7d OpenCode 数据）。
    - 若无 `phase`（含冷态 `!snapshot` 或仅有 `snapshot` 无 `foreground`）且 `twoPhaseStart !== undefined && coveredUntilMs !== undefined`：调用新增的 `singleProviderNarrowSnapshot('opencode', twoPhaseStart, coveredUntilMs, context)`：
      - 仅执行 `scan({ onlyProvider: 'opencode', context, windowStartMs: twoPhaseStart })`（只读 `scan-cache-opencode.json`，绝不加载其他 3 家分片）；
      - 若 `output.openCodeNarrowKeys.size === 0`（指纹命中缓存或窄窗回退为全量读），按正常单源完整结果提交 `opencode` 分片/视图（有 `snapshot` 时合并进 `snapshot`，无 `snapshot` 时存入无 `windowStartMs` 的 `providerOnlySnapshots`）；
      - 若 `output.openCodeNarrowKeys.size > 0`（真实窄窗读），**不写 `scan-cache-opencode.json` 分片、不覆写完整 `snapshot`**，仅存入 `providerOnlySnapshots.set('opencode', { result, configSignature, windowStartMs: twoPhaseStart, coveredUntilMs })` 并返回。
  - 在 `getSummary(input, false, refreshProvider)` 中：只要 `refreshProvider` 指定且 `providerOnlySnapshots.get(refreshProvider)` 存在（不再要求 `!snapshot`），验证 `configSignature` 匹配且（`held.windowStartMs === undefined` 或 `insideForeground({ windowStartMs: held.windowStartMs, coveredUntilMs: held.coveredUntilMs! }, query)`）即直接复用；若 `configSignature` 失配则删除该条，若仅窗口未覆盖则保留该条并回退 `readWithoutScan(query)`。
  - `acceptNarrowOutput` 发布新 `foreground` 时调用 `providerOnlySnapshots.delete('opencode')`，避免旧单源缓存遮蔽更新的全量面板窄窗结果。

### 3. OpenCode 窄窗消除无效 `message` 点查并复用分页 `Statement`（`src/main/usage/readers/opencode.ts`）
- 在 `readWindow()` 中，若 `tables.has('message') && columnsOf('message').has('id')`，先一次性执行 `loadRetainedMessageIds(db, cutoffMs)`：分别用 `SELECT id FROM message WHERE time_created >= ?` 与 `SELECT id FROM message WHERE time_created IS NULL` 收集保留期内可能有效的 `message.id` 集合 `retainedMessageIds: Set<string>`，挂在 `WindowState` 上。
- 在 `lookupMessageClaims(state, keys)` 中：遍历缺失 key 时，若 `state.retainedMessageIds !== undefined && !state.retainedMessageIds.has(rawId)`，直接 `state.messageClaims.set(key, false)` 跳过 SQLite 查询；仅对存在于 `retainedMessageIds` 中的 ID 执行原有的批量 `SELECT ... FROM message WHERE id IN (...) AND (time_created IS NULL OR time_created >= ?) AND ${ASSISTANT_ROLE_SQL} ORDER BY rowid` 及解析校验。
- 为 `projectPage()` 的满页（`rowIds.length === MESSAGE_PAGE_SIZE`）按表预编译复用 1 个 `StatementSync`，仅尾页不足 64 行时临时 `db.prepare()`。
- 严格保持 `readOpenCodeDatabaseWindow()` 与 `readFull()` 过滤 `timestampMs >= windowStartMs` 的 100% 结果等价性。

### 4. `pruneAntigravityCache()` 仅按天执行 + 消除窄窗热路径重复计算（`src/main/usage/service.ts`）
- **`pruneAntigravityCache()` 仅按天执行**：在 `scanProvider()` 中，对 `provider === 'antigravity'` 仅在 `lastTrimDay.get(provider) !== trimDay` 时执行 `pruneAntigravityCache(cache, seen, trimCutoff)`（新扫描的单文件已在 `scanAntigravityDatabase()` 中完成压缩，同日单文件变动不再全量重跑 1,100+ 文件压缩与并查集）；其他 3 家维持 `mutated || lastTrimDay.get(provider) !== trimDay` 的轻量 `trimEntry()`。
- **`modelInventory()` 缓存模型名归一化**：按 provider 局部维护 `Map<string, string>` 缓存 `normalizeModelId(provider, record.model)`，避免对 9.5 万条记录重复跑正则。
- **`openCodeInventory()` 避免对 6 万条基线记录建大 Map**：先用 `currentRecords`（`timestampMs >= windowStartMs`）构建 `currentKeys: Set<string>` 并收集窗口内去重结果；当基线来自已去重的 `snapshot` 或单条目 `cacheFor('opencode')`（`size <= 1`）时，线性过滤 `timestampMs < windowStartMs` 且未在 `currentKeys` 中的记录直接追加；多条目基线仍按 `dedupeKey` 去重以保持多文件语义不变。
- **`syncForegroundProvider()` 无变动保活 revision**：若 `phase.result.byProvider.get(provider) === (result.byProvider.get(provider) ?? [])`（视图数组引用未变），保持 `phase.result.revisions` 与 `phase.inventoryRevisions` 不变，仅更新 `sources`，避免零变动单源刷新击穿 `summaryMemo` 与 `inventoryCache`。

## Non-Goals

- 不修改 `client.ts` 的 45s / 5m Worker 闲置回收策略或 `panelWindow.ts` 窗口生命周期（保留 SPEC 035 内存治理成果）；
- 不修改 `aggregation.ts`、`pricing.ts`、`readers/antigravity.ts`、`readers/codex.ts`、`readers/claude.ts`；
- 不修改任何渲染器 UI 组件、IPC 协议或缓存文件版本（仍保持 `cacheVersion = 4`）。

## 测试预算

每条硬契约配 1–2 个聚焦测试（共 6–8 个新用例）：
- `tests/scanCache.test.ts`：验证 `fileFingerprint(file, true)` 在无 `-wal` 与 0 字节 `-wal`（含重建变更 `ino/mtime`）下指纹完全一致，而写入非空 `-wal` 以及非空 `-wal` 截断回 0 字节时指纹均发生变化；
- `tests/channelLocalLedger.test.ts`：验证传入 `getSummaryPanel` 时，≤ 30 天的 `startedAt` 走窄窗 `twoPhase: true` 单源刷新、> 30 天回退 `getSummary` 全量刷新，且并发重叠请求中更早 `startedAt` 不误复用更窄在途飞行；
- `tests/opencodeWindow.test.ts`：验证 `message` 表全部记录早于 `cutoffMs`（无保留行）以及 `message` 存在 `time_created IS NULL` / 同 ID 非 assistant 行时，窄窗与全量扫描结果完全一致；
- `tests/usageService.test.ts`：验证冷态 `getSummaryPanel(narrowQuery, { refresh: true, refreshProvider: 'opencode', twoPhase: true })` 仅读 `opencode` 分片、走窄窗且不写盘，紧接 `getSummary(hourlyWindow, false, 'opencode')` 直接命中该结果；验证 Antigravity 同日再次单文件变动不重复触发全量 `pruneAntigravityCache`；
- `tests/usageTwoPhase.test.ts`：验证主面板停在 24h overlay 时，后台 7d OpenCode 单源窄窗刷新后 `getSummary(7dWindow, false, 'opencode')` 能读到完整 7d 数据且不破坏 24h overlay；验证零变动单源刷新不重复触发 `modelInventory` 重算。

## Done 定义

1. `pnpm typecheck` 退出码 `0`
2. 定向测试全部通过（退出码 `0`）：
   `pnpm exec vitest run tests/scanCache.test.ts tests/opencodeWindow.test.ts tests/channelLocalLedger.test.ts tests/usageService.test.ts tests/usageTwoPhase.test.ts tests/usageHotRefresh.test.ts tests/usageOpenCodeContract.test.ts --testTimeout=30000`
3. `pnpm build` 退出码 `0`
