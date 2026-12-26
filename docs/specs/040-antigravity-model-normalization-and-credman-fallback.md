# SPEC 040: Antigravity 模型归一补齐与 Windows 统一凭据无标记回退

## 1. 目标

适配 Antigravity 近期模型命名、思考档位与内部编号更新（统一后缀与实验变体归并、兼容去版本号命名、补齐已实测 `MODEL_IDS` 并修复同编号变体冲突），同时补齐 Windows 统一凭据无标记回退与脱敏诊断日志（收口 Issue #2）。

## 2. 允许修改的文件与硬契约

### 源码范围
1. `src/shared/modelNormalize.ts`
2. `src/main/usage/readers/antigravity.ts`
3. `src/renderer/components/PriceOverridesDialog.tsx`
4. `src/main/accounts/windowsCredentials.ts`
5. `src/main/accounts/service.ts`

### 测试范围
1. `tests/modelNormalize.test.ts`
2. `tests/antigravity.test.ts`
3. `tests/windowsCredentials.test.ts`
4. `tests/accountsService.test.ts`
5. `tests/priceOverridesDialog.test.ts`（仅当需覆盖 `xhigh`/`trial` 预设匹配时）

### 接口与行为硬契约

#### 2.1 模型名归一化（`src/shared/modelNormalize.ts`）
- `effortSuffix` 保留既有匹配并补充 `extra-high` 与 `trial`：
  `/-(?:extra-low|extra-high|xhigh|very-high|high|medium|low|minimal|tiered|trial|thinking|control|agent|orchestrator)$/i`
- `stripEffort` 维持最多剥两层后缀，保证 `tests/modelNormalize.test.ts` 现有断言（如 `gpt-5-low-high-medium` → `gpt-5-low`）不被破坏。
- 仅在 `provider === "antigravity"` 且无 `/` 渠道前缀（非 qualified ID）时应用 Antigravity 路由与变体归一：
  1. 既有路由映射保留，并新增 `gemini-pro-orchestrator` → `gemini-4-carbon`。
  2. 对 `stripEffort(route)` 的结果继续归并已实测变体与去版本号别名：
     - `/^gemini-4-neon-[a-z]$/` → `"gemini-4-neon"`
     - `/^gemini-3\.8-flash-[a-z]$/` → `"gemini-3.8-flash"`
     - `"gemini-neon"` → `"gemini-4-neon"`
     - `"gemini-carbon"` → `"gemini-4-carbon"`
     - `"gemini-hydrogen"` → `"gemini-4-hydrogen"`
     - `"gemini-helium"` → `"gemini-4-helium"`
     - `"gemini-argon"` → `"gemini-4-argon"`
  3. 其他 provider（`opencode` / `codex` / `claude`）及带 `/` 的 qualified 模型不走上述 Antigravity 专属映射。

#### 2.2 Antigravity 用量读取器（`src/main/usage/readers/antigravity.ts`）
- `antigravityRateModel(model)` 复用 `normalizeModelId("antigravity", model)` 作为唯一归一规则，并在结果为 `"gemini-3-flash"` 时保留既有映射 `"gemini-3-flash-preview"`。
- `isConcreteModel(model)` 放宽支持 Antigravity 去版本号的 Gemini 新命名：
  `/^(?:gemini-(?:\d|(?:neon|carbon|hydrogen|helium|argon)(?:-|$))|claude-(?:sonnet|opus|haiku)-\d|gpt-)/`（保留排除 `/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/`）。
- `MODEL_IDS` 补齐以下已从真实库核实的新编号（不得猜测未核实的 `1668`）：
  - `1401: "claude-opus-5-5"`
  - `1404: "claude-sonnet-5-5"`
  - `1427: "gemini-4-carbon"`, `1437: "gemini-4-carbon"`, `1438: "gemini-4-carbon"`
  - `1525: "gemini-4-hydrogen"`, `1526: "gemini-4-hydrogen"`, `1527: "gemini-4-hydrogen"`, `1528: "gemini-4-hydrogen"`, `1530: "gemini-4-hydrogen"`, `1669: "gemini-4-hydrogen"`
  - `1532: "gemini-4-neon"`, `1533: "gemini-4-neon"`, `1534: "gemini-4-neon"`, `1535: "gemini-4-neon"`
  - `1556: "gemini-4-helium"`, `1557: "gemini-4-helium"`, `1559: "gemini-4-helium"`
