# Antigravity Browser Bridge

**Zero-dependency Chrome MV3 Extension + MCP Server** that lets AI agents (Antigravity, Claude, Cursor, Codex, etc.) operate your **real, logged-in Chrome browser** with smooth visual feedback and clean tab lifecycle management.

[中文文档](README_zh.md)

![Antigravity Browser Bridge Demo](docs/demo.gif)

---

## 🤖 For AI Agents (Auto-Setup Guide)

If a user gives you this repository URL and asks you to install/configure it:
1. **Clone & Check**: Run `git clone https://github.com/wufang6677/antigravity-browser-bridge.git` into a local directory and verify `python3 --version` (or `python --version` on Windows) is Python 3.8+.
2. **Run Installer**: Because `extension/manifest.json` pins a fixed public `"key"`, the unpacked Extension ID is always **`nbliocimhbgaablnppajhcfllncfalpa`**. Run `./scripts/install.sh` (macOS/Linux) or `powershell -ExecutionPolicy Bypass -File scripts/install.ps1` (Windows) directly — no need to ask the user for the Extension ID.
3. **Configure MCP**: Read the `mcpServers` JSON printed by the installer and write it into the user's active AI client MCP config (e.g. `~/.gemini/antigravity/mcp_config.json`, Claude Desktop, Cursor, or Codex), and optionally copy `skills/antigravity-browser-bridge/SKILL.md`.
4. **Prompt User for One Manual Click**: Chrome blocks silent installation of unpacked extensions. Ask the user to open `chrome://extensions/`, enable **Developer mode**, click **Load unpacked**, and select `<repo>/extension`. Once loaded, verify connectivity immediately with `browser_status`.

---

## ✨ Key Features

- **Zero Third-Party Dependencies**: `server/` is written in pure Python 3 standard library (`http.server`, `socket`, `struct`). No `npm install`, no Playwright browser binary downloads.
- **Reuse Your Real Chrome Session**: Operates directly on your existing logged-in Chrome profile — no repeated logins, no headless bot-detection triggers.
- **Dual-Mode Form Filling**:
  - **Fast Direct-Write** (`value` setter + `input`/`change` dispatch + Element UI date-picker auto-close) for rapid multi-field forms.
  - **Simulated Human Input** (`simulate: true` via cursor click + CDP `Input.insertText`) for rich-text editors and custom widgets.
- **Polished Visual Feedback**:
  - **60fps Damped Spring Physics Cursor** with glow and click ripple animations.
  - **Shadow DOM Viewport Frame** protected by `MutationObserver` (never flickers or gets wiped by SPA re-renders).
  - **Dynamic Favicon Status Badges** (Blue = active, Green = deliverable, Yellow = handoff; auto-restores when you switch to the tab).
- **Clean Tab & Debugger Lifecycle**:
  - Auto-groups AI tabs into a blue `"Antigravity"` tab group.
  - Auto-mutes background AI tabs and unmutes when you activate them.
  - Single-tab serial debugger lock + `tabs.endTurn` to auto-close temporary tabs and detach the debugger cleanly when done.
  - On-demand auto-spawn of `bridge_server.py` from `mcp_server.py` + exponential-backoff Native Messaging reconnect.

---

## 🏗️ Architecture

```text
AI Agent (Antigravity / Claude / Cursor / Codex)
   │  MCP stdio (JSON-RPC)
   ▼
server/mcp_server.py  ──(auto-spawns if offline)──► server/bridge_server.py (127.0.0.1:8765 / 8766)
                                                          │  Chrome Native Messaging
                                                          ▼
                                             extension/background.js (MV3 Service Worker)
                                                ├─ chrome.scripting  (DOM / axState / fast fill)
                                                ├─ chrome.debugger   (CDP click / simulate fill / upload)
                                                └─ agent-overlay.js  (Shadow DOM + Spring Cursor + Favicon Badge)
```

---

## 🚀 Quick Start (3 Steps)

### 1. Load the Chrome Extension
1. Open `chrome://extensions/` in Chrome.
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select the `extension/` folder in this repository.
4. Thanks to the pinned `"key"` in `extension/manifest.json`, the Extension ID is fixed to **`nbliocimhbgaablnppajhcfllncfalpa`** automatically.

### 2. Run the Installer

**macOS / Linux:**
```bash
chmod +x scripts/install.sh
./scripts/install.sh
```

**Windows (PowerShell):**
```powershell
powershell -ExecutionPolicy Bypass -File scripts/install.ps1
```

> If you customized `manifest.json` and got a different Extension ID, pass it as the first argument (e.g. `./scripts/install.sh <YOUR_EXTENSION_ID>`).

This registers the Chrome Native Messaging Host, generates a secure local Bearer token, and prints the ready-to-use `mcpServers` JSON snippet.

### 3. Add to Your MCP Client
Paste the printed JSON into your MCP client config (Antigravity, Claude Desktop, Cursor, etc.) and restart or reload MCP servers.

---

## 🛠️ Available MCP Tools

| Tool | Description |
| :--- | :--- |
| `browser_status` | Ping the extension and check Native Host connectivity |
| `browser_tabs_list` | List open tabs with IDs, URLs, titles, and group IDs |
| `browser_open` | Open a new tab (auto-grouped & auto-muted if background) |
| `browser_navigate` | Navigate an existing tab to a URL |
| `browser_page_read` | Extract page title, URL, and visible text |
| `browser_ax_state` | Extract visible interactive elements (prioritizing active dialogs/popups) with `@(x,y)` coordinates |
| `browser_click` | Click by `elementIndex`, `selector`, or `(x, y)` with 60fps spring cursor animation |
| `browser_fill` | Fill inputs (`simulate: true` for real key/mouse input; fast direct-write by default) |
| `browser_press` | Press keys (`Enter`, `Tab`, `Escape`, `Backspace`, `Space`) or insert text |
| `browser_upload` | Upload local files into `<input type="file">` via CDP `DOM.setFileInputFiles` |
| `browser_screenshot` | Capture visible tab screenshot |
| `browser_mark_deliverable` | Mark tab as deliverable (Green Favicon badge, preserved after `browser_end_turn`) |
| `browser_mark_handoff` | Mark tab for user handoff (Yellow Favicon badge, preserved after `browser_end_turn`) |
| `browser_close` | Close an agent-owned tab and detach debugger |
| `browser_end_turn` | Clean up turn: close unmarked temporary agent tabs and detach all debuggers |

---

## 📄 License

[MIT](LICENSE)
