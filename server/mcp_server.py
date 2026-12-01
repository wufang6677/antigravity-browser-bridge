#!/usr/bin/env python3
"""Minimal MCP stdio server exposing Antigravity Browser Bridge tools."""

from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any


TOOL_DEFINITIONS = [
    {
        "name": "browser_status",
        "description": "检查 Chrome Browser Bridge 是否可用。执行 Chrome 网页操作前可先调用；此工具用于真实浏览器自动化，不使用 ego-browser。",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        "method": "system.ping",
    },
    {
        "name": "browser_tabs_list",
        "description": "列出当前 Chrome 标签页。需要查看、打开、点击、填写或提交网页时，优先使用本 Chrome Browser Bridge 工具，不使用 ego-browser。",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        "method": "tabs.list",
    },
    {
        "name": "browser_open",
        "description": "在真实 Chrome 中打开网页并等待页面加载，返回 tabId。后续用 browser_page_read、browser_click、browser_fill、browser_press 操作页面。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "url": {"type": "string"},
                "active": {"type": "boolean"},
                "keep": {"type": "boolean"},
            },
            "required": ["url"],
        },
        "method": "tabs.create",
    },
    {
        "name": "browser_navigate",
        "description": "在真实 Chrome 标签页中导航网页并等待加载完成。",
        "inputSchema": {
            "type": "object",
            "properties": {"tabId": {"type": "integer"}, "url": {"type": "string"}},
            "required": ["tabId", "url"],
        },
        "method": "tabs.goto",
    },
    {
        "name": "browser_page_read",
        "description": "读取页面标题、URL 和正文文本。",
        "inputSchema": {
            "type": "object",
            "properties": {"tabId": {"type": "integer"}},
            "required": ["tabId"],
        },
        "method": "page.read",
    },
    {
        "name": "browser_read_page",
        "description": "读取页面标题、URL 和正文文本（兼容别名）。",
        "inputSchema": {
            "type": "object",
            "properties": {"tabId": {"type": "integer"}},
            "required": ["tabId"],
        },
        "method": "page.read",
    },
    {
        "name": "browser_ax_state",
        "description": "读取带 elementIndex 的 AXState。",
        "inputSchema": {
            "type": "object",
            "properties": {"tabId": {"type": "integer"}},
            "required": ["tabId"],
        },
        "method": "page.axState",
    },
    {
        "name": "browser_click",
        "description": "按 selector、AX elementIndex 或坐标点击。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "tabId": {"type": "integer"},
                "selector": {"type": "string"},
                "elementIndex": {"type": "integer"},
                "x": {"type": "number"},
                "y": {"type": "number"},
            },
            "required": ["tabId"],
        },
        "method": "page.click",
    },
    {
        "name": "browser_fill",
        "description": "在真实 Chrome 页面填写输入框。用于表单录入；密码、验证码、token 等敏感字段需要用户确认。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "tabId": {"type": "integer"},
                "selector": {"type": "string"},
                "elementIndex": {"type": "integer"},
                "value": {"type": "string"},
                "sensitive": {"type": "boolean"},
                "simulate": {"type": "boolean"},
            },
            "required": ["tabId", "value"],
        },
        "method": "page.fill",
    },
    {
        "name": "browser_press",
        "description": "按键或插入文本。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "tabId": {"type": "integer"},
                "key": {"type": "string"},
                "text": {"type": "string"},
            },
            "required": ["tabId"],
        },
        "method": "page.press",
    },
    {
        "name": "browser_screenshot",
        "description": "截取当前标签页可见区域。",
        "inputSchema": {
            "type": "object",
            "properties": {"tabId": {"type": "integer"}},
            "required": ["tabId"],
        },
        "method": "page.screenshot",
    },
    {
        "name": "browser_mark_deliverable",
        "description": "把标签页标记为用户可查看的交付页。",
        "inputSchema": {
            "type": "object",
            "properties": {"tabId": {"type": "integer"}},
            "required": ["tabId"],
        },
        "method": "tabs.markDeliverable",
    },
    {
        "name": "browser_mark_handoff",
        "description": "把标签页标记为等待用户接管的页面。",
        "inputSchema": {
            "type": "object",
            "properties": {"tabId": {"type": "integer"}},
            "required": ["tabId"],
        },
        "method": "tabs.markHandoff",
    },
    {
        "name": "browser_close",
        "description": "关闭由 agent 打开的标签页，并自动退出该标签页的调试器。",
        "inputSchema": {
            "type": "object",
            "properties": {"tabId": {"type": "integer"}},
            "required": ["tabId"],
        },
        "method": "tabs.close",
    },
    {
        "name": "browser_upload",
        "description": "向页面上的文件上传控件(<input type='file'>)上传本地文件。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "tabId": {"type": "integer"},
                "selector": {"type": "string"},
                "file": {"type": "string"},
                "files": {"type": "array", "items": {"type": "string"}},
            },
            "required": ["tabId"],
        },
        "method": "page.upload",
    },
    {
        "name": "browser_end_turn",
        "description": "任务结束时统一清理：关闭未标记交付的 agent 临时标签页，并退出所有调试器。",
        "inputSchema": {
            "type": "object",
            "properties": {},
        },
        "method": "tabs.endTurn",
    },
]

