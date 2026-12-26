# T3-like UsageBoard 当前生效架构与约定

本文档为当前仓库的**单一真值索引（Source of Truth）**。早期历史工单中已被后续版本推翻的设计（例如初版 `#09090b` 背景色、单选提供方、禁止历史扫描已关闭账号等）均以本页及最新 `docs/specs/` 为准。

---

## 1. 项目定位与协作分工

- **项目定位**：从 MIT 协议开源项目 T3 Code（`https://github.com/pingdotgg/t3code`）拆出的独立 Windows 桌面 AI 用量与实时额度看板，仅覆盖 `antigravity`、`opencode`、`codex`、`claude` 四家本地数据源，界面采用简体中文、最小化到系统托盘。
- **版本真值**：唯一版本真值写在 [package.json](../package.json) 的 `version`，经 [version.ts](../src/shared/version.ts) 供托盘与构建复用。
- **协同流程**：
  1. **方案阶段（Antigravity）**：Henry 提需求，Antigravity 对照参考图与源码编写/累加方案（`docs/specs/NNN-vX.Y.Z-<slug>.md`），期间不直接修改业务代码；
  2. **执行阶段（GPT）**：Henry 确认开始执行方案后，交由 GPT 按定稿方案完成代码实现与单元测试；
  3. **独立验收与返工（Antigravity ↔ GPT）**：Antigravity 独立审阅代码并跑校验，发现问题则整理返工项交由 GPT 修正，直至验收通过；
  4. **本地提交与实机验收（Antigravity → Henry）**：验收通过后仅完成本地 `git commit`（暂不推送、不打标、**不打包**），汇总提醒本次改动内容供 Henry 实机验收；
  5. **打包与发布收口（Antigravity）**：待 Henry 实机验收确认定版发 Release 前，再执行 `pnpm package:win` 构建 `dist/` Windows 双包、`git push` 推送代码、打 `vX.Y.Z` 标签并发布 GitHub Release。

---

## 2. 当前生效的设计与技术规则

### 2.1 视觉与桌面窗口
- **色彩与字体**：OLED 纯黑主画布 `#000000`（`BrowserWindow.backgroundColor` 与 CSS `--color-canvas`）、卡片 `#111111`、`16px` 根字号、主体容器 `max-width: 1024px`。随包内置 Adobe 思源宋体简体中文可变字体 [`SourceHanSerifSC-VF.otf.woff2`](../src/renderer/assets/fonts/SourceHanSerifSC-VF.otf.woff2)（OFL-1.1 完整许可见 [THIRD_PARTY_LICENSES.md](../THIRD_PARTY_LICENSES.md)），[globals.css](../src/renderer/styles/globals.css) 以无 `local()`、`font-display: swap` 的独立族名 `"T3UsageBoard Serif SC"` 置于 `--font-sans` 首项并配合 [electron.vite.config.ts](../electron.vite.config.ts) CSP `font-src 'self'`，消除未安装字体电脑回退 `SimSun` 的观感差异（不设字体切换开关）。
  - 由 [subset-font.py](../scripts/subset-font.py) 可复现生成字体子集，保留完整 `wght` 轴、GB2312 全部简中汉字、ASCII / 拉丁字符及原字体支持的界面字符和符号。
- **分类条与图标**：[usagePresentation.ts](../src/renderer/usagePresentation.ts) 与 [UsageShareBar.tsx](../src/renderer/components/UsageShareBar.tsx) 的「按类型统计的费用 / token」条带在 `cost` 与 `tokens` 两种视图下均固定按 `缓存读取 → 缓存创建 → 输入 → 输出` 4 段排列（保留语义原色：25% 深灰 → 45% 中灰 → 70% 浅灰 → `#f4f4f5` 近白 + `2px` 黑缝，已移除 `未拆分` 斜纹分段；[PriceOverridesDialog.tsx](../src/renderer/components/PriceOverridesDialog.tsx) 同步改为 `缓存读取` / `缓存创建`）；应用图标母版为 [logo.svg](../resources/logo.svg) 并导出 `16/20/24/32/48/256` 多尺寸 `tray-icon.ico`。
- **顶栏与窗口控制**：左侧面包屑 `用量` 置灰 + 高亮提供方多选触发器（原生 `popover="auto"` 多选菜单 + `uiPreferences.hiddenProviders` 持久化）；右侧时间窗（`过去 24 小时` / `7 天` / `30 天` / `90 天`，其中 `过去 24 小时` 按自然整点小时分桶，同小时内刷新原地更新、跨整点自动滚动）、视图切换（`费用 (C)` / `token (T)` / `账号 (A)`，底层保留 `'limits'` 枚举兼容旧偏好）均为无外框分段开关（`#0b0b0b` 槽 + `#1e1e1e` 选中态），右侧控制区含刷新、统一设置及「最小化 / 最大化（向下还原）/ 关闭到托盘」三键与主进程事件双向同步。费用总览副标题仅展示 `{sessions} 个会话`；模型详情弹窗右上角提供快速刷新（先快刷当前提供方，OpenCode 短窗模式按当前窗口窄读不触发 92 天全扫，再按当前时间窗后台静默补刷其余提供方，支持 `R` 键），并在存在生效单价时于标题模型名右侧提供 `CircleHelp` 浮层，以共享列轨、统一左对齐的纯数字表格（常规模型为「类型 | 价格（US$/M）」两列，峰谷模型自动切换为「类型 | 峰期（US$/M） | 谷期（US$/M）」三列）展示输入、输出、缓存读取、缓存创建，附上下文阶梯价、`峰期` / `谷期` 本地时段说明与 `自定义价格` 标记（不暴露底层数据源技术术语，支持 `Esc` 分级收起）。
  - 主界面的「刷新 (R)」按当前视图解耦刷新：「账号」页仅刷新额度，「费用 / token」页仅刷新用量。渲染进程经 [rendererSnapshotCache.ts](../src/renderer/rendererSnapshotCache.ts) 缓存最近用量快照与 UI 提示，窗口重建或重开首帧直接展示缓存并后台静默同步；主窗从托盘或最小化恢复显示且距上次同步满 30 秒时自动刷新用量（停留在「账号」页则延后至切回「费用 / token」页触发）。汇率独立在后台刷新。折线图悬浮在同一时段内移动时只更新提示框位置且不使用 `backdrop-filter` 模糊。
  - 费用与 token 视图的时间窗左侧有 `USD` / `CNY` 双按钮分段；账号页或关闭「显示币种切换」时隐藏。关闭后仅隐藏顶栏切换按钮，继续保持当前已选币种。切换立即联动主面板及模型、时段详情，不重扫或重算价格。人民币趋势先换算再生成整数 Y 轴刻度；模型详情 `?` 中的表头切为 `¥/M`，常规、峰谷、超上下文阶梯和多时段说明单价均同步换算。CNY 金额与单价按生效汇率精度显示（自动固定两位，手动按数值精度最多六位；非零值会被舍入为零时保留至首个有效数字）。统计、扫描缓存和自定义价格编辑器仍以 USD 为基准。
