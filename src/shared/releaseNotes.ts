import { APP_VERSION } from './version'

export interface ReleaseNote {
  version: string
  date?: string
  markdown: string
  markdownEn?: string
}

/**
 * The current note drives the one-shot upgrade notice. Reading the bundled
 * archive does not affect that notice.
 */
export const releaseNote: ReleaseNote = {
  version: APP_VERSION,
  markdown: `
### Antigravity 新版凭据与模型适配
- **统一凭据双槽位支持**：适配 Antigravity 新版统一凭据（\`gemini:antigravity-unified\`）并保留旧版凭据向后兼容，支持无标记文件回退识别、同槽/跨槽安全切换、沙箱探测与新增账号登录。
- **新模型识别与归并**：补齐 Gemini Helium / Neon / Hydrogen / Carbon 与 Claude 5.5 等内部编号映射，统一处理 \`xhigh\` 思考档位、实验变体后缀与去版本号新命名，修复历史缓存中出现未识别编号或重复拆分模型的问题。

### 刷新速度与定价体系精简
- **用量刷新加速**：优化零字节 WAL 文件指纹、本地账本窄窗单飞刷新与扫描热路径，缩短切换窗口与日常刷新延迟。
- **统一定价与 v9 费率快照**：移除上下文长度阶梯计价，统一按标准单价与峰谷时段倍率计费，并将内置 \`models.dev\` 费率快照升级至 v9。
`.trim(),
  markdownEn: `
### Antigravity Unified Credentials & Model Support
- **Dual-Slot Credential Compatibility**: Added support for Antigravity's unified Windows credential (\`gemini:antigravity-unified\`) alongside legacy compatibility, including markerless fallback discovery, atomic same-slot/cross-slot switching, sandbox probing, and login.
- **New Model Recognition & Normalization**: Added verified ID mappings for Gemini Helium, Neon, Hydrogen, Carbon, and Claude 5.5, unified \`xhigh\` effort / variant suffix stripping and unversioned Gemini naming, and fixed split model entries and unresolved \`antigravity-model-*\` fallbacks.

### Refresh Latency & Pricing Simplification
- **Faster Usage Refresh**: Optimized zero-byte WAL fingerprints, single-flight narrow-window local ledger refreshes, and hot scan paths to cut refresh latency.
- **Unified Flat Pricing & v9 Snapshot**: Removed context-length tiered pricing in favor of standard rates plus peak multipliers, and upgraded the bundled \`models.dev\` snapshot to v9.
`.trim()
}

