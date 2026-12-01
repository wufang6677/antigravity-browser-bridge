#!/usr/bin/env python3
"""Local JSON-RPC bridge between Antigravity tools and the Chrome extension.

Chrome launches a fresh native-messaging process for every extension port.
The long-running HTTP service therefore forwards requests over a local Unix
socket to the native host process that currently owns the Chrome port.

Security model:
- binds to 127.0.0.1 only
- requires a shared bearer token
- exposes a small, explicit method whitelist
- native host clients are restricted to the bridge user and token
"""

from __future__ import annotations

import argparse
import json
import os
import secrets
import socket
import struct
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any


ALLOWED_METHODS = {
    "system.ping",
    "nativeHost.status",
    "tabs.list",
    "tabs.create",
    "tabs.goto",
    "tabs.close",
    "tabs.endTurn",
    "tabs.markDeliverable",
    "tabs.markHandoff",
    "page.read",
    "page.screenshot",
    "page.axState",
    "page.click",
    "page.fill",
    "page.press",
    "page.upload",
    "page.overlay.show",
    "page.overlay.hide",
    "cdp.attach",
    "cdp.detach",
}

_native_write_lock = threading.Lock()


def rpc_error(code: str, message: str, request_id: Any = None) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": request_id, "error": {"code": code, "message": message}}


def write_native_message(message: dict[str, Any]) -> None:
    summary = {
        "direction": "out",
        "id": message.get("id"),
        "method": message.get("method"),
        "error": (message.get("error") or {}).get("code"),
    }
    sys.stderr.write("[bridge] native " + json.dumps(summary, ensure_ascii=False) + "\n")
    sys.stderr.flush()
    encoded = json.dumps(message, ensure_ascii=False).encode("utf-8")
    with _native_write_lock:
        sys.stdout.buffer.write(struct.pack("=I", len(encoded)))
        sys.stdout.buffer.write(encoded)
        sys.stdout.buffer.flush()


def read_native_message() -> dict[str, Any] | None:
    raw_length = sys.stdin.buffer.read(4)
    if not raw_length:
        sys.stderr.write("[bridge] native stdin closed\n")
        sys.stderr.flush()
        return None
    length = struct.unpack("=I", raw_length)[0]
    raw = sys.stdin.buffer.read(length)
    if not raw:
        sys.stderr.write("[bridge] native payload empty\n")
        sys.stderr.flush()
        return None
    message = json.loads(raw.decode("utf-8"))
    summary = {
        "direction": "in",
        "id": message.get("id"),
        "method": message.get("method"),
        "error": (message.get("error") or {}).get("code"),
    }
    sys.stderr.write("[bridge] native " + json.dumps(summary, ensure_ascii=False) + "\n")
    sys.stderr.flush()
    return message


def recv_json(connection: socket.socket) -> dict[str, Any]:
    raw_length = b""
    while len(raw_length) < 4:
        chunk = connection.recv(4 - len(raw_length))
        if not chunk:
            raise ConnectionError("socket closed")
        raw_length += chunk
    length = struct.unpack("=I", raw_length)[0]
    raw = b""
    while len(raw) < length:
        chunk = connection.recv(min(65536, length - len(raw)))
        if not chunk:
            raise ConnectionError("socket closed")
        raw += chunk
    return json.loads(raw.decode("utf-8"))


def send_json(connection: socket.socket, message: dict[str, Any]) -> None:
    encoded = json.dumps(message, ensure_ascii=False).encode("utf-8")
    connection.sendall(struct.pack("=I", len(encoded)))
    connection.sendall(encoded)


def ipc_address() -> tuple[str, int]:
    host = os.environ.get("ANTIGRAVITY_BRIDGE_IPC_HOST", "127.0.0.1")
    port = int(os.environ.get("ANTIGRAVITY_BRIDGE_IPC_PORT", "8766"))
    return host, port


def default_token_path() -> Path:
    return Path(__file__).resolve().parent.parent / ".bridge_token"


