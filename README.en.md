# Camouflage (Magpie Camouflage)

[![GitHub](https://img.shields.io/badge/GitHub-zrtzrt%2Fmagpie--camouflage-blue?logo=github)](https://github.com/zrtzrt/magpie-camouflage)
[![npm](https://img.shields.io/npm/v/magpie-camouflage?color=red&logo=npm)](https://www.npmjs.com/package/magpie-camouflage)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](https://opensource.org/licenses/MIT)

A decoupled **Prompt Camouflage & Feature Shielding Middleware and UI Panel (Page & Gateway Middleware)** designed specifically for [Magpie](https://github.com/yetone/magpie).

Automatically appends required camouflage prompts when routing to configured providers, and scrubs proprietary client prompt signatures when requests originate from configured local clients.

<p align="center">
  <img src="docs/images/screenshot.png" alt="Magpie Camouflage Preview" width="720" />
</p>

---

## ⚠️ Important Disclaimer & Risk Notice

> [!CAUTION]
> **This plugin ONLY modifies prompt text (System Prompts, Messages) at the Application Layer.**
>
> **Please be aware: Model providers still have numerous lower-level network and behavioral fingerprinting methods to identify non-official client requests, including but not limited to:**
> 1. **TLS / Transport Layer Fingerprints (JA3 / JA4 / ClientHello)**: Official clients (built on specific Electron, Chromium, Node, or Go BoringSSL builds) exhibit immutable cipher suite orders, TLS extensions, ALPN sequences, and curves that proxy middlewares cannot replicate.
> 2. **HTTP/2 Protocol Stack Signatures**: SETTINGS frame ordering, WINDOW_UPDATE mechanics, and HPACK header compression tables determined directly by the client's network stack.
> 3. **HTTP Header Ordering and Casing**: Differences in client header ordering, missing proprietary authentication headers, or contradictions between header claims and underlying TLS handshakes.
> 4. **Behavioral & Interaction Fingerprints**: Token streaming consumption intervals, heartbeat latencies, and predictable tool-calling structures.
>
> **Using this plugin does NOT guarantee exemption from provider rate limits, account risk control, or bans. All consequences resulting from usage are assumed entirely by the user at their own risk. This project is intended solely for research and personal technical exploration. Please respect each model provider's Terms of Service.**

---

## 🌟 Key Features

* **Decoupled Architecture**:
  * **Provider Rules**: Automatically prepend tailored instructions, role prompts, and formatting constraints to requests destined for specific providers.
  * **Client Rules**: Automatically filter out or replace identifying system prompt tokens from specified local clients (e.g., DeepSeek Harness, Antigravity).
* **Native Magpie Styling**:
  * Seamless light/dark theme adaptation via official design tokens;
  * Full i18n support (English, Simplified Chinese, Traditional Chinese, Japanese);
  * Only displays locally detected, active agents.
* **One-Click Real Session Extraction**:
  * Load actual session transcripts from local agents;
  * Highlight any text slice with your mouse to instantly create filtering rules.
* **Real-time Interception History**:
  * Inspect side-by-side Before/After diffs of modified system prompts;
  * View true upstream provider routes and rule hit statistics;
  * Set plugin option `logBodies: false` to disable body retention: only a metadata `[CAMOUFLAGE_RECORD]` line is written (`bodiesOmitted: true`, `bodyParts` 0/0), with no `[CAMOUFLAGE_BODY]` chunks; time, model, provider, status and matched rules are still recorded.
  * History records are logged at **info** level (`middleware magpie-camouflage [info]: [CAMOUFLAGE_RECORD]:...`); only real failures use `[error]`, so normal traffic no longer masquerades as errors.

---

## 📦 Installation

### Method 1: Magpie Plugin Marketplace (Recommended)
Search for `camouflage` or `伪装` in Magpie under **Plugins -> Discover**, and click Install.

### Method 2: Via GitHub
Run in your terminal:
```bash
magpie plugin add github:zrtzrt/magpie-camouflage
```

### Method 3: Via npm
Run in your terminal:
```bash
magpie plugin add magpie-camouflage
```

---

## 🔐 Local Data & Privacy

Provider/account/session data shown in the panel is generated **locally** and is never published with the npm package:

- `page/real-*.js` in the published package are empty placeholders; real accounts are masked before writing (`ab***@example.com`, `138****8000`, `张***`).
- The package includes built-in reference session templates (`page/builtin-sessions.js`, free of PII); real local sessions in `REAL_SESSIONS` take precedence and override them, while built-in templates serve as a fallback when no local sessions exist. The package also ships `page/builtin-sessions.js` with built-in reference session templates, so the Client/Provider → Extract Content dropdown still works when local `REAL_SESSIONS` is empty; real local sessions always take precedence.
- Opening the camouflage page makes Magpie's page host (`main: host.cjs`) start and supervise `daemon.mjs` automatically. On startup the daemon loads out-of-package persisted history, scans all candidate log files (including `*.log`) to **backfill** existing `[CAMOUFLAGE_RECORD]` entries (falling back to `usage.jsonl` when no log records exist), then keeps syncing new entries every 1.5s — no manual command is needed. `node scripts/sync-once.mjs` remains only as an optional diagnostic/manual one-shot (also run by `postinstall` for npm/bun installs; `magpie plugin add` uses `--ignore-scripts`, but no manual run is required because opening the page backfills automatically). Set `MAGPIE_CAMOUFLAGE_DAEMON_DISABLE=1` to disable the daemon.
- **Out-of-package persistence**: History is persisted in `<dataDir>/history.json` outside the plugin package (`MAGPIE_CAMOUFLAGE_DATA_DIR` first, otherwise `<configDir>/camouflage`, defaulting to `~/.config/magpie/camouflage/history.json`), while `page/history-data.js` is only a rendered cache for the UI. Updating or reinstalling the plugin preserves history; to clear all persisted history, run `rm -rf ~/.config/magpie/camouflage` (or your `MAGPIE_CAMOUFLAGE_DATA_DIR`).
- The middleware (`index.js`) runs inside Magpie's sandbox without `fs`/`process`, and may not import `node:` built-ins, so generation happens outside the middleware.

### 📍 Automatic Magpie Path Detection (Including Containers)

History entries come primarily from `[CAMOUFLAGE_RECORD]` lines across all Magpie log candidates (`app.log` and `*.log` in candidate log directories); when no new log records are found in a round, `usage.jsonl` is used as a metadata-only fallback (`source="usage"`). `daemon.mjs` and `scripts/sync-once.mjs` resolve paths in this order:

1. **Environment overrides (highest priority)**: `MAGPIE_CAMOUFLAGE_DATA_DIR` (out-of-package history dir), `MAGPIE_LOG_PATH` (full path to `app.log`), `MAGPIE_CONFIG_DIR`, `MAGPIE_CACHE_DIR`; `MAGPIE_BIN` can point to the magpie executable.
2. **Magpie CLI**: `magpie log --path` for the log path, and the `files:` / `cache:` lines of `magpie data` for the config and cache folders.
3. **Magpie appdir fallback**: config is `$XDG_CONFIG_HOME/magpie` (absolute only) else `~/.config/magpie`; cache is `$XDG_CACHE_HOME/magpie` (absolute only) else `~/.cache/magpie`. Log scanning covers `<configDir>/logs/*.log`, `$XDG_STATE_HOME/magpie/*.log`, `~/Library/Logs/magpie/*.log`, `~/.local/state/magpie/*.log`, and `%LOCALAPPDATA%\magpie\logs` on Windows.

Container/non-macOS notes: the image may not have `$HOME/Library/Logs/magpie`, and a manually created `app.log` may be empty. All candidate logs and `*.log` files are scanned automatically, with `usage.jsonl` fallback when no body logs exist. You can also run `magpie log --path` inside the container and set `MAGPIE_BIN=/path/to/magpie` or `MAGPIE_LOG_PATH=/path/to/app.log`. Optional diagnostic: `node scripts/sync-once.mjs` prints the resolved paths and performs a manual one-shot backfill, for example:

```text
[magpie-camouflage] data: /root/.config/magpie/camouflage (history.json entries=12)
[magpie-camouflage] log: /data/magpie/app.log (exists=yes, records=12)
[magpie-camouflage] usage fallback: 0 entries
```

---

## 📄 License

This project is licensed under the [MIT License](LICENSE).