export const releaseNotes: readonly ReleaseNote[] = [
  releaseNote,
  {
    version: '0.8.2', date: '2026-12-20',
    markdown: `
### 内存占用与响应速度优化
- **后台内存治理与秒开体验**：切号重启外部客户端改经 \`explorer.exe\` 脱离父进程树；缩短后台凭据辅助进程与用量 Worker 闲置回收周期（45 秒），按需加载单提供方扫描缓存，消除后台轮询共振导致的常驻高内存；托盘小面板改为常驻复用并合并隐藏期刷新广播，渲染产物开启压缩与依赖精简。
- **Antigravity 扫描缓存压缩**：新增单库内无损压重与过期连通分量清理，显著缩减本地 \`scan-cache-antigravity.json\` 体积并降低扫描内存开销。

### 计价、倍率与扫描准确性修复
- **定价与倍率链路加固**：升级内置 \`models.dev\` 费率快照至 v8（自动淘汰旧坏缓存），修复多阶梯上下文缓存单价继承、精确模型名优先查表、三值倍率逻辑与 \`ultrafast\` 规则求值。
- **读取器与时间窗边界修复**：修复 OpenCode 窄窗刷新污染宽窗缓存与非 assistant 行误过滤、Codex 重复 \`response_id\` / fork 窗口 / 局部设置回退、Claude 去重以及 24 小时视图夏令时边界问题。
`.trim(),
    markdownEn: `
### Memory Lifecycle & Responsiveness
- **Background Memory & Instant Open**: Detached restarted clients (Codex / Antigravity) via \`explorer.exe\` so they no longer stay under the UsageBoard process tree; tightened idle drain to 45s for the PowerShell credential helper and background usage worker with single-provider lazy cache reads; kept the tray popover warm with coalesced hidden broadcasts and enabled renderer bundle minification.
- **Antigravity Scan-Cache Compaction**: Added lossless in-database deduplication and expired connected-component pruning to shrink \`scan-cache-antigravity.json\` and reduce scan memory usage.

### Pricing, Multipliers & Scanner Fixes
- **Pricing & Multiplier Hardening**: Upgraded the bundled \`models.dev\` snapshot to v8 (automatically invalidating stale caches) and fixed context-tier cache inheritance, exact-lookup priority, three-valued AND multiplier evaluation, and \`ultrafast\` rule handling.
- **Reader & DST Boundary Fixes**: Fixed OpenCode narrow-window overlay leakage and non-assistant SQL filtering, Codex duplicate \`response_id\` / fork window / partial thread settings handling, Claude deduplication, and 24-hour DST boundaries.
`.trim()
  },
  {
    version: '0.8.1', date: '2026-12-15',
    markdown: `
### 插件系统与插件市场
- 新增独立「插件」设置页（默认展示「已安装」，可切换「插件市场」浏览、搜索、安装、卸载与检查更新）；插件目录经 Ed25519 独立签名规则库分发，随条目展示图标、简介、作者与插件类型标签，安装确认卡片明示类型、作者、请求地址与所需凭据。
- **DeepSeek**、**阿里云代金券** 与 **OpenCSG** 全部改为零内置预装、由用户在插件市场按需安装；支持无联网的本地用量估算与峰谷时段计价（如 OpenCSG 按本机 OpenCode 用量扣减余额并标注「估算余额」）。

### 其他账号与额度趋势
- 「外部渠道」更名为「其他账号」，未安装插件时提供「前往插件安装」快捷入口；阿里云接入引导优化为单行按步骤排列操作按钮，并直接完整展示可一键复制的 AI 引导提示词；修复起算时间输入允许 6 位年份及未保存表单离开拦截问题。
- 修复多账号额度池消耗趋势统计口径：未触发倒计时的满额账号现一并纳入全池平均预期，消除剩余量与「消耗偏快」提示错位的问题。
`.trim(),
  },
  {
    version: '0.8.0', date: '2026-12-14',
    markdown: `
### 外部渠道余额与代金券
- 新增外部渠道余额看板，首批内置 **DeepSeek** 与 **阿里云代金券**，与现有本地 4 家用量/额度配置及缓存物理隔离。
- 自动发现本机 \`DEEPSEEK_API_KEY\` 环境变量（主面板、设置与托盘统一显示「来自环境变量」，悬停可查看变量名），支持切换 Key 时自动清理旧缓存并独立启动轮询；手动添加的账号凭据仅在本机加密保存。
- 统一设置新增「外部渠道」管理页，支持账号增删改、启用开关与连通验证；阿里云代金券表单内置最小权限 RAM 策略教程、控制台直达链接、一键复制策略与分步 AI 引导提示词。

### 账号页、筛选与托盘
- 主面板「账号」页新增外部渠道区块：单账号钱包采用大字号纯余额卡片，多账号自动分币种合计；阿里云代金券展示剩余余额比例条、最早到期日与有效券明细浮层，到期自动本地重算。
- 顶栏提供方筛选在「账号」页支持显隐外部渠道；托盘小面板支持按账号独立开关「固定到托盘」，互不影响主面板筛选。
`.trim(),
  },
  {
    version: '0.7.4', date: '2026-12-14',
    markdown: `
### 用量刷新与响应
- 重新打开主面板时立即展示上次缓存的用量与视图状态，并在后台静默同步最新数据；从托盘或最小化恢复且距上次同步满 30 秒时自动刷新。
- 改为按需时间窗扫描并隔离 OpenCode 数据库读取，\`24 小时\`、\`7 天\`、\`30 天\` 及模型详情刷新大幅提速，仅切至更大范围时按需补扫。
- 过去 24 小时视图改为自然整点小时分桶，同一小时内刷新原地更新且时段标题稳定，跨整点自动滚动。

### Antigravity 与自动唤醒
- 为降低风控风险，移除 Antigravity 自动唤醒（仅保留 Codex 周额度自动唤醒）；非活跃 Antigravity 账号探测改为串行错峰并加入 10 分钟冷却，切号后不再顺带探测其他非活跃账号。
- 修复 Codex 周额度提前重置时未能触发自动唤醒的问题。
`.trim(),
  },
  {
    version: '0.7.3', date: '2026-12-09',
    markdown: `
### 刷新与流畅度
- 大幅加快「费用」「token」和「账号」页面的刷新速度，无新数据时几乎秒回，顶栏刷新仅更新当前所在页面。
- 优化冷启动、价格预设搜索与图表悬浮响应，后台静置时自动暂停无用计时。

### 自动唤醒
- 自动唤醒改为仅在周额度重置后触发，避免每 5 小时重复触发唤醒循环。

### 执行记录
- 全新改版执行记录：保留最近 100 条记录，按日期分组并支持单日收起/展开，点开单条记录即可查看模型、耗时与详细说明。
- 默认展示成功记录，支持按状态与带图标的动作类型筛选，以及原地二次确认一键清空。
`.trim(),
  },
  {
    version: '0.7.2', date: '2026-12-08',
    markdown: `
### 托盘与刷新
- 修复刷新额度时闪过黑框、托盘小面板自动收起的问题，刷新速度更快。

### Antigravity
- 修复非当前账号误报「登录已失效」及自动唤醒失败的问题；临时异常时保留上次额度。

### 内存占用
- 启动到托盘时不再预先加载隐藏主窗口，闲置后自动释放后台内存。
`.trim(),
  },
  {
    version: '0.7.1', date: '2026-12-08',
    markdown: `
### Antigravity
- 额度查询改由官方 \`agy usage --json\` 完成；非活跃账号停止 5 分钟后台轮询，仅手动刷新与开启自动唤醒的窗口到期时按需更新。
- 恢复非活跃账号的定点自动唤醒：仅在 5 小时窗口到期时通过临时沙盒执行官方 \`agy\`，令牌轮转安全回写，不触碰系统凭据。

### Codex
- 额度查询与重置券核销全面切换为官方 \`codex app-server\`，移除内部接口直调与客户端标识伪装。
- 补齐沙盒令牌安全回写：CLI 刷新或轮转登录态后按对比写回原凭据，外部已变更时自动跳过。

### Claude Code
- 改用官方 \`statusLine\` 机制零请求被动同步额度，自动无损兼容已有 HUD，可一键开启与还原。
- 移除自动唤醒与应用内登录，保留原生 \`~/.claude\` 与本地目录用量统计。
`.trim(),
  },
  {
    version: '0.7.0', date: '2026-12-07',
    markdown: `
### 统一设置
- 顶栏「设置」集中管理账号、模型价格、偏好与自动化。「偏好设置」可控制开机自启、启动到托盘及自定义汇率；「关于与更新」可回看本版和历史更新日志。
- 费用和 token 视图在时间范围左侧提供 \`USD\` / \`CNY\` 切换。人民币金额和模型详情单价按当前汇率换算，显示位数随汇率变化；自定义价格仍以美元录入。可在「偏好设置」中隐藏顶栏切换器；汇率自动更新，离线无缓存时使用 6.67。
- 托盘右键仅保留「显示主面板」与「退出」；左键仍打开额度小面板。

### 自动化设置
- **自动唤醒：** Antigravity、Codex 和 Claude Code 的短期额度重置后，可自动发一条短消息，启动新一轮额度计时。
- **自动重置：** Codex 仍有已用额度时，通常在重置券到期前 5 分钟自动使用。提前提醒可设为「无」；已提醒的券仍可在提醒窗或设置里取消本次。
- 自动化默认关闭，可指定参与账号，并查看最近 20 条执行记录。
`.trim(),
  },
  {
    version: '0.6.1', date: '2026-12-03',
    markdown: `
### 缓存命中率
- **token 视图总计：** 第五项改为「缓存命中率」，无输入时显示 \`—\`；费用视图仍显示「缓存节省」。
- **模型明细表：** 最右侧新增可排序的「缓存命中率」列（无输入项置底），将「占比」列调整至数值列最左侧，并修复切换排序列时数值高亮与表头不一致的问题。
- **模型详情趋势：** 费用和 token 趋势图底层新增同款青绿缓存命中率面积曲线与右侧百分比轴，空档不画底线；悬停或用方向键选择时段可同步查看命中率。

### 托盘面板
- **重置券过期提示：** 悬停 Codex 重置券角标直接显示张数与剩余过期时间（如 \`N张重置券 · M天H小时后过期\`）。
`.trim()
  },
  {
    version: '0.6.0', date: '2026-12-03',
    markdown: `
### 新增
- **按小时和天查看明细：** 点击明细表时间行可查看该时段的费用、token、模型明细及当天逐小时趋势。下钻模型详情或打开价格设置时弹窗逐层叠放，保留底层状态；按 \`×\`、\`Esc\` 或「取消」逐层返回。
- **模型详情原地切换：** 点击模型详情标题中的模型名，即可按当前指标浏览并切换同一时段或筛选范围内的其他模型。
- **自定义价格模型联想：** 点击模型 ID 输入框即可联想近 92 天出现过的模型，随顶栏筛选动态排序（当前范围优先，未定价项置顶，其余按 token 用量降序）。新增条目须校验模型 ID，历史价格仍可直接编辑。

### 优化
- **启动、切换与图表更流畅：** 优化用量扫描、缓存读写与折线图悬浮交互，冷启动首屏、切换时间范围与悬停查看更顺滑。
- **账号额度逐步显示 & 刷新联动：** 先探测完成的账号立即更新，不被慢账号阻塞；顶栏 \`刷新 (R)\` 优先刷新当前页并在后台同步另一侧数据。
- **内置字体瘦身：** 对内置思源宋体做无损子集化，保留常用简体中文、界面符号与完整可变字重，大幅减小安装包体积。
- **单价与账号列表细节统一：** 未声明的缓存单价显示为 \`—\` 或留空（不影响计费），单价表头统一使用 \`US$/M\`；账号管理与「账号」页统一按 Codex、Claude Code、OpenCode、Antigravity 排序。

### 修复
- **后台长驻也能检测到最新更新：** 即使已发现或下载旧版更新，后台仍会继续检测最新正式版；下载前若检查结果过旧会先重新核对。
- **Antigravity 周额度耗尽显示修复：** 同家族 5 小时窗口不再显示空白条，改为显示 \`0%\` 并在可用时附带周重置倒计时。
- **Antigravity 刷新失败降级修复：** 额度接口异常时不再展示难以理解的推算额度，而是保留上次有效读数并提示重试。
`.trim()
  },
  {
    version: '0.5.4', date: '2026-11-28',
    markdown: `
### 新增
- **支持峰谷时段计费：** DeepSeek、阿里云百炼、硅基流动等支持错峰定价的模型，现在会按对话发生的实际时间自动区分峰期与谷期计费。「自定义模型价格」中也支持预览预设的峰谷时段与价格，并通过「峰谷」开关随时启停。
- **内置离线模型价格库：** 随应用内置 \`models.dev\` 价格数据，即使不连外网也能开箱识别主流原厂与国内云渠道模型定价；联网状态下会在后台自动同步最新价格。
- **模型详情查看生效单价：** 打开任意模型详情后，悬停标题右侧的 \`?\` 即可查看输入、输出、缓存读写单价表，以及峰谷分档与上下文阶梯价。

### 优化
- **单模型刷新更快：** 在模型详情页点击刷新或按 \`R\` 时，会优先更新当前模型所属平台并增量读取新消息，刚结束对话也能秒级刷出最新统计。
`.trim()
  },
  {
    version: '0.5.3', date: '2026-11-27',
    markdown: `
- **交互过渡与排版细节打磨：** 补齐顶栏下拉菜单、弹窗与浮动弹层进退场过渡动画，提供方图标切换平滑交叉淡入淡出，用量趋势面积图切换度量或时间窗时支持平滑插值；修复长邮箱与数值挤压换行，托盘重置倒计时在 \`1~7\` 天内统一显示 \`周XHH:mm\`。
- **自定义模型价格预设与阶梯计价：** 接入在线 \`models.dev\` 预设搜索与一键填充，支持 \`>200K\` 上下文阶梯加价及角标展示；未定价模型在模型明细弹窗显示琥珀色 \`未定价\` 徽章并支持一键跳转配置。
- **OpenCode \`opencode.db\` v3 目录计价同步：** 只读读取本机 \`opencode.db\` 中的 \`models-dev:v3:catalog\`，自动补齐新模型单价与上下文阶梯缓存单价。
- **额度视图账号异常诊断与引导：** 修正 Windows 下 \`agy\` CLI 路径解析；异常账号常驻胶囊栏并展示诊断说明、安装引导及重试操作。
`.trim()
  },
  {
    version: '0.5.2', date: '2026-11-26',
    markdown: `
- 按上游渠道前缀 \`<provider>/<model>\` 拆分 OpenCode 与自定义 \`model_provider\` Codex 的模型统计、明细行与自定义价格。
- 只读热加载本机 \`opencode.json\` / \`opencode.jsonc\` 及 OpenCode \`models.json\` 缓存，保存新定价后点刷新即可免重启重算历史费用。
- 严格按渠道隔离计价，避免对未配置单价的中转渠道误套裸模型单价（统一标记为 \`未定价\`）。
`.trim()
  },
  {
    version: '0.5.1', date: '2026-11-26',
    markdown: `
- 内置思源宋体可变字体（\`SourceHanSerifSC-VF\`），统一跨机器渲染观感。
- 精修文案与计价口径：Codex 会话窗口改为 \`5-Hour\`，无单价模型统一标记 \`未定价\`。
- 全局将当前激活账号置顶排列，主面板新增顶部对齐账号胶囊栏与二次确认切号；托盘额度面板四列等宽对齐并支持行内切号。
`.trim()
  },
  {
    version: '0.5.0', date: '2026-11-25',
    markdown: `
- 首个公开版本：独立 Windows 桌面 AI 用量与实时额度看板，支持 Antigravity、Codex、Claude Code、OpenCode，内置托盘额度小面板、应用内隔离登录与快捷切号。
`.trim()
  }
]

export function latestReleaseNote(version: string): ReleaseNote | undefined {
  return version === releaseNote.version ? releaseNote : undefined
}