class BridgeServer:
    def __init__(self, host: str, port: int, token: str) -> None:
        self.host = host
        self.port = port
        self.token = token
        self.ipc_host, self.ipc_port = ipc_address()
        self.lock = threading.Lock()
        self.connected = False
        self.native_connection: socket.socket | None = None
        self.pending: dict[str, Any] = {}
        self.ipc_server: socket.socket | None = None
        self.http_server: ThreadingHTTPServer | None = None

    def call(self, method: str, params: dict[str, Any], timeout: float = 20.0) -> dict[str, Any]:
        if method not in ALLOWED_METHODS:
            return rpc_error("METHOD_NOT_ALLOWED", f"Method is not in bridge whitelist: {method}")

        request_id = str(uuid.uuid4())
        payload = {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params}
        native_event = threading.Event()
        native_result: dict[str, Any] = {}

        def on_native_message(native_message: dict[str, Any]) -> None:
            nonlocal native_result
            if str(native_message.get("id")) == request_id:
                native_result = native_message
                native_event.set()

        with self.lock:
            self.pending[request_id] = on_native_message
        try:
            connection = None
            deadline = time.monotonic() + 2.0
            while time.monotonic() < deadline:
                with self.lock:
                    connection = self.native_connection
                if connection is not None:
                    break
                time.sleep(0.05)
            if connection is None:
                return rpc_error("NATIVE_HOST_UNAVAILABLE", "No Chrome native host is connected.", request_id)
            send_json(connection, {"type": "native_request", "token": self.token, "payload": payload})
            if not native_event.wait(timeout):
                return rpc_error("EXTENSION_TIMEOUT", "Extension did not respond within 20.0 seconds.", request_id)
            return native_result
        except Exception as exc:
            return rpc_error("IPC_ERROR", str(exc))
        finally:
            with self.lock:
                self.pending.pop(request_id, None)

    def handle_ipc(self, connection: socket.socket) -> None:
        with connection:
            try:
                message = recv_json(connection)
                if message.get("type") == "hello":
                    if message.get("token") != self.token:
                        send_json(connection, {"type": "error", "message": "unauthorized"})
                        return
                    with self.lock:
                        self.connected = True
                        self.native_connection = connection
                    send_json(connection, {"type": "hello_ok"})
                    self.handle_native_message({
                        "jsonrpc": "2.0",
                        "id": "native.ready",
                        "result": {"ok": True, "service": "antigravity-browser-bridge"},
                    })
                    while True:
                        try:
                            inbound = recv_json(connection)
                            if inbound.get("type") == "native_message":
                                self.handle_native_message(inbound.get("payload") or {})
                        except (ConnectionError, OSError):
                            break
                    with self.lock:
                        if self.native_connection is connection:
                            self.connected = False
                            self.native_connection = None
                    return

                if message.get("type") == "native_message" and message.get("token") == self.token:
                    self.handle_native_message(message.get("payload") or {})
                    send_json(connection, {"type": "native_message_ack", "ok": True})
                    return

                if message.get("type") == "native_request" and message.get("token") == self.token:
                    write_native_message(message["payload"])
                    return

                send_json(connection, {"type": "error", "message": "unauthorized"})
            except Exception as exc:
                try:
                    send_json(connection, {"type": "error", "message": str(exc)})
                except Exception:
                    pass

    def handle_native_message(self, message: dict[str, Any]) -> None:
        with self.lock:
            callback = self.pending.pop(str(message.get("id")), None)
        if callback:
            callback(message)

    def serve_ipc(self) -> None:
        server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        server.bind((self.ipc_host, self.ipc_port))
        server.listen(16)
        self.ipc_server = server
        while True:
            try:
                connection, _ = server.accept()
            except OSError:
                break
            threading.Thread(target=self.handle_ipc, args=(connection,), daemon=True).start()

    def handler(self) -> type[BaseHTTPRequestHandler]:
        bridge = self

        class Handler(BaseHTTPRequestHandler):
            server_version = "AntigravityBridge/0.2"

            def log_message(self, fmt: str, *args: Any) -> None:
                sys.stderr.write("[bridge] " + (fmt % args) + "\n")

            def _json(self, status: int, payload: dict[str, Any]) -> None:
                body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def _authorized(self) -> bool:
                return self.headers.get("Authorization", "") == f"Bearer {bridge.token}"

            def do_GET(self) -> None:
                if self.path == "/health":
                    with bridge.lock:
                        connected = bridge.connected
                        pending = len(bridge.pending)
                    self._json(200, {"ok": True, "nativeConnected": connected, "pending": pending})
                    return
                self._json(404, {"ok": False, "error": "NOT_FOUND"})

            def do_POST(self) -> None:
                if not self._authorized():
                    self._json(401, rpc_error("UNAUTHORIZED", "Bearer token is required."))
                    return

                length = int(self.headers.get("Content-Length", "0"))
                try:
                    payload = json.loads(self.rfile.read(length).decode("utf-8"))
                except Exception as exc:
                    self._json(400, rpc_error("INVALID_JSON", str(exc)))
                    return

                method = payload.get("method")
                params = payload.get("params") or {}
                if not isinstance(method, str) or not isinstance(params, dict):
                    self._json(400, rpc_error("INVALID_REQUEST", "method and params are required.", payload.get("id")))
                    return

                response = bridge.call(method, params)
                response["id"] = payload.get("id", response.get("id"))
                self._json(200, response)

        return Handler

    def serve_http(self) -> None:
        self.http_server = ThreadingHTTPServer((self.host, self.port), self.handler())
        sys.stderr.write(f"[bridge] listening on http://{self.host}:{self.port}\n")
        try:
            self.http_server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            self.http_server.server_close()

    def run_server(self) -> None:
        threading.Thread(target=self.serve_ipc, daemon=True).start()
        self.serve_http()

    def run_native_host(self) -> None:
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as client:
                client.connect((self.ipc_host, self.ipc_port))
                send_json(client, {"type": "hello", "token": self.token})
                ack = recv_json(client)
                if ack.get("type") != "hello_ok":
                    write_native_message(rpc_error("BRIDGE_AUTH_FAILED", str(ack.get("message", "handshake failed"))))
                    return

                def relay_chrome_to_bridge() -> None:
                    while True:
                        message = read_native_message()
                        if message is None:
                            break
                        send_json(client, {"type": "native_message", "token": self.token, "payload": message})

                def relay_bridge_to_chrome() -> None:
                    try:
                        while True:
                            message = recv_json(client)
                            if message.get("type") == "native_request":
                                write_native_message(message["payload"])
                    except Exception as exc:
                        sys.stderr.write(f"[bridge] ipc closed: {exc}\n")
                        sys.stderr.flush()
                        os._exit(0)

                chrome_thread = threading.Thread(target=relay_chrome_to_bridge, daemon=True)
                bridge_thread = threading.Thread(target=relay_bridge_to_chrome, daemon=True)
                chrome_thread.start()
                bridge_thread.start()
                chrome_thread.join()
                sys.stderr.flush()
                os._exit(0)
        except Exception as exc:
            write_native_message(rpc_error("BRIDGE_IPC_FAILED", str(exc)))
            # 退避等待，避免服务端未就绪时 Chrome 高频拉起刷爆日志
            time.sleep(3.0)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--token", default=os.environ.get("ANTIGRAVITY_BRIDGE_TOKEN"))
    parser.add_argument("--token-file")
    parser.add_argument("--mode", choices=("server", "native-host"), default="native-host")
    args = parser.parse_args()

    token = args.token
    if args.token_file:
        token = Path(args.token_file).read_text(encoding="utf-8").strip()
    if not token and args.mode == "native-host":
        token = default_token_path().read_text(encoding="utf-8").strip()
    if not token:
        token = secrets.token_urlsafe(32)
    if args.mode == "server" and not args.token and not args.token_file:
        sys.stderr.write(f"[bridge] generated token: {token}\n")

    bridge = BridgeServer(args.host, args.port, token)
    if args.mode == "native-host":
        bridge.run_native_host()
    else:
        bridge.run_server()


if __name__ == "__main__":
    main()
