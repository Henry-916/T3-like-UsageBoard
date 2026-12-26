# SPEC 039：移除上下文长度阶梯计价

## 1. 目标

彻底移除上下文长度阶梯计价（费率解析、快照、计费逻辑、弹窗展示与文档），所有模型统一按标准单价计费（仍正常叠加峰谷时段、日期生效与 `service_tier` 倍率）。

## 2. 允许修改的文件与硬契约

### 允许修改的文件
- `src/main/usage/rateModel.ts`
- `src/main/usage/pricing.ts`
- `src/main/usage/modelsDev.ts`
- `src/main/usage/opencodePricing.ts`
- `src/shared/types.ts`
- `src/renderer/components/UsageModelDialog.tsx`
- `scripts/update-models-dev.mjs`
- `resources/models-dev-snapshot.json`
- `README.md`
- `tests/pricing.test.ts`
- `tests/pricePresets.test.ts`
- `tests/modelsDevSnapshot.test.ts`
- `tests/modelDialogPrice.test.ts`
- `tests/opencodePricing.test.ts`
- `tests/aggregation.test.ts`
- `tests/usageChart.test.ts`

### 接口、数据与行为硬契约
1. **`src/main/usage/rateModel.ts`**
   - `ModelRate` 移除 `tiers` 字段，仅保留 `readonly standard: TokenRates` 与 `readonly multipliers: readonly RateMultiplier[]`。
   - 删除 `mergeWrite`、`mergeCacheShape`、`RateTier`、`contextTiers`、`contextThreshold`，以及 `textRate` 中的 `overrides` 阶梯解析。
   - **保留** `flatRate` 处理数组形式 `cost` 时跳过带 `tier` 键条目的判断（`if (Object.hasOwn(candidate, "tier")) continue`），确保仍准确读取标准档单价而不误取阶梯项。
2. **`src/main/usage/pricing.ts`**
   - `createOverrideRateTable` 移除 `tiers: []`。
   - `ratesAt` 移除按 prompt token 查阶梯的逻辑，直接对 `rate.standard` 应用 `multiplierFactor(rate.multipliers, timestampMs, speed)`（无需再传入 `totals`）。
   - `describeRecordRate` 移除 `tiers` 字段生成与返回。
3. **`src/main/usage/modelsDev.ts` & `scripts/update-models-dev.mjs`**
   - 两者保持完全一致：移除 `SnapshotRateTier` 与 `SnapshotRate.t` 字段，移除 `toSnapshotRate` / `fromSnapshotRate` 中的阶梯读写逻辑，`scripts/update-models-dev.mjs` 同步删除 `mergeWrite`、`mergeCacheShape`、`contextTiers`、`contextThreshold` 与 `overrides` 采集，保留 `flatRate` 跳过带 `tier` 键条目的逻辑。
   - `MODELS_DEV_SNAPSHOT_VERSION`（及脚本 `VERSION`）从 `8` 升级至 `9`，自动淘汰本地旧 v8 缓存。
4. **`src/main/usage/opencodePricing.ts`**
   - 精简投影 schema：移除 `overrideShape`、`textSide.overrides`、`cost.tiers`、`cost.context_over_200k`、`tier.threshold`。
   - **保留**数组项上的 `tier` 键（`tier: { fields: { type: "string", size: "number" } }`）及 `cost.items`，使 `project()` 仍能保留数组项上的 `tier` 属性供 `flatRate` 跳过阶梯项。
5. **`src/shared/types.ts` & `src/renderer/components/UsageModelDialog.tsx`**
   - 删除 `UsageModelPriceTier` 接口与 `UsageModelPrice.tiers` 字段。
   - `UsageModelDialog.tsx` 删除单价浮层中的 `price.tiers?.map(...)` 渲染块（即 `超过 xxx：...` 行）；保留峰谷单价表、峰谷时段说明与「自定义价格」标签。
6. **`resources/models-dev-snapshot.json`**
   - 基于当前仓库内置快照直接转换，不联网拉新：将 `version` 升级为 `9`，移除每个 row 的 `t` 字段，按新 row 的 `JSON.stringify` 重新去重 `rates.rows` 并同步重映射 `rates.keys`，保持 `source`、`fetchedAt`、`etag`、`catalog`、`adoption` 不变。
7. **`README.md`**
   - 第 33 行将「支持原厂价格预设、峰谷倍率开关与上下文阶梯价」改为「支持原厂价格预设与峰谷倍率开关」。

## 3. Non-Goals

- 保留所有 `multipliers` 能力：峰谷时段倍率（`utc_hours`/`utc_days`）、日期生效倍率（`date`）与服务档位倍率（`service_tier`：`fast`/`priority`/`ultrafast`）。
- 不改动 `ProviderTier`（`src/main/usage/modelsDevProviders.ts` / `pricePresets.ts` 中的 A/B 渠道分层）。
- 不回改 `src/shared/releaseNotes.ts` 及 `tests/releaseNotes.test.ts` 中的历史版本发布说明。
- 不修改工作区中已存在的 `src/renderer/styles/globals.css`。

## 4. 测试预算

每条改动对应 1 组聚焦断言，不堆样板：
- `tests/pricing.test.ts`：
  - 验证高 prompt token 轮次不再触发上下文阶梯涨价，且 `fast` 服务档位倍率仍正常工作。
  - 验证含 `context_over_200k`、`tiers`、v2 `overrides` 的输入只解析标准单价（跳过脏缓存值、保留平铺缓存字段、`describeRecordRate` 不返回 `tiers`）。
  - 更新快照版本断言为 `9`（含忽略 v8 缓存、读取 v9 内置快照）。
- `tests/modelsDevSnapshot.test.ts`：验证脚本与运行时输出一致、版本为 `9`、所有行不含 `t` 字段、仅保留标准单价与 `m` 倍率。
- `tests/modelDialogPrice.test.ts`：删除/调整阶梯价 CNY 展示用例为普通单价 CNY 转换断言，确保不再依赖 `tiers` 字段。
- `tests/opencodePricing.test.ts`：验证对象与数组 `cost` 仍正确读取标准单价、跳过数组中的 `tier` 项（含纯 tier 数组被忽略），且不返回 `tiers`。
- `tests/aggregation.test.ts`、`tests/usageChart.test.ts`：移除测试 fixture 中多余的 `tiers: []`（顺手保持符合 `ModelRate` 类型）。

## 5. Done 定义

以下全部命令退出码为 `0`：
```bash
pnpm typecheck
pnpm test
pnpm build
```