- **缓存命中率**：token 视图「总计」第 5 项显示缓存命中率，费用视图仍显示「缓存节省」。总计栏与模型、时段详情统一按缓存读取占全部输入（含缓存创建）的比例计算，无输入显示 `—`。仅模型详情在原趋势图底层叠加青绿色缓存命中率面积折线与右侧 `0%`–`100%` 灰色副轴，保留原版纯标题，不加图例，适用于费用和 token 趋势（含天详情下钻及未定价模型回落）。曲线在有数据处从基线平滑拱起并落回，真实 `0%` 仍绘于基线，连续无输入空档不画贴底横线，悬浮提示显示 `—` 且不重复显示单提供方的 `总计` 行。主界面与时段详情不显示命中率曲线，小时详情下钻的模型详情不显示趋势。
  - 主界面与时段详情的模型明细表数值列依次为「占比 | 费用 | token | 缓存命中率」，数值高亮随当前排序列联动。按缓存命中率排序时，无输入的模型始终置底；小时/天时间明细表保持不变。
- **时段详情**：小时/天明细时间行整行可点击。核心统计和分类占比位于内容顶部，天详情接着展示本地自然日的逐小时趋势（考虑夏令时），底部为同口径模型明细。从时段下钻的模型详情只统计当前时段，且仅天详情下钻时展示当天逐小时趋势。点击模型详情标题中的模型名可展开下拉（无箭头），原地切换同一时段或当前筛选范围内的模型。时段、模型、价格设置以原生 `<dialog>` Top Layer 叠放，保留底层滚动位置和图表；`×` / `Esc` 只关闭当前层，露出下一层或回到主界面，价格设置的「取消」同理。`R` 仅刷新当前顶层的时段或模型详情；下拉打开时，`Esc` 先收起下拉，`R` 不刷新。
- **统一设置窗口（[SettingsDialog.tsx](../src/renderer/components/SettingsDialog.tsx)）**：顶栏设置与额度页账号引导直达「账号」。固定双栏原生 `<dialog>` 左侧分为通用（「账号」「其他账号」「插件」「模型价格」「偏好设置」）、自动化（「自动唤醒」「自动重置」「执行记录」）和系统（「关于与更新」），右侧详情独立滚动。`AccountsPanel` 在写操作期间锁定离开，浏览器登录中须先取消才能离开；`ExternalChannelsPanel` 与 `PriceOverridesPanel` 均在未保存/校验中接入离开确认；`ChannelPluginsPanel` 在插件安装期间锁定切页与关闭。模型详情仍使用堆叠的 `PriceOverridesDialog`。三个自动化页面共享设置窗口级快照与账号数据。
- **偏好设置**：开机自启默认关，启动到托盘和显示币种切换默认开，显示币种默认 USD。手动和登录后冷启动均遵循「启动到托盘」；静默启动时不弹升级公告，待用户打开主面板再按现有规则展示。「自定义汇率」输入框可选中编辑，占位符显示两位自动汇率；有效正数失焦或回车保存，留空或点击「重置为默认汇率」恢复自动。重置在有草稿或手动覆盖时可用，不发起联网刷新。未修改的新增偏好不写入 `config.json`。
- **窗口按需创建与回收**：启动到托盘不创建主窗口、不启动用量 Worker；初始化前的再次启动或激活请求会锁存至初始化完成。主窗口关闭到托盘后闲置 5 分钟回收并保留位置、尺寸及最大化状态，普通任务栏最小化不回收。原生目录弹窗、账号登录、切号和渲染层模态框/编辑态阻止回收；解除阻塞后重新计时。托盘小面板和重置券提醒隐藏后分别闲置 30 秒和 15 秒回收，隐藏期间暂停倒计时。三种窗口按角色动态加载渲染代码，沿用同一字体。
- **自动汇率（[exchangeRate.ts](../src/main/usage/exchangeRate.ts)）**：主进程先返回 `userData/exchange-rate.json` 内的缓存或 `6.67` 离线兜底值，不等待联网；读取旧缓存与拉取的新汇率均四舍五入到两位后用于换算。打开主窗口时检查缓存，窗口可见期间每小时复查；缓存缺失或超过 24 小时才在后台合并刷新，优先 ExchangeRate-API，失败后用 Frankfurter（每个源限时 8 秒）。成功后原子保存并将新汇率推给主面板；失败保留旧缓存，手动汇率优先于自动汇率。
- **应用内更新公告（[releaseNotes.ts](../src/shared/releaseNotes.ts)、[ReleaseNotesDialog.tsx](../src/renderer/components/ReleaseNotesDialog.tsx)）**：内置 v0.8.3 中英文更新日志和 v0.8.2 至 v0.5.0 历史版本；应用内显示简体中文 Markdown，经轻量解析（`###` 小节、`- ` 列表、`**加粗**`、`` `行内代码` ``，不使用 `dangerouslySetInnerHTML`）渲染；按 `config.json` 历史配置痕迹与 `preferences.lastSeenVersion` 区分全新安装（静默记录当前版本）与旧版升级（主面板可见且无其他模态框时自动弹出）。「关于与更新」可堆叠打开公告，在同一滚动区按版本倒序浏览，不改变首次提示状态。
- **提供方图标**：[ProviderMark.tsx](../src/renderer/components/ProviderMark.tsx) 中 `Antigravity` 1:1 采用 T3 原版实心多色渐变图标（128×128 PNG data URI）。

