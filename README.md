<div align="center">
  <img src="resources/logo.svg" alt="T3-like UsageBoard" width="72" height="72" />
  <h1>T3-like UsageBoard</h1>
  <p>独立的 Windows 桌面 AI 用量与多账号实时额度看板，支持 <strong>Codex</strong>、<strong>Claude Code</strong>、<strong>OpenCode</strong>、<strong>Antigravity</strong>，以及可扩展的第三方余额与代金券插件。</p>
  <p>
    <a href="https://github.com/Henry-916/T3-like-UsageBoard/releases/latest">
      <img src="https://img.shields.io/github/v/release/Henry-916/T3-like-UsageBoard?style=flat-square&color=18181b" alt="Latest Release" />
    </a>
    <img src="https://img.shields.io/badge/platform-Windows%20x64-18181b?style=flat-square" alt="Windows x64" />
    <a href="LICENSE">
      <img src="https://img.shields.io/github/license/Henry-916/T3-like-UsageBoard?style=flat-square&color=18181b" alt="MIT License" />
    </a>
  </p>
  <p><strong>简体中文</strong> · <a href="README.en.md">English</a></p>
</div>

<p align="center">
  <img src="docs/assets/preview-hero.png" alt="T3-like UsageBoard 主看板与托盘额度小面板预览" width="100%" />
</p>

## 项目定位

