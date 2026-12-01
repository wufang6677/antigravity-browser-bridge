# Antigravity Browser Bridge

**零第三方依赖的 Chrome MV3 扩展 + MCP 服务端**，让 AI Agent（Antigravity、Claude、Cursor、Codex 等）直接操作你**本地已登录的真实 Chrome 浏览器**，具备丝滑的视觉反馈与完整的标签页生命周期管理。

[English](README.md)

---

## ✨ 核心特性

- **纯标准库零依赖**：`server/` 完全基于 Python 3 标准库编写，无需 `npm install`，无需下载 Playwright 浏览器内核。
- **复用真实登录态**：直接操作你日常使用的 Chrome 会话，免重复登录，无无头浏览器风控问题。
- **双模式高速填表**：
  - **极速直写模式（默认）**：直接赋值并触发 `input`/`change` 响应式事件，自动收起 Element UI 日期弹窗，几秒填完一整张后台表单。
  - **模拟人工输入模式（`simulate: true`）**：弹簧光标点击聚焦 + CDP `Input.insertText` 真实输入，兼容各类富文本与复杂组件。
- **Codex 级视觉与交互反馈**：
  - **60fps 阻尼弹簧物理光标**：带蓝色光晕、速度倾角偏转与点击波纹。
  - **Shadow DOM 防闪烁边框**：配合 `MutationObserver` 保护，避免前端框架重绘冲掉边框。
  - **Favicon 动态状态角标**：标签页小图标右下角实时显示状态（蓝点运行中 / 绿点已交付 / 黄点待人工接管），切入标签页自动还原。
- **干净的标签页与调试器生命周期**：
  - AI 打开的标签页自动归入蓝色 `"Antigravity"` 标签组，后台标签页自动静音（激活时自动恢复）。
  - 单 Tab 串行锁 + 任务级长连接附着，避免顶部调试条反复闪烁。
  - 支持 `browser_end_turn`（`tabs.endTurn`）一键关闭未标记交付的临时标签页并退出调试。
  - `mcp_server.py` 支持按需自动拉起后台 `bridge_server.py`，扩展断连采用指数退避重连。

---

## 🚀 三步快速上手

### 1. 加载 Chrome 扩展
1. 打开 Chrome 访问 `chrome://extensions/`。
2. 开启右上角 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选择本仓库下的 `extension/` 目录。
4. 复制扩展卡片上的 **ID**（例如 `njbbekbmominceemgdjjlgehfidmfcmi`）。

### 2. 运行一键安装脚本

**macOS / Linux：**
```bash
chmod +x scripts/install.sh
./scripts/install.sh <你的扩展ID>
```

**Windows（PowerShell）：**
```powershell
powershell -ExecutionPolicy Bypass -File scripts/install.ps1 <你的扩展ID>
```

脚本会自动注册 Chrome Native Messaging Host、生成随机本地安全 Token，并在终端输出可直接复制使用的 `mcpServers` 配置。

### 3. 配置到 AI 客户端
将终端输出的 JSON 片段填入你的 MCP 客户端配置（Antigravity / Claude Desktop / Cursor / Codex 等）即可开始使用。

---

## 📁 目录结构

```text
antigravity-browser-bridge/
├── extension/                  # Chrome MV3 扩展源码
├── server/                     # 纯 Python 标准库 Bridge + MCP 服务端
├── scripts/install.sh          # macOS / Linux 一键安装脚本
├── skills/                     # Agent 使用技能说明（SKILL.md）
├── README.md                   # 英文文档
├── README_zh.md                # 中文文档
└── LICENSE                     # MIT 开源协议
```

---

## 📄 开源协议

[MIT License](LICENSE)