### 2.2 账号发现、历史扫描、应用内登录、身份归并与快捷切号
- 「账号管理」列表与添加账号下拉、主面板「账号」页和托盘统一按 Codex → Claude Code → OpenCode → Antigravity 排序；添加默认选中 Codex。
- **两层发现机制与精准凭证过滤**（已彻底移除 T3 运行时发现、`t3Reader.ts`、`resolveManagedAgy`、`AccountOrigin` `'t3'` 及「扫描 T3 账号 / `scanT3`」开关；旧 `config.json` 的 `scanT3` 与 `limits-cache.json` 的 `'t3'` 旧记录在读取时静默剥离/忽略）：
  1. `native`：原生默认目录及激活凭据槽（Windows 系统凭据槽 `gemini:antigravity` 经 `CredReadW` UTF-8 `cliToken` 解析为 Antigravity `当前` 槽位，`$CODEX_HOME/auth.json` 或 `~/.codex/auth.json` 标记为 Codex `当前` 槽位；另扫描 `~/.gemini/antigravity-acp`、`~/.claude`、`~/.gemini/{antigravity,antigravity-cli,antigravity-ide,antigravity-backup}`、`~/.config/antigravity`、`%LOCALAPPDATA%\opencode` / `~/.local/share/opencode` 等）；
  2. `manual`：应用内直接登录（OAuth / Go API Key）或手动添加，加密单文件凭证存于 `%APPDATA%/t3-like-usageboard/accounts/<id>/`，隔离 CLI home 存于 `%APPDATA%/t3-like-usageboard/profiles/<id>/`。首次启动经 [userDataMigration.ts](../src/main/userDataMigration.ts) 复制旧目录配置与 `Local State`（含 `safeStorage` 密钥），保留旧目录作备份。
  - [accounts/service.ts](../src/main/accounts/service.ts) 在「账号管理」列表与实时额度队列中仅展示持有可用登录凭证的条目（自动滤除仅有对话历史的空目录与已退出 `~/.claude`），并与 `config.hiddenAccountIds` 配合提供「删除 / 移除 / 恢复显示」能力（移除自动发现账号绝不改动原机文件）。
- **邮箱显示、身份归并与全局置顶排序**：所有 UI 位置的账号名固定展示不可编辑的规范化邮箱（OpenCode Go 固定为 `OpenCode Go`），经 [identities.ts](../src/main/accounts/identities.ts) 持久化至 `identities.json`，同提供方下相同小写邮箱归并为单行；「账号管理」行采用「提供方图标 + 第一行提供方名 + 第二行邮箱与『当前』胶囊」（已移除来源文字、目录路径和编辑入口）。同一提供方内 `current === true` 的激活账号在「账号管理」同组第 1 行、主面板「限制」页最左第 1 列与托盘小面板组内第 1 位均全局置顶，其余账号按规范化邮箱字典序稳定排列。
- **快捷切换账号（「设为当前」/「切换」）**：仅支持 Codex 与持有 `cliToken` 的 Antigravity（App / CLI），提供三个切号入口——「账号管理」行内 `设为当前` 弹窗、主面板「限制」页顶部非当前账号胶囊二次确认弹窗、托盘额度小面板行内 `切换` 二次确认条（[ipc.ts](../src/main/ipc.ts) 中 `switchAccount` 校验为 `mainOrTray` 并在托盘切号期间抑制外部 App 重启引发的 `blur` 自动收起）。在 [switchAccount.ts](../src/main/accounts/switchAccount.ts) 均经默认聚焦「取消」的二次确认触发；执行期持有 `limits.exclusiveSwitch` 互斥屏障，先自动加密快照或回写当前激活账号、按需保留 `.bak-usageboard-*` 备份并支持失败回滚，通过 [windowsSwitchProcesses.ts](../src/main/accounts/windowsSwitchProcesses.ts) 精准重启 `OpenAI.Codex`（`ChatGPT.exe` + `app-server`）或 `Antigravity.exe` 进程树（不误杀终端 CLI、`Antigravity IDE` 或 VS Code 下 `agy.exe`）。
- **历史统计 vs 实时额度解耦**：
  - [usage/service.ts](../src/main/usage/service.ts)：`native` 数据目录（含无凭证历史目录与已隐藏账号目录）**始终参与历史费用与 Token 扫描**，对齐 T3 统计口径；仅被显式关闭的 `manual` 目录跳过历史扫描。
   - 用量 Worker 在打开主窗口或收到用量请求时启动，四家提供方并行扫描，单家同时检查或解析最多 8 个文件，按固定顺序归并；OpenCode SQLite 查询隔离在独立专用读取子 Worker（[opencodeDbWorker.ts](../src/main/usage/opencodeDbWorker.ts)）执行，避免阻塞主 Usage Worker。`24h / 7d / 30d` 采用纯按需时间窗扫描（不自动触发后台 92 天全扫），OpenCode 窄窗结果仅写入内存 `foreground` 覆盖视图，绝不污染磁盘 92 天 `scan-cache-opencode.json`；模型库存合并 92 天基线与窄窗新模型；切至更小范围命中内存秒回，切至更大范围（如 `7d → 30d / 90d`）按需补扫。无变更热刷直接复用已解析记录与 Antigravity 归并结果并零写盘；Claude `.jsonl` 支持字节偏移尾部续读，Antigravity SQLite 流式迭代解码，OpenCode 显式区分 `replace` 与 `delta` 契约；同输入下复用模型清单缓存与 8 条 `getSummary` LRU。`scan-cache-<provider>.json` 每个 Worker 世代冷启动读取一次，异步合并写入变动分片（Windows 重命名瞬态冲突有界重试）；首次升级自动迁移旧 v4 单体缓存。无可见主窗口且无请求满 5 分钟后进入 drain，等待计算、扫描、分片写回/迁移与 `models.dev` 刷新写回完成才回收；期间打开主窗或发出新请求会取消回收，超时留待下个周期，不强杀写盘任务。首屏等 UI 偏好就绪后按保存的时间范围请求一次（有渲染缓存时先秒出旧视图再后台同步）。
  - [limits/service.ts](../src/main/limits/service.ts)：「限制」页与托盘额度面板严格尊重启用状态；当前账号只探测默认激活槽位，应用内副本在激活期间冻结，切换时再回写以防 refresh token 互挤。