界面风格、本地用量解析与多账号额度监控的基础设计改编自 MIT 协议开源项目 [T3 Code](https://github.com/pingdotgg/t3code)（本项目不是官方发行版）。

如果你在 Windows 上日常同时使用 **Codex / Claude Code / OpenCode / Antigravity** 以及各类 API 渠道，但不想为了看用量、额度与余额专门开着整套 IDE，本项目把看板独立拆成了一个常驻系统托盘的轻量桌面工具，并补充了 Windows 桌面端、多账号与插件化余额监控所需的扩展能力。

### 独立桌面端与增量特性

- **Windows 托盘常驻与实时额度小面板**：默认启动到托盘且不预加载隐藏主窗口，关闭窗口自动隐藏，窗口与后台 Worker 闲置后自动回收内存，支持开机自启；左键单击托盘贴边弹出 360px 紧凑小面板，直接查看多账号余量、匀速消耗刻度、本地重置时刻、Codex 重置券数量（悬停看过期倒计时）以及固定到托盘的第三方余额/代金券，不用切主窗口。
- **多账号快捷切号与官方合规接入**：支持 **Codex** 与 **Antigravity** 在托盘小面板、主面板「账号」页及「设置 → 账号」内一键切号（二次确认防误触、自动加密快照备份防 refresh token 互挤，精准重启对应客户端而不误杀终端 CLI）；额度全面走官方渠道——Codex 经 `codex app-server`（含 CAS 安全写回）、Antigravity 经 `agy usage --json`（非活跃号仅手动刷新时在隔离沙盒串行错峰探测并带冷却）、Claude Code 经官方 `statusLine` 零请求被动同步（无损兼容已有 HUD，支持一键开启与还原）；支持应用内隔离登录 Codex、Antigravity 与 OpenCode Go（OAuth 链接自动复制、不强行拉起浏览器），凭证经 Windows 原生 `safeStorage` 加密存储，不改动原机工具目录。
- **签名插件市场与「其他账号」余额 / 代金券看板**：内置独立「设置 → 插件」与「设置 → 其他账号」，**零内置预装**、全部按需安装；插件目录与规则经 **Ed25519 独立签名规则库**（[T3-like-UsageBoard-Channels](https://github.com/Henry-916/T3-like-UsageBoard-Channels)，含防回放水位与吊销列表）分发，安装确认弹窗明示请求地址、认证方式与所需凭据；首批提供 **DeepSeek**（自动发现本机 `DEEPSEEK_API_KEY` 环境变量）、**阿里云代金券**（余额比例条、到期明细与最小权限 RAM 策略/AI 引导）及 **OpenCSG**（无联网的本地用量估算与峰谷时段计价），配置与凭据和本地四家数据物理隔离，支持单账号独立「固定到托盘」。
- **后台自动化（默认关闭）**：支持 **Codex 周额度**重置后「自动唤醒」（在隔离临时目录发一条短消息启动新一轮周计时，不再每 5 小时重复触发）与 Codex「自动重置」（仍有已用额度时在重置券到期前 5 分钟自动使用，可配置提前提醒时间或静默执行，并随时取消本次），支持按账号排除与最近 100 条按日分组的执行记录（含状态/动作筛选与详情展开）。
- **渠道隔离计价、峰谷单价与双币种显示**：按 `<provider>/<model>` 区分上游渠道；内置 `models.dev` 费率快照并后台热更，支持原厂价格预设、峰谷倍率开关与上下文阶梯价，只读热加载本机 `opencode.json` / `opencode.jsonc` 自定义单价，未知中转渠道统一标记为「未定价」；顶栏支持 `USD / CNY` 切换（自动同步参考汇率，支持自定义汇率与隐藏切换器）。
- **按需快刷、统一设置与原生简体中文体验**：缓存上次用量快照实现重开首帧秒显并后台静默同步，按需时间窗扫描（`24 小时 / 7 天 / 30 天` 窄窗快读、OpenCode 数据库读取隔离至子 Worker、过去 24 小时按自然整点小时分桶、窗口恢复满 30 秒自动刷新）；集中式「设置」统一管理账号、其他账号、插件、模型价格、偏好设置、自动化与历史更新日志；随包内置思源宋体可变字体子集；提供安装版与便携版双通道，支持通过 GitHub Releases 应用内检查与下载更新。

### 继承自 T3 Code 的核心能力

- **OLED 纯黑用量总览**：支持按 `过去 24 小时 / 7 天 / 30 天 / 90 天` 查看费用与 Token 趋势，按提供方筛选，按 `缓存读取 / 缓存创建 / 输入 / 输出` 四段拆解，展示缓存命中率与趋势曲线，支持按模型 / 按天 / 按小时下钻明细、原地切换模型与查看生效单价。
- **四家多账号实时额度与重置券**：多账号横向对齐展示剩余百分比、匀速刻度、回血预期与倒计时，支持 Codex 重置券余量展示与二次确认兑换。

---

## 下载与使用

前往 [**GitHub Releases**](https://github.com/Henry-916/T3-like-UsageBoard/releases/latest) 下载 Windows x64 构建：

| 安装包 | 说明 |
| --- | --- |
| `*-setup-x64.exe` | **安装版（推荐）**：支持开机自启与应用内自动下载更新 |
| `*-portable-x64.exe` | **便携版**：免安装直接运行，支持应用内检查并下载新版安装包 |

> [!NOTE]
> 两个构建目前均为**未签名**的个人开源版本，首次启动可能触发 Windows SmartScreen 提示，点击「更多信息 → 仍要运行」即可；如更偏好自行验证，可直接拉取源码本地构建。

### 常用交互与快捷键

- **系统托盘**：左键单击打开/收起实时额度与固定余额小面板；右键菜单提供「显示主面板」与「退出」（开机自启、启动到托盘与检查更新均在「设置」中配置）。
- **窗口快捷键**：`C` 费用 / `T` Token / `A` 账号，`Ctrl+Shift+1` 至 `4` 切时间范围，`R` 刷新当前视图，`Esc` 分级关闭弹层或隐藏到托盘。

---

## 更多界面预览

<p align="center">
  <img src="docs/assets/preview-accounts.png" alt="账号实时额度与外部渠道余额/代金券页预览" width="88%" />
</p>

<p align="center">
  <img src="docs/assets/preview-settings.png" alt="统一设置与签名插件市场预览" width="88%" />
</p>

> 以上截图均使用虚构演示数据生成。

---

## 隐私与安全

- **无自有后端、走官方通道**：应用完全在本地运行，不会上传你的对话正文、用量日志、账号邮箱或 API Key；Codex、Antigravity 与 Claude Code 分别通过官方 CLI（`codex app-server` / `agy usage --json`）与 `statusLine` 被动机制同步额度，无客户端伪装。
- **仅发起必要官方与公开请求**：对外网络请求仅包括向对应提供方官方通道查询实时额度、从 `models.dev` 拉取公开定价表、每日一次查询公开汇率（`open.er-api.com` / `api.frankfurter.dev`）、从公开签名规则库检查并验签插件目录更新，以及从 GitHub Releases 检查应用更新；第三方渠道插件仅在你手动安装并配置凭据后才向安装确认弹窗中明示的官方端点发请求，本地估算型插件（如 OpenCSG）完全离线计算；自动化功能默认关闭，仅在手动开启后才会在隔离临时目录执行 Codex 周额度唤醒或自动使用重置券。
- **凭证本机加密与物理隔离**：应用内登录、手动导入的凭据及外部渠道凭据均使用 Windows 本机 `safeStorage` 加密存储于 `%APPDATA%\t3-like-usageboard`（外部渠道配置、凭据与缓存同本地四家物理隔离）；读取 `opencode.json` 仅投影模型单价字段，不读取或缓存任何密钥。
- **Codex 重置券防误触**：手动兑换默认聚焦「取消」，需二次确认才会执行（消耗后无法撤销）；「自动重置」默认关闭，开启后默认提前 3 小时弹出提醒卡并支持随时取消本次。

---

## 常见问题

<details>
<summary><strong>如何接入 DeepSeek、阿里云代金券或 OpenCSG 等第三方余额？</strong></summary>

打开「设置 → 插件 → 插件市场」按需安装对应签名插件（安装确认弹窗会明示请求地址与所需凭据），再到「设置 → 其他账号」添加账号或启用自动发现的环境变量（如 `DEEPSEEK_API_KEY`）。添加后可在主面板「账号」页查看余额或代金券明细，也可按账号单独开启「固定到托盘」。
</details>

<details>
<summary><strong>为什么部分模型显示「未定价」？</strong></summary>

对于未知或私有中转前缀的模型，看板不会套用其他渠道价格盲目估算，而是直接标记为「未定价」。你可以在「设置 → 模型价格」中直接选择对应原厂预设，或手填单价。
</details>

<details>
<summary><strong>Antigravity 账号提示缺少 agy CLI 怎么办？</strong></summary>

Antigravity 额度查询与令牌续期统一通过官方 `agy` CLI 完成。安装官方 [Antigravity CLI](https://antigravity.google/product/antigravity-cli) 后，看板会在隔离临时目录中调用 `agy usage --json` 完成探测与续期，不修改原机系统配置；非活跃账号仅在手动刷新时按需串行探测。
</details>

<details>
<summary><strong>支持 macOS 或 Linux 吗？</strong></summary>

当前版本专注 Windows x64 的桌面窗口、系统托盘与本地凭证加密体验，暂未提供 macOS / Linux 构建。
</details>

---

<details>
<summary><strong>从源码构建与本地开发</strong></summary>

环境要求：Windows 10/11 x64、Node.js 24+、pnpm。

```powershell
pnpm install
pnpm dev
```

校验与打包：

```powershell
pnpm typecheck
pnpm test
pnpm build
pnpm package:win
```

`pnpm package:win` 会在 `dist/` 生成 `*-setup-x64.exe` 与 `*-portable-x64.exe`。

#### 本机扫描冒烟验证

验证本机过去 90 天的本地扫描结果（使用临时缓存，不修改数据源设置；输出仅含模型用量与费用聚合 JSON，不含日志正文或凭证）：

```powershell
$env:USAGE_SMOKE_SUMMARY = Join-Path $env:TEMP 'usage-summary.json'
pnpm exec vitest run tests/usageService.test.ts
Remove-Item Env:USAGE_SMOKE_SUMMARY
```

架构与历次规范记录见 [docs/CURRENT.md](docs/CURRENT.md)。

</details>

---

## 致谢与许可

- 界面与用量解析改编自 MIT 协议开源项目 [T3 Code](https://github.com/pingdotgg/t3code)，本项目为独立社区衍生版本，与 T3 官方无关。
- 定价目录与费率数据来源：[models.dev](https://models.dev)。
- 签名插件规则库：[T3-like-UsageBoard-Channels](https://github.com/Henry-916/T3-like-UsageBoard-Channels)。
- 许可声明见 [LICENSE](LICENSE) 与 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)（含内置思源宋体的 OFL-1.1 许可）。