- `rememberModel(models, id, model)`：当 `model !== null` 时，先经 `antigravityRateModel(model)` 归一后再比对/记录。这样同一编号出现同族变体（如 `1532` 同时观测到 `gemini-4-neon` 和 `gemini-4-neon-b`）会收敛为 `"gemini-4-neon"` 而不标 `null` 冲突；真正不同基座模型冲突时仍置 `null`。

#### 2.3 价格弹窗预设后缀对齐（`src/renderer/components/PriceOverridesDialog.tsx`）
- `EFFORT_SUFFIX` 补充 `extra-high|xhigh|very-high|minimal|trial` 并加 `/i` 标志，与 `modelNormalize.ts` 保持一致。

#### 2.4 Windows 统一凭据无标记只读回退（`src/main/accounts/windowsCredentials.ts`）
- `readActiveAntigravityCredential(flagPath = antigravityUnifiedSessionFlagPath())`：
  - 先按 `slot = await detectActiveAntigravitySlot(flagPath)` 读取对应槽位 `entry = await readAntigravityCredential(slot)`；
  - 若 `entry` 存在，直接返回 `{ ...entry, slot }`；
  - 仅当 `slot === 'legacy'` 且 `entry === undefined` 时，继续读取 `unifiedEntry = await readAntigravityCredential('unified')`，若存在则返回 `{ ...unifiedEntry, slot: 'unified' }`；
  - 当标记文件显式存在（`slot === 'unified'`）而 unified 槽位为空时，不回退读 `legacy`，直接返回 `undefined`。
- 不改变 `detectActiveAntigravitySlot` 的语义。

#### 2.5 凭据识别失败脱敏日志（`src/main/accounts/service.ts`）
- `discoverSources` 中：
  - 若 `slot.read(...)` 拒绝，调用 `console.warn('T3-like UsageBoard: failed to read Antigravity Windows credential.')`；
  - 若 `current.blob` 存在但 `parseSlot(current.blob)` 为 `undefined`，调用 `console.warn('T3-like UsageBoard: unrecognized Antigravity Windows credential format.')`。
- 日志严禁输出任何凭据字节、token、邮箱或原始异常字符串。不修改返回值结构与前端界面。

## 3. Non-Goals

- 不改动前端账号弹窗 UI、IPC 通道签名或 `src/shared/types.ts`。
- 不改动 `src/renderer/styles/globals.css`（工作区已有独立未提交修改）或 `test-app-data/`。
- 不改动 `switchAccount.ts`、`antigravityCli.ts`、`loginManager.ts`、`probes/antigravity.ts`。
- 不猜测未知模型 ID（如 `1668`）。
- 不升版本号、不打包安装、不做 git commit/push。

## 4. 测试预算

每条核心契约 1 个聚焦测试：
1. `tests/modelNormalize.test.ts`：覆盖 `gemini-4-hydrogen-tiered-high`、`gemini-4-hydrogen-xhigh`、`gemini-4-neon-b`、`gemini-4-argon-trial`、`gemini-3.8-flash-n`、`gemini-pro-orchestrator`、无版本号 `gemini-helium-high` / `gemini-neon-xhigh`，以及非 antigravity provider 不受影响。
2. `tests/antigravity.test.ts`：覆盖新增 `MODEL_IDS` 兜底（如 `1532`、`1556`、`1401`）、去版本号 displayName（`Gemini Helium (High)`）识别为 concrete 模型，以及 `1532` 同时观测 `gemini-4-neon` 与 `gemini-4-neon-b` 时正常收敛而非落成 `antigravity-model-1532`。
3. `tests/windowsCredentials.test.ts`：覆盖无标记且 `legacy` 为空时 `readActiveAntigravityCredential` 回退读 `unified` 并返回 `slot: 'unified'`，以及有标记且 `unified` 为空时不回退读 `legacy`。
4. `tests/accountsService.test.ts`：覆盖 CredMan 读取失败和格式无效时各输出一条脱敏 `console.warn` 且不泄露凭据内容。

## 5. Done 定义

以下命令全部退出码为 `0`：
1. `pnpm typecheck`
2. `pnpm test -- tests/modelNormalize.test.ts tests/antigravity.test.ts tests/windowsCredentials.test.ts tests/accountsService.test.ts tests/priceOverridesDialog.test.ts`
3. `pnpm build`
