<div align="center">
  <img src="resources/logo.svg" alt="T3-like UsageBoard" width="72" height="72" />
  <h1>T3-like UsageBoard</h1>
  <p>独立的 Windows 桌面 AI 用量与多账号实时额度看板，支持 <strong>Codex</strong>、<strong>Claude Code</strong>、<strong>OpenCode</strong> 与 <strong>Antigravity</strong>。</p>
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

如果你在 Windows 上日常同时使用 **Codex / Claude Code / OpenCode / Antigravity**，但不想为了看用量和额度专门开着整套 IDE，本项目把看板独立拆成了一个常驻系统托盘的轻量桌面工具，并补充了 Windows 桌面端与多账号日常工作流所需的扩展能力。

### 独立桌面端与增量特性

- **Windows 托盘常驻与实时额度小面板**：默认启动到托盘，关闭窗口自动隐藏到托盘，支持开机自启；左键单击托盘贴边弹出 360px 紧凑小面板，直接看多账号余量、匀速消耗刻度、本地重置时刻与重置券数量（悬停可看过期倒计时），不用切主窗口。
- **多账号一键快捷切号与隔离登录**：支持 **Codex** 与 **Antigravity** 在托盘小面板、主面板「账号」页及「设置 → 账号」内一键切换当前激活账号（二次确认防误触、自动加密快照备份防 refresh token 互挤，精准重启对应客户端而不误杀终端 CLI）；支持应用内隔离登录更多账号（OAuth 链接自动复制、不强行拉起浏览器，OpenCode 支持 Go API Key），凭证经 Windows 原生 `safeStorage` 加密存储，不改动原机工具目录，Antigravity 通过本机 `agy` CLI 隔离自动续期。
- **后台自动化（默认关闭）**：支持「自动唤醒」（Antigravity / Codex / Claude Code 短期额度重置后，在隔离临时目录发一条短消息启动新一轮计时）与 Codex「自动重置」（仍有已用额度时在重置券到期前 5 分钟自动使用，可配置提前提醒时间或静默执行，并可随时取消本次），支持按账号排除与最近 20 条执行记录追踪。
- **渠道隔离计价、峰谷单价与双币种显示**：按 `<provider>/<model>` 区分上游渠道；内置 `models.dev` 费率快照并后台热更，支持原厂价格预设、峰谷倍率开关与上下文阶梯价，只读热加载本机 `opencode.json` / `opencode.jsonc` 自定义单价，未知中转渠道统一标记为「未定价」；顶栏支持 `USD / CNY` 切换（自动同步参考汇率，支持自定义汇率与隐藏切换器）。
- **统一设置与原生简体中文体验**：集中式「设置」窗口统一管理账号、模型价格、偏好设置、自动化与历史更新日志；随包内置思源宋体可变字体子集；提供安装版与便携版双通道，支持通过 GitHub Releases 应用内检查与下载更新。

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

- **系统托盘**：左键单击打开/收起实时额度小面板；右键菜单提供「显示主面板」与「退出」（开机自启、启动到托盘与检查更新均在「设置」中配置）。
- **窗口快捷键**：`C` 费用 / `T` Token / `A` 账号，`Ctrl+Shift+1` 至 `4` 切时间范围，`R` 刷新，`Esc` 关闭弹层或隐藏到托盘。

---

## 更多界面预览

<p align="center">
  <img src="docs/assets/preview-accounts.png" alt="账号实时额度页预览" width="88%" />
</p>

<p align="center">
  <img src="docs/assets/preview-settings.png" alt="统一设置与自动唤醒配置预览" width="88%" />
</p>

> 以上截图均使用虚构演示数据生成。

---

## 隐私与安全

- **无自有后端**：应用完全在本地运行，不会上传你的对话正文、用量日志、账号邮箱或 API Key。
- **仅发起必要官方与公开请求**：对外网络请求仅包括向对应提供方官方接口查询实时额度、从 `models.dev` 拉取公开定价表、每日一次查询公开汇率（`open.er-api.com` / `api.frankfurter.dev`），以及从 GitHub Releases 检查更新；自动化功能默认关闭，仅在用户手动开启后才会在隔离临时目录执行唤醒或自动使用重置券。
- **凭证本机加密**：应用内登录或手动导入的凭证使用 Windows 本机 `safeStorage` 加密存储于 `%APPDATA%\t3-like-usageboard`，读取 `opencode.json` 仅投影模型单价字段，不读取或缓存任何密钥。
- **Codex 重置券防误触**：手动兑换默认聚焦「取消」，需二次确认才会执行（消耗后无法撤销）；「自动重置」默认关闭，开启后默认提前 3 小时弹出提醒卡并支持随时取消本次。

---

## 常见问题

<details>
<summary><strong>为什么部分模型显示「未定价」？</strong></summary>

对于未知或私有中转前缀的模型，看板不会套用其他渠道价格盲目估算，而是直接标记为「未定价」。你可以在「设置 → 模型价格」中直接选择对应原厂预设，或手填单价。
</details>

<details>
<summary><strong>Antigravity 账号提示缺少 agy CLI 怎么办？</strong></summary>

Antigravity 桌面端登录令牌约每小时过期，需通过官方 `agy` CLI 刷新。安装官方 [Antigravity CLI](https://antigravity.google/product/antigravity-cli) 后，看板会在隔离临时目录中自动调用其完成续期，不修改原机配置。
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
- 许可声明见 [LICENSE](LICENSE) 与 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)（含内置思源宋体的 OFL-1.1 许可）。