METHOD_BY_TOOL = {tool["name"]: tool["method"] for tool in TOOL_DEFINITIONS}


def write_message(message: dict[str, Any]) -> None:
    sys.stdout.buffer.write(json.dumps(message, ensure_ascii=False).encode("utf-8") + b"\n")
    sys.stdout.buffer.flush()


def read_message() -> dict[str, Any] | None:
    line = sys.stdin.buffer.readline()
    if not line:
        return None
    if line.lower().startswith(b"content-length:"):
        headers: dict[str, str] = {}
        while line not in (b"\r\n", b"\n"):
            name, _, value = line.decode("ascii").partition(":")
            headers[name.strip().lower()] = value.strip()
            line = sys.stdin.buffer.readline()
        length = int(headers.get("content-length", "0"))
        return json.loads(sys.stdin.buffer.read(length).decode("utf-8"))
    return json.loads(line.decode("utf-8"))


def _post_rpc(base_url: str, token: str, body: bytes) -> dict[str, Any]:
    request = urllib.request.Request(
        f"{base_url}/rpc",
        data=body,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {token}",
        },
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=40) as response:
        return json.loads(response.read().decode("utf-8"))


def ensure_bridge_server(base_url: str, token_file: str) -> bool:
    """当本地桥接服务未监听时，在后台按需拉起 bridge_server.py --mode server。"""
    parsed = urllib.parse.urlparse(base_url)
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or 8765
    if host not in ("127.0.0.1", "localhost"):
        return False

    runtime_dir = Path(__file__).resolve().parent
    bridge_script = runtime_dir / "bridge_server.py"
    if not bridge_script.exists():
        return False

    resolved_token_file = Path(token_file) if token_file else (runtime_dir / "token")
    if sys.platform == "win32":
        local_app_data = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        log_dir = Path(local_app_data) / "AntigravityBrowserBridge" / "logs"
    elif sys.platform == "darwin":
        log_dir = Path.home() / "Library" / "Logs" / "AntigravityBrowserBridge"
    else:
        log_dir = Path.home() / ".local" / "state" / "antigravity-browser-bridge"
    log_dir.mkdir(parents=True, exist_ok=True)
    log_file = log_dir / "bridge.log"

    cmd = [
        sys.executable,
        str(bridge_script),
        "--mode",
        "server",
        "--host",
        host,
        "--port",
        str(port),
        "--token-file",
        str(resolved_token_file),
    ]
    popen_kwargs: dict[str, Any] = {
        "stdin": subprocess.DEVNULL,
        "stdout": None,
        "stderr": None,
        "close_fds": True,
    }
    if sys.platform == "win32":
        popen_kwargs["creationflags"] = (
            getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x200)
            | getattr(subprocess, "DETACHED_PROCESS", 0x8)
        )
    else:
        popen_kwargs["start_new_session"] = True

    with open(log_file, "ab") as log_fp:
        popen_kwargs["stdout"] = log_fp
        popen_kwargs["stderr"] = log_fp
        subprocess.Popen(cmd, **popen_kwargs)

    deadline = time.monotonic() + 3.0
    while time.monotonic() < deadline:
        try:
            with socket.create_connection((host, port), timeout=0.2):
                return True
        except OSError:
            time.sleep(0.1)
    return False