- **应用内隔离登录（[loginManager.ts](../src/main/accounts/loginManager.ts)）**：
  - 「添加账号 → 提供方」采用自绘深色 `ProviderSelect` 下拉组件，选项与触发器均展示对应 `<ProviderMark />` 品牌图标（按 `Esc` 仅收起下拉而不关闭「账号管理」弹窗）；「浏览器登录」仅返回授权链接、**绝不自动拉起系统浏览器**，前端经主进程 `clipboard.writeText` 自动复制链接并在弹窗内展示只读可点击复制输入框（2 秒 `已复制链接` 提示）与显式 `打开` 按钮。
  - `Antigravity`：调用本机 `agy acp --login`（独立 `GEMINI_HOME`），经授权码回填后由 `safeStorage` 加密写入 `accounts/<id>/`；已移除孤立的手工单文件 `mode: 'credential'` 导入；
   - `Codex`：调用 `codex -c features.plugins=false -c cli_auth_credentials_store="file" app-server` 在隔离 `profiles/<id>/`（`CODEX_HOME`）完成 ChatGPT OAuth；
  - `Claude Code`：已移除应用内 OAuth 登录，仅保留本机原生 `~/.claude` / `$CLAUDE_CONFIG_DIR` 发现与手动添加本地目录，并通过 [claudeStatusLine.ts](../src/main/accounts/claudeStatusLine.ts) 官方 `statusLine` 桥接脚本无损包装现有 HUD 被动采集本地额度快照；
   - `OpenCode`：应用内输入 Go API Key 并经 `safeStorage` 加密存储。
- **后台 CLI 与凭据读取**：Codex 的后台探测、重置券核销、登录和自动唤醒均禁用插件同步；仅文件凭据路径指定 `cli_auth_credentials_store="file"`。额度探测复用 45 秒正结果 CLI 路径缓存与在途合并；Antigravity 活跃槽位的 Windows 凭据读取通过懒启动常驻隐藏 PowerShell 辅助进程直读 CredMan（无明文 TTL 缓存，5 分钟空闲回收，读超时回退单次调用，写超时不盲重试），并与账号发现并行执行，切号强制直读，读取失败不影响其余提供方发现。
- **模型归一化与计价**：OpenCode 与使用非默认 `model_provider`（非 `openai`）的 Codex 会话按小写渠道前缀 `<provider>/<model>`（经 [modelNormalize.ts](../src/shared/modelNormalize.ts) `qualifyModelId` 防重前缀）拆分聚合桶、明细展示与自定义价格；`normalizeModelId` 仅对 `/` 右侧剥离思考强度后缀（[scanCache.ts](../src/main/usage/scanCache.ts) 缓存版本 `v4`，并记录 `opencode.db` 各消息表已扫最大 `rowid` 做增量合并）。[opencodePricing.ts](../src/main/usage/opencodePricing.ts) 仅通过脱敏投影解析器只读热加载本机 `opencode.json` / `opencode.jsonc` 中用户手写的私有渠道 `cost` 覆写（`userRates`，按 `(mtimeMs, size)` 指纹失效），彻底不读 OpenCode `models.json` 或 `opencode.db` 目录缓存。全应用唯一官方定价源为 `models.dev`：[modelsDev.ts](../src/main/usage/modelsDev.ts) 随包内置精简快照 `resources/models-dev-snapshot.json`（`pnpm update:models` 生成），运行时优先读取未满 24h 的 `userData/models-dev-cache.json`，否则立即用旧缓存/内置快照秒回并经主进程 `electron.net.fetch` 在后台去重拉取（`ETag` / `304` / 实验路径 404·5xx 自动降级稳定地址）；[pricing.ts](../src/main/usage/pricing.ts)、[pricePresets.ts](../src/main/usage/pricePresets.ts) 与 [rateModel.ts](../src/main/usage/rateModel.ts) 共享同一快照格式与费率解析器；按 `canonical_id` 建立同厂索引，仅对 `openai-codex/`、`openai-chatgpt/`、`claude-code/`、`dashscope/`、`bedrock/` 做同义渠道转发，未知/私有中转前缀不配自定义单价时一律 `unpriced`，快照日期后缀（`-YYYYMMDD` / `-YYYY-MM-DD`）在同一渠道内回退基础型号。[pricingMultipliers.ts](../src/shared/pricingMultipliers.ts) 按 `UsageRecord.timestampMs` 求值 `utc_days`、`utc_hours`、`date`、`service_tier` 及 `all / any / not`，`fast` 同时匹配 `fast` / `priority` 层级，仅忽略 `not: { holiday }`；含 `region` 等未知条件键的分支一律视为不可满足，绝不把地区加价摊给所有用户。优先级为 `UsageBoard priceOverrides > OpenCode 用户配置单价 > models.dev 快照`（前两项用户显式单价覆盖日志旧 `reportedCostUsd`）；`UsageSummary.modelPrices` 随附当前窗口内已出现模型的生效单价摘要（已生效的纯 `date` 调价同步折算进展示单价）；[aggregation.ts](../src/main/usage/aggregation.ts) 保持模型渠道隔离，**凡查不到单价的模型（除明确上报 `$0` 的免费模型外）一律标记为 `unpriced`（`未定价`）**；美元统一输出 `US$`。
- **价格预设与自定义峰谷计价**：[pricePresets.ts](../src/main/usage/pricePresets.ts) 与计价器共用同一 `models.dev` 精简快照（`version: 7`，含全库 `adoption` 接入计数；`catalog` 仅保留 32 家 Tier A/Tier B 渠道的 ID、`canonical_id`、`release_date`、输出模态，`rates` 覆盖全部已定价渠道），不读取本机 OpenCode 文件，也不使用 LiteLLM；按固定热门顺位收录 Tier A 16 家原厂直营站与 Tier B 16 家主流国内云站/头部网关（过滤其余杂牌中转及各类 `*-coding-plan` / `*-token-plan` / `*-step-plan`），以 `canonical_id` 判定原厂归属并保证每个底层模型仅有唯一 `primary: true` 原厂代表项（国际站优先于 `-cn` 站，跨厂转售仅作非原厂渠道保留）；同 Provider 内区域前缀与 `/routers/` 副本折叠为 `aliases`，同站点不同价子型号独立保留并标记 `derived: true`；热门度按 `release_date` 新鲜度 × 全库 `adoption` 接入广度取 `log2(adoption + 2)` 做对数压缩后按厂内相对计分（子变体权重 `0.25`，`flash` / `lite` / `mini` / `nano` / `haiku` 轻量档权重 `0.85`），剔除纯生图/纯音频/纯视频与向量/重排模型，图文音多模态输出降权 `0.05`；预设直接以 `provider/model` 作为展示名。已删除旧版行下时间编辑子行与草稿代码；[PriceOverridesDialog.tsx](../src/renderer/components/PriceOverridesDialog.tsx) 保持 7 列单行结构：带时段峰谷的预设项在 `入 $...` 左侧显示 `Clock` 小图标，悬停以 `position: fixed` 气泡按 `高峰期（2x）` / `低谷期（0.5x）` → 折算单价 → 本地时段三行展示；点选后在「模型 ID」单元格同行右侧出现紧凑 `role="switch"` 「峰谷」胶囊（整行 `align-items: center` 严格居中），悬停按当前输入框实时基础单价 × `factor` 动态展示峰/谷单价并支持 `Escape` 仅收起气泡，`multipliersEnabled = false` 时胶囊置灰且保存后下次仍保留关闭态。
  - 模型 ID 联想仅使用四家提供方近 92 天保留记录中的已出现模型，候选池不受顶栏筛选限制。聚焦或输入即打开联想，无下拉箭头。空输入和搜索结果均按「当前时间窗及可见提供方内优先 → 组内未定价优先 → 按组内对应范围的 token 用量降序（范围外用近 92 天总量）→ 模型 ID 字母序」排列。同一模型不可占用多行；新增模型须通过失焦和保存校验，历史已保存行不受此限制。
  - 缓存读取 / 创建未声明单价时不出现在预设说明中，填入预设后留空、详情显示 `—`；计费仍以输入单价兜底。随包快照重新生成时会同步上游目录与费率，和兜底规则无关。
  - 「选择预设」交互：搜索框为空时对 `providerRank < 10` 的头部原厂各取前两款非衍生正代主力做两轮轮询首屏，再按厂商顺位分块追加其余 `primary` 代表；已填模型 ID 的行打开时自动将完整 `row.model.trim()` 预填进搜索框并单次 `select()` 全选（后续输入不再重复聚焦/全选），非空搜索词走统一搜索（忽略 `- _ . /` 与空格分隔符做容错匹配，按精确 / 前缀 / 原始子串 / 模糊四级相关性排序，普通词优先原厂代表；单段 `<provider>/<model>` 查询会拆出右侧模型名并剥离思考挡位、快照日期与 `-free` 后缀的基础名召回，仅保留对应模型且按「同渠道精确 → 同渠道基础款 → 同渠道前缀 → 跨渠道精确 → 跨渠道基础款 → 其余模糊命中」排序，不再拼接无关兜底模型）；下拉项仅在模型 ID 实际横向截断时，于列表外以 `position: fixed` 视口夹紧的自绘气泡展示完整名称（不使用原生 `title`，默认上方、空间不足翻至下方），鼠标移出、列表滚动、搜索词变化、关闭菜单或窗口 `resize` / `blur` 时立即清除；预设菜单固定 `560px` 宽，选项行高 `30px`、间距 `2px`，按最多 `9` 整行（`342px`）量化高度，视口不足时以 `rowsFit` 取整行数精确收缩，消除底部半行裁切。

