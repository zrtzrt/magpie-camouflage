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
  * View true upstream provider routes and rule hit statistics.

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
- Opening the camouflage page makes Magpie's page host (`main: host.cjs`) start and supervise `daemon.mjs` automatically. On startup the daemon scans `~/Library/Logs/magpie/app.log` and **backfills** existing `[CAMOUFLAGE_RECORD]` entries into the history panel, then keeps syncing new entries every 1.5s — no manual command is needed. `node scripts/sync-once.mjs` remains only as an optional diagnostic/manual one-shot (also run by `postinstall` for npm/bun installs; `magpie plugin add` uses `--ignore-scripts`, but no manual run is required because opening the page backfills automatically). Set `MAGPIE_CAMOUFLAGE_DAEMON_DISABLE=1` to disable the daemon.
- The middleware (`index.js`) runs inside Magpie's sandbox without `fs`/`process`, and may not import `node:` built-ins, so generation happens outside the middleware.

### 📍 Automatic Magpie Path Detection (Including Containers)

History content comes only from `[CAMOUFLAGE_RECORD]` lines in Magpie's `app.log` (`usage.jsonl` contains request metadata only and cannot replace it). `daemon.mjs` and `scripts/sync-once.mjs` resolve paths in this order:

1. **Environment overrides (highest priority)**: `MAGPIE_LOG_PATH` (full path to `app.log`), `MAGPIE_CONFIG_DIR`, `MAGPIE_CACHE_DIR`; `MAGPIE_BIN` can point to the magpie executable.
2. **Magpie CLI**: `magpie log --path` for the log path, and the `files:` / `cache:` lines of `magpie data` for the config and cache folders.
3. **Magpie appdir fallback**: config is `$XDG_CONFIG_HOME/magpie` (absolute only) else `~/.config/magpie`; cache is `$XDG_CACHE_HOME/magpie` (absolute only) else `~/.cache/magpie`. Logs are `~/Library/Logs/magpie` on macOS, `$XDG_STATE_HOME/magpie` (absolute only) else `~/.local/state/magpie` on Linux, and `%LOCALAPPDATA%\magpie\logs` on Windows.

Container/non-macOS notes: the image may not have `$HOME/Library/Logs/magpie`, and a manually created `app.log` may be empty. Run `magpie log --path` inside the container to confirm the real path; if Magpie is not on PATH, set `MAGPIE_BIN=/path/to/magpie` or `MAGPIE_LOG_PATH=/path/to/app.log` directly. When no override or CLI is available, candidates that actually contain `[CAMOUFLAGE_RECORD]` are preferred over files that merely exist. Optional diagnostic: `node scripts/sync-once.mjs` prints the resolved result and performs a manual one-shot backfill, for example:

```text
[magpie-camouflage] app.log: /data/magpie/app.log (exists=yes, records=12)
```

---

## 📄 License

This project is licensed under the [MIT License](LICENSE).
