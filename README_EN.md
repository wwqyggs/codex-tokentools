# Codex TokenTools (`codex-tokentools`)

**Zero-intrusion Linux telemetry HUD, usage dashboard, multi-bucket quota forecaster, and API reference pricing panel for Codex Desktop.**

[简体中文](./README.md) | **English**

> **Zero-intrusion by design**: Mounts an isolated Shadow DOM UI inside a dedicated CDP `Isolated World` over `127.0.0.1`, tailing `~/.codex/` logs incrementally by byte offset in strictly read-only mode. **Never modifies `/usr/lib/chatgpt/resources/app.asar` or any official binary**, requires no `sudo` and no `npm install`, and live-cleans its UI when stopped or uninstalled.

---

## Key Features

- **Responsive Composer Bottom HUD (enabled by default)**
  - **Context Occupancy vs. Last-Step Breakdown**: Shows live `used / context_window (%)` and cache hit ratio; hover popover separates current window occupancy from last-request token breakdown, respects `last_usage_includes_reasoning` (`true` / `false` / unknown), and merges multi-file rollout segments per conversation.
  - **Request Throughput and Activity**. Shows output tokens divided by elapsed time for the latest completed model request; when that step has no timing, the last measured value is kept and labelled `Previous`, and `—` appears only when no recent step is measurable. SQLite output events indicate streaming activity, and first-response latency is estimated from local events.
  - **Remaining Quota**. Shows the actual window durations, such as `5h Remaining` and `7d Remaining`, and tracks resets in the client.
- **Three-Layer Never-Lost Access**
  - **Dynamic left-rail `TT` button**, **`Alt+Shift+T` hotkey** (with modal focus trap and focus restoration), and **same-origin local web fallback** (`http://127.0.0.1:19231` or `http://localhost:19231`).
- **4-Tab Embedded Panel**
  - **Overview**: Natural week (`Monday 00:00` to now), rolling `7d`, `Today`, `5h`, `30d`, and `All` views; separates model steps from user turns; 3-segment daily bar chart (Cached Input / Fresh Input / Output, including today); explicit disclosure of unpriced models and file-cap coverage.
  - **Quota & Local-Usage Forecast**: Isolates buckets by `(account, limitId, planType, resetsAt)`, renders discontinuous peak-preserving 48h curves across resets and gaps, gates forecasts at `>= 8 steps & Δ >= 5%`, uses sample-to-sample timestamps for burn slope, and provides coalesced `codex app-server` live refresh (`fresh / cached / failed`).
  - **Pricing** displays read-only Standard base text prices in USD per million tokens from the [OpenAI API pricing pages](https://developers.openai.com/api/docs/pricing).
  - **Settings & Diagnostics**: Single-page settings plus live diagnostics for daemon lifecycle mode, 3-stage CDP mount state, and SQLite driver health.

---

## Requirements & Compatibility

- **OS**: Single-user Linux desktop (verified on Ubuntu x86_64; pure Node.js ESM with zero native addons, compatible with ARM64 Linux)
- **Codex Desktop**: Installed and signed in at least once
- **Node.js**: `>= 20.11.0` (`>= 22.5` recommended for built-in `WebSocket` and `node:sqlite`; Node 20.11+ uses built-in RFC 6455 fragmented WebSocket fallback and read-only `python3 sqlite3`)

---

## Install, Upgrade & Verify

```bash
git clone https://github.com/wwqyggs/codex-tokentools.git
cd codex-tokentools
sh ./install.sh
```

Atomic staging installer preserves `Exec=env ...` prefixes, proxy flags, uppercase/lowercase `NO_PROXY`/`no_proxy`, placeholders (`%U`), and `[Desktop Action]` entries, rolling back automatically on error.

v0.2.0 rebuilds quota history from logs with a confirmed account. If legacy history lacks account attribution, use the live refresh button in the Quota tab to collect a new sample.

Run the full syntax and regression suite anytime:

```bash
npm run check
npm run check:browser
```

The check auto-detects Chrome, Chromium or Firefox; set `CTT_TEST_BROWSER=/path/to/browser` to override.

Uninstall safely (`--keep-settings` preserves `~/.config/codex-tokentools`; unknown flags abort safely; post-install manual `.desktop` edits are preserved):

```bash
sh ./uninstall.sh
sh ./uninstall.sh --keep-settings
```

---

## Security & Scope Notes

- **Single-User Workstation Boundary**: Both CDP (`127.0.0.1:19229`) and HTTP/SSE (`127.0.0.1:19231`) bind strictly to `127.0.0.1`. Write endpoints enforce `Host`, `Origin`/`Referer`, and per-run 256-bit `X-CTT-Token` checks; CDP bridge calls are restricted to the `codex-tokentools` isolated world on `app://-/index.html`. Do not enable desktop debugging ports on untrusted multi-user shared servers.
- **Network Activity**: All telemetry parsing is 100% local and offline; clicking "Refresh Live Quota" invokes your local `codex app-server` binary on demand to read current rate-limit percentages.

---

## License

[MIT License](./LICENSE)