### 2.3 账号页、托盘额度小面板与特殊交互
- **主面板「账号」页（原「限制」页）顶部对齐账号胶囊栏与额度条**：
  - 探测并行运行，已识别账号先完成就更新读数或诊断，节流同步到主面板与托盘；全部结束后统一发布时间并保存缓存。
  - 每个提供方标题右侧按两列主栅格同行渲染有序账号胶囊栏（`current` 居最左第 1 列，胶囊 `line-height: 1.4` 完整容纳邮箱下延笔画；下方各窗口额度列严格按同一完整账号列序对齐，缺失项渲染空占位槽），下方 `32px` 额度条内不再重复显示邮箱，仅展示剩余百分比与徽章；非当前可切换的 Codex / Antigravity 胶囊常态无常驻按钮、悬停/聚焦浮现 `切换` 轻提示，点击弹出默认聚焦「取消」的二次确认切号弹窗；存在凭证过期 / 缺少 `agy` CLI / 刷新失败 `issue` 的账号胶囊禁用切号并常驻琥珀色警告图标（刷新中切换为琥珀色旋转 `LoaderCircle`），其列下额度条采用暗琥珀 45° 斜纹警示态与细琥珀内描边（刷新中叠加横向流光动画），悬停/聚焦/点击弹出精简诊断浮层（`cli_missing` 附官方安装页链接 `https://antigravity.google/product/antigravity-cli`，`manual` 过期账号附「账号管理」入口，并提供保焦「重试」按钮）。
- **Antigravity 额度顺序、窗口命名与自动续期**：
  - Codex 会话窗口标签统一为 `5-Hour`（搭配 `Weekly` / `Monthly`）；[usageLimits.ts](../src/shared/usageLimits.ts) 对 Antigravity 窗口按模型家族优先分组再按时长排序：`Gemini · 5-hour` → `Gemini · Weekly` → `Claude & GPT (shared) · 5-hour` → `Claude & GPT (shared) · Weekly`（其他提供方相对顺序不变）。
  - Antigravity 周额度耗尽时，保留被停用的同家族 5 小时窗口并按 `0%` 剩余计入主面板池均值和托盘。与 Codex / Claude 采用相同的恢复规则：无独立计时器且 5 小时额度未耗尽时，按周重置时刻显示倒计时及回血量，不显示 5 小时匀速刻度；不同模型家族互不影响。
   - Antigravity 额度探测全面由本机官方 `agy usage --json` 完成（已移除未公开内部接口与 `agyRenewal.ts`）；非活跃账号不参与 5 分钟后台轮询与切号后顺带刷新，仅在「账号」页或托盘手动刷新时经隔离临时沙盒串行执行（单并发 + 3–6 秒随机错峰 + 同账号 10 分钟内存冷却）并回写轮转 token 至 `userData` 加密缓存，绝不修改本机外部或 `~/.t3` 目录文件。
   - 探测统一使用白名单环境与临时工作目录，活跃账号保留系统原生鉴权；非活跃账号使用 `.gemini/antigravity-cli` 文件鉴权，仅在临时副本兼容历史 `oauth-personal`，命令失败或取消也保护有效轮转。仅明确 OAuth 拒绝才判过期；环境、格式或网络故障保留上次额度。活跃账号探测不受非活跃串行队列阻塞，且在明文临时 token 确认擦除后才释放执行槽位。
  - `limits-cache.json` 持久化最近一次有效读数，冷启动立即恢复旧值后再刷新；已移除页面底部全局黄色警告栏，改为异常账号始终保留在提供方邮箱胶囊栏（即使无缓存窗口读数），通过胶囊常驻警告图标与悬浮诊断浮层分级展示「凭证过期 / 缺少 `agy` CLI / 刷新失败」恢复引导；限额详情浮层不再展示「来源」行。