def call_bridge(method: str, params: dict[str, Any]) -> dict[str, Any]:
    base_url = os.environ.get("ANTIGRAVITY_BRIDGE_URL", "http://127.0.0.1:8765").rstrip("/")
    token = os.environ.get("ANTIGRAVITY_BRIDGE_TOKEN", "")
    token_file = os.environ.get("ANTIGRAVITY_BRIDGE_TOKEN_FILE", "")
    if not token and token_file:
        token = Path(token_file).read_text(encoding="utf-8").strip()
    body = json.dumps({
        "jsonrpc": "2.0",
        "id": 1,
        "method": method,
        "params": params,
    }, ensure_ascii=False).encode("utf-8")
    try:
        return _post_rpc(base_url, token, body)
    except (urllib.error.URLError, ConnectionRefusedError) as exc:
        if ensure_bridge_server(base_url, token_file):
            try:
                return _post_rpc(base_url, token, body)
            except Exception as retry_exc:
                exc = retry_exc
        return {
            "jsonrpc": "2.0",
            "id": None,
            "error": {"code": "BRIDGE_CALL_FAILED", "message": str(exc)},
        }
    except Exception as exc:
        return {
            "jsonrpc": "2.0",
            "id": None,
            "error": {"code": "BRIDGE_CALL_FAILED", "message": str(exc)},
        }


def main() -> None:
    while True:
        message = read_message()
        if message is None:
            break

        method = message.get("method")
        request_id = message.get("id")
        if request_id is None:
            continue

        if method == "initialize":
            write_message({
                "jsonrpc": "2.0",
                "id": request_id,
                "result": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "antigravity-browser-bridge", "version": "0.1.0"},
                    "instructions": (
                        "这是真实 Chrome 浏览器自动化桥接。凡是要打开网页、读取页面、点击、填写表单、"
                        "按键或提交网页表单，优先使用 browser_* 工具；不要改用 ego-browser。"
                    ),
                },
            })
            continue

        if method == "ping":
            write_message({"jsonrpc": "2.0", "id": request_id, "result": {}})
            continue

        if method == "tools/list":
            write_message({
                "jsonrpc": "2.0",
                "id": request_id,
                "result": {
                    "tools": [
                        {
                            "name": tool["name"],
                            "description": tool["description"],
                            "inputSchema": tool["inputSchema"],
                        }
                        for tool in TOOL_DEFINITIONS
                    ]
                },
            })
            continue

        if method == "tools/call":
            params = message.get("params") or {}
            tool_name = params.get("name")
            arguments = params.get("arguments") or {}
            bridge_method = METHOD_BY_TOOL.get(tool_name)
            if not bridge_method:
                write_message({
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "error": {"code": "UNKNOWN_TOOL", "message": f"Unknown tool: {tool_name}"},
                })
                continue

            response = call_bridge(bridge_method, arguments)
            if response.get("error"):
                write_message({
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "result": {
                        "isError": True,
                        "content": [{"type": "text", "text": json.dumps(response["error"], ensure_ascii=False, indent=2)}],
                    },
                })
            else:
                write_message({
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "result": {
                        "content": [{"type": "text", "text": json.dumps(response.get("result"), ensure_ascii=False, indent=2)}],
                    },
                })
            continue

        write_message({
            "jsonrpc": "2.0",
            "id": request_id,
            "error": {"code": -32601, "message": f"Unsupported MCP method: {method}"},
        })


if __name__ == "__main__":
    main()
