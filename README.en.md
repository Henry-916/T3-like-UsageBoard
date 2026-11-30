<div align="center">
  <img src="resources/logo.svg" alt="T3-like UsageBoard" width="72" height="72" />
  <h1>T3-like UsageBoard</h1>
  <p>A standalone Windows desktop usage &amp; multi-account live quota monitor for <strong>Codex</strong>, <strong>Claude Code</strong>, <strong>OpenCode</strong>, and <strong>Antigravity</strong>.</p>
  <p>
    <a href="https://github.com/Henry-916/T3-like-UsageBoard/releases/latest">
      <img src="https://img.shields.io/github/v/release/Henry-916/T3-like-UsageBoard?style=flat-square&color=18181b" alt="Latest Release" />
    </a>
    <img src="https://img.shields.io/badge/platform-Windows%20x64-18181b?style=flat-square" alt="Windows x64" />
    <a href="LICENSE">
      <img src="https://img.shields.io/github/license/Henry-916/T3-like-UsageBoard?style=flat-square&color=18181b" alt="MIT License" />
    </a>
  </p>
  <p><a href="README.md">简体中文</a> · <strong>English</strong></p>
</div>

<p align="center">
  <img src="docs/assets/preview-hero.png" alt="T3-like UsageBoard dashboard and system tray quota popover" width="100%" />
</p>

> **Note:** The application UI is currently in Simplified Chinese (`zh-CN`).

## Overview