- **Codex 重置券兑换**：
  - 单行 `32px` 额度条左侧显示同池多账号 `↻ +XX%` 回血预期，白色 `2px` 匀速刻度线使用 `--limit-tick-at` 同时驱动轨道镂空，悬停或键盘打开统一详情 `popover="auto"` 展示各账号余量与重置券。
  - 「使用重置」仅先收起浮层并打开独立的 `使用重置券？` 二次确认弹窗，**默认聚焦「取消」防回车误触**；额度探测与重置券兑换全面切换为官方 `codex app-server`（[codexSandbox.ts](../src/main/limits/probes/codexSandbox.ts) 统一支持全部账号形态并做 `auth.json` CAS 安全写回），服务端保留跨账号别名串行互斥锁、粘性 `idempotencyKey` 防重放及兑换后退避重查。
- **托盘额度小面板（[tray.ts](../src/main/tray.ts)、[trayPanel.ts](../src/main/trayPanel.ts)、[TrayPanel.tsx](../src/renderer/components/TrayPanel.tsx)）**：
  - 左键单击托盘图标（`400ms` 去抖防双击闪跳）贴近任务栏四向边缘弹出 `360px` 宽（高度自适应、上限 `520px`）独立无边框面板（双击不额外切换主窗），采用四列固定槽位对齐（窗口短标签 + 进度条与匀速刻度 + 右对齐百分比 + 右对齐本地绝对重置时刻 `HH:mm` / `周XHH:mm` / `M/D HH:mm`，其中 `1 <= days <= 7`（含同星期几相差 7 天）统一走 `周XHH:mm`，无重置时间保留空占位槽），`current` 账号组内第 1 位显示，移除行内原生 `title` 与整行焦点捕获，改为面板顶层自绘暗色微提示按目标单元格独立命中（额度条撑满行高热区并支持满血无计时反馈、百分比精确 1 位小数、`周XHH:MM` 悬浮显示 `MM月DD日 周XHH:MM`、窗口简称/超长邮箱与重置券独立提示）、Codex 重置券只读徽章（不在小面板直接兑换）及行内二次确认切号（默认聚焦 `取消`、支持 `Esc` 分级取消与切号期 `blur` 保护），底部提供「刷新」与「打开主面板」。
   - 右键只提供「显示主面板」、分隔线和「退出」。仍可经左键面板的「打开主面板」、右键「显示主面板」或再次启动应用唤起并聚焦主面板。
   - 外部失焦需持续 120 ms 才收起面板；重新聚焦取消收起，显式关闭不等待，额度刷新结束不主动抢焦点。
  - 悬停托盘 Codex 重置券徽章显示张数与过期倒计时（如 `2张重置券 · 2天16小时后过期`）；到期显示 `N张重置券 · 已到期`，缺少有效到期时间时只显示 `N张重置券`。

### 2.4 应用更新与分发（[updater.ts](../src/main/updater.ts)）
- **发布源与触发策略**：通过公开 GitHub Releases（当前配置 `Henry-916/T3-like-UsageBoard`）检查新版本；打包后启动延迟 `10s` 首检并每 `4h` 静默复检（404 / 离线及无新版静默忽略）。「关于与更新」提供手动检查（`manual: true`），顶栏更新胶囊继续提供下载与安装入口。无新版/失败提示在顶栏 `.titlebar-update-feedback` 中显示（`4s` 自动收起且支持 `×` 关闭）；停留在「关于与更新」时仅在页内显示该反馈。
- **跨版本复检与下载前核对**：已发现或已下载更新时，仍静默复检，不闪回检查态；网络失败保留现有版本及下载目标。发现比已下载版本更高的正式版后切回可下载状态，安装版暂停退出时自动安装，直到新版下载完成。下载前优先等正在进行的检查；最近一次成功检查超过 `60s` 或未成功检查过则静默核对，失败沿用缓存目标，已撤回则不再下载。
- **安装版（NSIS）与便携版（Portable）双通道**：
  - **安装版**：接入 `electron-updater`（`autoDownload = false`），安装前经 [index.ts](../src/main/index.ts) `prepareQuitForUpdate()` 协调关闭到托盘状态、清理登录与续期任务并销毁托盘后再调用 `quitAndInstall(false, true)`；
  - **便携版**：直接请求 GitHub Releases API 校验语义版本与可信下载域名，以独占 `.part` 句柄流式下载至系统「下载」目录并校验字节数后原子重命名，最后定位至资源管理器。

---

### 2.5 后台自动化与提醒小窗
- 「设置 → 自动化」下所有开关默认关闭，开启后全天生效，可选择参与账号；设置即时写入 `config.json`。冷却、重置券状态和最近 100 条执行记录单独保存在 `automation-state.json`，冷启动不阻塞托盘与主窗口创建。
- 仅 **Codex** 支持自动唤醒（已彻底移除 Antigravity 自动唤醒链路以降低风控风险；Claude Code 与 OpenCode 亦不参与，旧配置与历史执行记录向后兼容读取）：当本次运行观测到**周额度（`window.kind === 'weekly'`）**由已耗用恢复为满额、且未开启新计时（含提前重置情形）时，在隔离临时目录触发简短唤醒消息并安全回写轮转凭据；5 小时窗口重置不触发自动唤醒。重置时间后 15 秒定点补检到期批次，成功冷却 4 小时，失败后有界重试。
- 「执行记录」页按本地自然日分组（纯图标收起/展开，无单日统计数），默认选中「成功」分段，右上角提供带提供方图标的「按动作筛选」`popover="auto"` 菜单（`全部动作` / `[Codex] 自动重置` / `[Codex] Weekly`，历史 Antigravity 记录保留在 `全部` 下可见）及原地两步确认「清空」（仅清空 `history`，保留冷却与重置券状态）；行内右侧以纯圆点指示状态，点击单行手风琴聚焦展开模型、耗时、说明与精确时间，切换筛选时自动收起。
- Codex 重置券到提醒时刻先实时复检。仍有已耗用额度才显示右下角不抢焦点的提醒，通常到期前 5 分钟自动使用；临期首次提醒留取消缓冲，时间不足则跳过。右上角 `×` 仅隐藏提醒，「取消本次」才永久取消该张券的排期。实际核销前再次复查券 ID、有效期及额度，并复用官方 `codex app-server` 沙盒通道。
- 「提前提醒」选「无」时，新发现的券不弹窗、不进入待撤销列表；到期前 5 分钟实时复检，仍有已耗用额度且未进入安全余量时写入防重复标记再核销。已提醒的券保留原排期与取消入口。

## 3. 硬性安全红线（所有改动与验收必须遵守）

