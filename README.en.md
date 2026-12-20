<div align="center">
  <img src="resources/logo.svg" alt="T3-like UsageBoard" width="72" height="72" />
  <h1>T3-like UsageBoard</h1>
  <p>A standalone Windows desktop usage &amp; multi-account live quota monitor for <strong>Codex</strong>, <strong>Claude Code</strong>, <strong>OpenCode</strong>, and <strong>Antigravity</strong>, with an extensible plugin marketplace for third-party balances and vouchers.</p>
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

If you use **Codex, Claude Code, OpenCode, Antigravity**, and external API providers on Windows and want a dedicated system-tray usage, quota, and balance monitor without keeping a full IDE open, T3-like UsageBoard extracts the usage board into a standalone Windows desktop app with desktop-native, multi-account, and plugin-based extensions.

### Standalone Desktop & Incremental Additions

- **Windows System Tray & Compact Quota Popover**: Starts minimized to the tray without preloading a hidden main window, minimizes to tray on close, reclaims idle window and background worker memory automatically, and supports launch-at-startup. Left-click the tray icon to open a 360px borderless popover showing multi-account quotas, pace ticks, local reset times, Codex reset credit counts (hover for expiry countdown), and pinned external channel balances/vouchers without opening the main window.
- **One-Click Multi-Account Switching & Official Provider Integrations**: Switch active **Codex** and **Antigravity** accounts from the tray popover, the Accounts tab, or Settings → Accounts (confirmation dialog defaulting to Cancel, encrypted snapshots to avoid refresh-token collisions, and targeted client restart without killing CLI sessions). Quota checks run exclusively through official channels: `codex app-server` (with CAS credential writeback) for Codex, `agy usage --json` (with serialized, staggered, cooldown-guarded isolated sandbox probes on manual refresh for inactive accounts) for Antigravity, and official zero-request passive `statusLine` sync (non-destructively wrapping existing HUDs with one-click toggle/restore) for Claude Code. Supports isolated in-app logins for Codex, Antigravity, and OpenCode Go (OAuth links auto-copied without hijacking your browser) encrypted via Windows `safeStorage`.
- **Signed Plugin Marketplace & External Balances / Vouchers**: Dedicated **Settings → Plugins** and **Settings → Other Accounts** pages with **zero preinstalled plugins** — everything is installed on demand. Catalog metadata and rules are distributed via an **Ed25519-signed registry** ([T3-like-UsageBoard-Channels](https://github.com/Henry-916/T3-like-UsageBoard-Channels)) with anti-replay watermarks and revocation lists; install confirmation cards explicitly disclose endpoints, auth types, and required credential fields. Initial plugins include **DeepSeek** (auto-discovers local `DEEPSEEK_API_KEY`), **Aliyun Cash Coupons** (remaining ratio bar, expiry breakdown, least-privilege RAM policy & AI setup prompt), and **OpenCSG** (network-free local usage ledger with peak/off-peak pricing). External channel configs, credentials, and caches are isolated from the four core providers and support per-account **Pin to Tray**.
- **Opt-In Background Automation**: Disabled by default. Includes **Codex Weekly Auto Wakeup** (sends a minimal prompt in an isolated temporary directory when a weekly quota resets to start the next weekly timer — no 5-hour loop) and **Codex Auto Reset** (redeems expiring reset credits 5 minutes before expiry while quota is used, with configurable advance reminder or silent execution and one-click cancellation), per-account exclusions, and a 100-entry daily-grouped execution history with status/action filters and expandable details.
- **Provider-Isolated Pricing, Peak-Hour Presets & Dual Currency**: Aggregates models per upstream provider (`<provider>/<model>`), bundles a `models.dev` pricing snapshot with background updates, supports official presets with peak/off-peak toggles and context tiers, read-only loads custom rates from local `opencode.json` / `opencode.jsonc`, and marks unknown relay prefixes as unpriced rather than guessing. Top bar offers a `USD / CNY` switcher powered by daily reference rates (with custom rate override and optional switcher hiding).
- **Fast On-Demand Refresh, Unified Settings & In-App Updates**: Caches the latest usage snapshot for instant reopen with background sync, scans `24h / 7d / 30d` windows on demand (isolating OpenCode SQLite reads in a dedicated worker, clock-hour binning for 24h, and auto-refreshing on reopen after 30s). A single Settings dialog centralizes Accounts, Other Accounts, Plugins, Model Prices, Preferences, Automation, and Release Notes history. Ships as both an NSIS installer and a standalone portable executable with built-in GitHub Releases update checking and downloads.

### Core Capabilities Adapted from T3 Code

- **OLED-Black Usage Dashboard**: Track cost and token trends across `24h / 7d / 30d / 90d`, filter by provider, inspect 4-segment breakdowns (`Cache Read / Cache Write / Input / Output`) and cache hit-rate metrics/curves, drill into per-day/per-hour and per-model breakdowns, switch models in-place, and view effective rate tables.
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

- **System Tray**: Left-click to toggle the live quota and pinned balance popover; right-click to open the main window or quit (launch-at-startup, start-to-tray, and update checks live under Settings).
- **Shortcuts**: `C` Cost / `T` Tokens / `A` Accounts, `Ctrl+Shift+1`–`4` switch time range, `R` refresh active view, `Esc` dismiss layers or hide to tray.

---

## More Previews

<p align="center">
  <img src="docs/assets/preview-accounts.png" alt="Multi-account live quotas and external channel balances" width="88%" />
</p>

<p align="center">
  <img src="docs/assets/preview-settings.png" alt="Unified Settings and signed Plugin Marketplace" width="88%" />
</p>

> All screenshots above are rendered with fictional demo data.

---

## Privacy & Security

- **Local-First, Official Channels Only**: All history logs are parsed locally. Prompts, conversation logs, emails, and API keys are never uploaded to any third-party backend. Codex, Antigravity, and Claude Code integrate via official CLIs (`codex app-server` / `agy usage --json`) and passive `statusLine` snapshots without client spoofing.
- **Minimal Official & Public Network Calls**: Outbound requests are limited to official provider quota channels, public pricing metadata from `models.dev`, a daily public FX rate lookup (`open.er-api.com` / `api.frankfurter.dev`), Ed25519-verified plugin registry index updates, and GitHub Releases update checks. External channel plugins only contact the official endpoints disclosed in the install confirmation dialog after you install and configure them; local-ledger plugins (such as OpenCSG) run completely offline. Automation is off by default and only runs isolated Codex weekly wakeups or credit redemptions when explicitly enabled.
- **OS-Level Credential Encryption & Isolation**: In-app logins, imported credentials, and external channel credentials are encrypted using Windows `safeStorage` under `%APPDATA%\t3-like-usageboard` (with external channel configs, secrets, and caches isolated from the four core providers). Reading `opencode.json` projects only model pricing fields and never reads or caches secrets.
- **Irreversible Action Guard**: Manual Codex reset credit redemption requires explicit confirmation (defaulting focus to Cancel) and cannot be undone once confirmed. Auto Reset is disabled by default and shows a 3-hour advance reminder card with one-click cancellation when enabled.

---

## FAQ

<details>
<summary><strong>How do I track balances for DeepSeek, Aliyun Cash Coupons, or OpenCSG?</strong></summary>

Open **Settings → Plugins → Marketplace** to install the signed plugin you need (the confirmation dialog shows its exact endpoint and required credentials), then configure accounts or enable auto-discovered environment variables (such as `DEEPSEEK_API_KEY`) under **Settings → Other Accounts**. Balances and vouchers appear in the **Accounts** tab and can be individually pinned to the tray popover.
</details>

<details>
<summary><strong>Why do some models show as unpriced?</strong></summary>

Models behind unknown or private relay prefixes are intentionally marked unpriced instead of guessing rates. You can pick an official preset or set custom rates under Settings → Model Prices.
</details>

<details>
<summary><strong>Why does Antigravity ask for the <code>agy</code> CLI?</strong></summary>

Antigravity quota checks and token renewals are handled through the official `agy` CLI (`agy usage --json`). Installing the official [Antigravity CLI](https://antigravity.google/product/antigravity-cli) allows UsageBoard to refresh quotas inside an isolated temporary directory without modifying your existing setup; inactive accounts are probed serially on manual refresh only.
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
- Signed plugin rule registry: [T3-like-UsageBoard-Channels](https://github.com/Henry-916/T3-like-UsageBoard-Channels).
- See [LICENSE](LICENSE) and [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) (including the OFL-1.1 notice for bundled Source Han Serif SC).