The dashboard design, local usage parsers, and core multi-account quota tracking are adapted from the MIT-licensed [T3 Code](https://github.com/pingdotgg/t3code) project (this repository is an independent community fork, not an official T3 release).

If you use **Codex, Claude Code, OpenCode, or Antigravity** on Windows and want a dedicated system-tray usage and quota monitor without keeping a full IDE open, T3-like UsageBoard extracts the usage board into a standalone Windows desktop app with extra desktop and multi-account workflow features.

### Standalone Desktop & Incremental Additions

- **Windows System Tray & Compact Quota Popover**: Closing the window minimizes to the system tray (with optional launch-at-startup). Left-click the tray icon to open a 360px borderless popover showing remaining quotas, pace ticks, local reset times, and reset credit counts without opening the main window.
- **One-Click Multi-Account Switching**: Switch active **Codex** and **Antigravity** accounts directly from the tray popover, the Accounts tab, or Account Management (confirmation dialog with Cancel focused by default, automatic encrypted snapshots to prevent refresh-token collisions, and targeted client restart without killing CLI sessions).
- **Isolated In-App Multi-Account Login**: Automatically discovers native local logins and lets you sign in to additional accounts inside isolated profiles (OAuth links are auto-copied without hijacking your browser; OpenCode supports Go API keys). Credentials are encrypted via Windows native `safeStorage` without modifying existing tool configs, and Antigravity tokens auto-renew in isolation via local `agy` CLI.
- **Provider-Isolated Pricing & Peak-Hour Presets**: Aggregates models per upstream provider (`<provider>/<model>`), bundles a `models.dev` pricing snapshot with background updates, supports official presets with peak/off-peak multiplier toggles, and read-only loads custom rates from local `opencode.json` / `opencode.jsonc`. Unknown relay prefixes are marked unpriced rather than guessed.
- **Installer & Portable Builds with In-App Updates**: Ships as both an NSIS installer and a standalone portable executable, with built-in GitHub Releases update checking and downloads.

### Core Capabilities Adapted from T3 Code

- **OLED-Black Usage Dashboard**: Track cost and token trends across `24h / 7d / 30d / 90d`, filter by provider, inspect 4-segment breakdowns (`Cache Read / Cache Write / Input / Output`), and drill into per-model rate tables.
- **Live Quota & Reset Credits**: Side-by-side multi-account quota bars with pace markers, recovery estimates, reset countdowns, and confirmation-guarded Codex reset credit redemption.

---

## Download & Usage

Download the latest Windows x64 build from [**GitHub Releases**](https://github.com/Henry-916/T3-like-UsageBoard/releases/latest):

| Package | Description |
| --- | --- |
| `*-setup-x64.exe` | **Installer (Recommended)**: Supports launch-at-startup and in-app auto-updates |
| `*-portable-x64.exe` | **Portable**: Zero-install standalone executable with in-app update download |

> [!NOTE]
> Both builds are currently **unsigned** Windows binaries. Windows SmartScreen may show a warning on first launch — click **More info → Run anyway**, or build from source below if you prefer to verify locally.

### Tray & Shortcuts

- **System Tray**: Left-click to toggle the live quota popover; right-click to open the main window, toggle launch-at-startup, check for updates, or quit.
- **Shortcuts**: `C` Cost / `T` Tokens / `A` Accounts, `Ctrl+Shift+1`–`4` switch time range, `R` refresh, `Esc` dismiss popovers or hide to tray.

---

## More Previews

<p align="center">
  <img src="docs/assets/preview-accounts.png" alt="Multi-account live quota view" width="88%" />
</p>

> All screenshots above are rendered with fictional demo data.

---

## Privacy & Security

- **Local-First, No Custom Backend**: All history logs are parsed locally. Prompts, conversation logs, emails, and API keys are never uploaded to any third-party backend.
- **Minimal Network Calls**: Outbound requests are limited to official provider quota endpoints, public pricing metadata from `models.dev`, and GitHub Releases update checks.
- **OS-Level Credential Encryption**: In-app logins and imported credentials are encrypted using Windows `safeStorage` under `%APPDATA%\t3-like-usageboard`. Reading `opencode.json` projects only model pricing fields and never reads or caches secrets.
- **Irreversible Action Guard**: Redeeming a Codex reset credit requires explicit confirmation (defaulting focus to Cancel) and cannot be undone once confirmed.

---

## FAQ

<details>
<summary><strong>Why do some models show as unpriced?</strong></summary>

Models behind unknown or private relay prefixes are intentionally marked unpriced instead of guessing rates. You can pick an official preset or set custom rates under Settings → Custom Model Prices.
</details>

<details>
<summary><strong>Why does Antigravity ask for the <code>agy</code> CLI?</strong></summary>

Antigravity desktop tokens expire roughly every hour and require the official CLI channel to renew. Installing the official [Antigravity CLI](https://antigravity.google/product/antigravity-cli) allows UsageBoard to refresh tokens automatically inside an isolated temporary directory without touching your existing setup.
</details>

<details>
<summary><strong>Are macOS or Linux supported?</strong></summary>

This project currently focuses exclusively on Windows x64 desktop integration, tray UX, and Windows credential storage.
</details>

---

<details>
<summary><strong>Build from Source &amp; Development</strong></summary>

Requirements: Windows 10/11 x64, Node.js 24+, pnpm.

```powershell
pnpm install
pnpm dev
```

Verify and package:

```powershell
pnpm typecheck
pnpm test
pnpm build
pnpm package:win
```

`pnpm package:win` outputs both `*-setup-x64.exe` and `*-portable-x64.exe` in `dist/`.

#### Local Scan Smoke Check

Verify scanning against your own last 90 days of local history using a temporary cache (does not modify source settings; outputs aggregated cost/token JSON only, with no logs or credentials):

```powershell
$env:USAGE_SMOKE_SUMMARY = Join-Path $env:TEMP 'usage-summary.json'
pnpm exec vitest run tests/usageService.test.ts
Remove-Item Env:USAGE_SMOKE_SUMMARY
```

</details>

---

## Credits & License

- UI and usage parsing are adapted from the MIT-licensed [T3 Code](https://github.com/pingdotgg/t3code). This project is an independent derivative and is not affiliated with T3.
- Public model pricing data powered by [models.dev](https://models.dev).
- See [LICENSE](LICENSE) and [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) (including the OFL-1.1 notice for bundled Source Han Serif SC).