1. **防御性保护 `~/.t3`**：保留 [cli.ts](../src/main/limits/probes/cli.ts) 与 [switchAccount.ts](../src/main/accounts/switchAccount.ts) 的物理路径护栏；严禁读取、写入、修改、删除或在 `~/.t3` 下启动外部 CLI。自动发消息必须使用系统临时目录，先清理凭据再删除目录，不能修改原生会话或切换激活账号。
2. **保护参考原图**：`docs/references/` 下所有参考截图始终保留无损原图，不得有损压缩或改动。
3. **零实弹兑换、配置投影与脱敏**：任何自动化测试、人工脚本或冷启动验收均**禁止**触发真实的 Codex 重置券兑换或真实模型推理，必须用 mock 验证；读取 `opencode.json` / `opencode.jsonc` 时仅投影提取模型 ID 与 `cost` 数值，严禁解码、缓存、打印或传递 `apiKey`、`headers`、`baseURL`、`options`；真实账号邮箱仅在应用 UI 显示，测试只用 `@example.com`；自动化状态、执行记录、通知和日志不得保存凭据、授权码或子进程原始输出。

---

## 4. 迭代规范归档索引（`docs/specs/`）

| 序号 | 版本 | 文档 | 主题摘要 |
| --- | --- | --- | --- |
| 001 | `v0.1.0` | [001-v0.1.0-initial.md](specs/001-v0.1.0-initial.md) | 独立桌面端初始架构、4 家解析器、定价与基础 UI 框架 |
| 002 | `v0.2.0` | [002-v0.2.0-antigravity-limits.md](specs/002-v0.2.0-antigravity-limits.md) | Antigravity 隔离自动续期、`limits-cache.json` 持久缓存、分级报错 |
| 003 | `v0.3.0` | [003-v0.3.0-ui-alignment.md](specs/003-v0.3.0-ui-alignment.md) | 6 张参考图 1:1 视觉与交互对齐、Codex 重置券兑换与二次确认 |
| 004 | `v0.3.1` | [004-v0.3.1-polish.md](specs/004-v0.3.1-polish.md) | 历史扫描与开关解耦、窗口最大化/还原按钮、Antigravity 图标与额度分组排序 |
| 005 | `v0.4.0` | [005-v0.4.0-auth-and-updates.md](specs/005-v0.4.0-auth-and-updates.md) | 精准识别本机已登录凭证、账号删除/隐藏、应用内隔离登录与 GitHub Releases 检查更新 |
| 006 | `v0.4.1` | [006-v0.4.1-ux-refinements.md](specs/006-v0.4.1-ux-refinements.md) | 检查更新微动画与固定顶栏胶囊、登录链接自动复制与免自动弹窗、提供方图标下拉 |
| 007 | `v0.5.0` | [007-v0.5.0-rebrand-tray-panel-account-switch.md](specs/007-v0.5.0-rebrand-tray-panel-account-switch.md) | 更名为 T3-like UsageBoard 与新 Logo、userData 迁移、分类条重设计、邮箱归并与快捷切号、托盘额度小面板 |
| 008 | `v0.5.1` | [008-v0.5.1-bundled-serif-font.md](specs/008-v0.5.1-bundled-serif-font.md) | 内置思源宋体可变字体、清空 T3 运行时代码、未定价不估算与 4 段费用条、当前账号置顶、限制页胶囊切号与托盘小面板精修 |
| 009 | `v0.5.2` | [009-v0.5.2-provider-qualified-models-and-opencode-pricing.md](specs/009-v0.5.2-provider-qualified-models-and-opencode-pricing.md) | 按上游 Provider 拆分模型统计（`<provider>/<model>`）、只读热加载 OpenCode 本地与目录定价、严格渠道隔离计价 |
| 010 | `v0.5.3` | [010-v0.5.3-ui-refinements.md](specs/010-v0.5.3-ui-refinements.md) | 分类条重排改名（`缓存读取 → 缓存创建 → 输入 → 输出`）、托盘「指哪显哪」悬浮与 `MM月DD日 周XHH:MM`、`账号 (A)` 改名与胶囊行高修复、移除「映射到」并引入每模型唯一的原厂价格预设、OpenCode `opencode.db` v3 目录计价、预设菜单 `560px` 整行量化、托盘 7 天 `周X` 修正与异常胶囊诊断浮层 |
| 011 | `v0.5.4` | [011-v0.5.4-whats-new-and-pricing-details.md](specs/011-v0.5.4-whats-new-and-pricing-details.md) | 全局统一 models.dev 内置快照与后台热更、峰谷预设图标与同行胶囊开关、Markdown 更新公告、模型详情两列单价表与两阶段刷新、费用总览会话数精简 |
| 012 | `v0.6.0` | [012-v0.6.0-period-details-and-ui-refinements.md](specs/012-v0.6.0-period-details-and-ui-refinements.md) | 小时/天叠层下钻与逐级返回、模型切换与价格联想、缓存单价纠偏、账号排序、跨版本更新复检、Antigravity 周额度联动；扫描分片与预热、图表悬浮优化、额度渐进刷新、顶栏刷新联动及字体瘦身 |
| 013 | `v0.6.1` | [013-v0.6.1-cache-hit-rate.md](specs/013-v0.6.1-cache-hit-rate.md) | token 总计栏缓存命中率、模型明细表可排序命中率列、模型详情底层命中率面积折线与右侧百分比轴、托盘重置券过期倒计时 |
| 014 | `v0.7.0` | [014-v0.7.0-automation.md](specs/014-v0.7.0-automation.md) | 自动化设置、额度重置后自动发消息、Codex 重置券到期提醒与自动使用 |
| 015 | `v0.7.0` | [015-v0.7.0-settings-ia.md](specs/015-v0.7.0-settings-ia.md) | 统一设置窗口、自动化分为三页、价格草稿离开保护 |
| 016 | `v0.7.0` | [016-v0.7.0-preferences-and-currency.md](specs/016-v0.7.0-preferences-and-currency.md) | 顶栏 USD/CNY 切换、偏好设置、启动到托盘与精简托盘右键菜单 |
| 017 | `v0.7.1` | [017-v0.7.1-antigravity-compliance-and-official-cli.md](specs/017-v0.7.1-antigravity-compliance-and-official-cli.md) | Antigravity 迁移官方 `agy usage --json`、非活跃号仅手动刷新与清理客户端伪装 |
| 018 | `v0.7.1` | [018-v0.7.1-codex-claude-compliance-and-agy-wakeup.md](specs/018-v0.7.1-codex-claude-compliance-and-agy-wakeup.md) | Codex 切换官方 `codex app-server` + CAS 回写、Claude Code `statusLine` 被动采集与移除唤醒/登录、Antigravity 非活跃号定点自动唤醒 |
| 019 | `v0.7.2` | [019-v0.7.2-cli-no-flash-agy-sandbox-and-memory-optimization.md](specs/019-v0.7.2-cli-no-flash-agy-sandbox-and-memory-optimization.md) | 后台 CLI 隔离与托盘防失焦、Antigravity 文件鉴权与轮转保护、窗口和 Worker 空闲回收及渲染分包 |
| 020 | `v0.7.3` | [020-v0.7.3-performance-and-execution-history.md](specs/020-v0.7.3-performance-and-execution-history.md) | 用量/额度全链路刷新与冷启动性能优化、周额度专属自动唤醒、执行记录 100 条留存与日期分组/图标动作筛选/纯圆点手风琴改版 |
| 021 | `v0.7.4` | [021-v0.7.4-usage-summary-cache.md](specs/021-v0.7.4-usage-summary-cache.md) | 主面板首帧 SWR 快照缓存与视图提示缓存（窗口重建/重开秒开并后台静默同步） |
| 022 | `v0.7.4` | [022-v0.7.4-two-phase-windowed-refresh.md](specs/022-v0.7.4-two-phase-windowed-refresh.md) | OpenCode SQLite 隔离读取子 Worker 与时间窗窄读基础设施 |
| 023 | `v0.7.4` | [023-v0.7.4-antigravity-anti-risk-hardening.md](specs/023-v0.7.4-antigravity-anti-risk-hardening.md) | 移除 Antigravity 自动唤醒（仅保留 Codex）、非活跃 AGY 探针串行错峰与 10 分钟冷却、切号不连带探测非活跃号 |
| 024 | `v0.7.4` | [024-v0.7.4-on-demand-window-refresh.md](specs/024-v0.7.4-on-demand-window-refresh.md) | 纯按需时间窗扫描（取消后台 92 天自动补扫）、托盘/最小化恢复 ≥30 秒自动刷新与 24h 自然整点小时分桶 |
| 025 | `v0.8.0` | [025-v0.8.0-external-channels-foundation.md](specs/025-v0.8.0-external-channels-foundation.md) | 外部渠道声明式钱包与 ACS3 代金券底座、独立加密存储与缓存、环境变量自动发现与凭据指纹隔离（首批 DeepSeek / 阿里云代金券） |
| 026 | `v0.8.1` | [026-v0.8.1-external-channel-registry.md](specs/026-v0.8.1-external-channel-registry.md) | 独立签名规则库（Ed25519 + 防回放水位 + 吊销列表）、本地无联网用量估算原语与峰谷时段计价 |
| 027 | `v0.8.0` | [027-v0.8.0-external-channels-ui.md](specs/027-v0.8.0-external-channels-ui.md) | 外部渠道主面板单账号余额卡片与代金券比例条、统一环境变量展示文案、阿里云 RAM 策略直达链接与分步 AI 引导提示词 |
| 028 | `v0.8.1` | [028-v0.8.1-external-channels-ui-polish.md](specs/028-v0.8.1-external-channels-ui-polish.md) | 其他账号管理界面与表单细节打磨、单账户本地估算约束 |
| 029 | `v0.8.1` | [029-v0.8.1-registry-local-ledger-and-opencsg.md](specs/029-v0.8.1-registry-local-ledger-and-opencsg.md) | 签名规则库分发本地用量估算插件（OpenCSG） |
| 030 | `v0.8.1` | [030-v0.8.1-plugin-icons-and-marketplace.md](specs/030-v0.8.1-plugin-icons-and-marketplace.md) | 随插件签发的图标与简介、插件市场分段视图与实时搜索 |
| 031 | `v0.8.1` | [031-v0.8.1-plugins-settings-tab.md](specs/031-v0.8.1-plugins-settings-tab.md) | 设置页独立「插件」Tab（默认「已安装」）与「其他账号」空状态跳转 |
| 032 | `v0.8.1` | [032-v0.8.1-zero-preinstall-and-plugin-meta.md](specs/032-v0.8.1-zero-preinstall-and-plugin-meta.md) | 全插件零内置预装、作者与插件类型标签展示及阿里云新版引导提示词 |
| 033 | `v0.8.2` | [033-v0.8.2-pricing-and-multipliers-hardening.md](specs/033-v0.8.2-pricing-and-multipliers-hardening.md) | `models.dev` v8 快照升级、阶梯缓存继承、精确查表优先及三值倍率与 `ultrafast` 修复 |
| 034 | `v0.8.2` | [034-v0.8.2-readers-refresh-and-dst-hardening.md](specs/034-v0.8.2-readers-refresh-and-dst-hardening.md) | OpenCode 窄窗刷新缓存与角色过滤、Codex/Claude 去重与 24h 夏令时边界修复 |
| 035 | `v0.8.2` | [035-v0.8.2-memory-and-instant-open-optimization.md](specs/035-v0.8.2-memory-and-instant-open-optimization.md) | 切号脱离进程树、45 秒闲置回收与单提供方懒读、托盘常驻与渲染包压缩（含 Antigravity 扫描缓存压重清理） |
| 037 | `v0.8.3` | [037-antigravity-unified-slot-auth-and-switch.md](specs/037-antigravity-unified-slot-auth-and-switch.md) | Antigravity unified/legacy 双槽位凭据适配、跨槽原子切换、沙箱探测与登录兼容 |
| 038 | `v0.8.3` | [038-usage-refresh-latency-optimization.md](specs/038-usage-refresh-latency-optimization.md) | 用量刷新延迟优化（零字节 WAL 指纹、本地账本窄窗单飞与扫描热路径） |
| 039 | `v0.8.3` | [039-remove-context-tiered-pricing.md](specs/039-remove-context-tiered-pricing.md) | 移除上下文长度阶梯计价、统一标准单价与峰谷倍率，内置费率快照升至 v9 |
| 040 | `v0.8.3` | [040-antigravity-model-normalization-and-credman-fallback.md](specs/040-antigravity-model-normalization-and-credman-fallback.md) | Antigravity 新模型编号与后缀/变体归并、Windows 统一凭据无标记回退与脱敏诊断日志 |

> 后续每轮新需求在 `docs/specs/` 下按 `NNN-vX.Y.Z-<slug>.md` 递增新建；合入并完成版本发布后，如改变了全局默认行为，同步更新本页对应条目。
