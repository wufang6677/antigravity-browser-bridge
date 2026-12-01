#!/usr/bin/env bash
set -euo pipefail

DEFAULT_EXT_ID="nbliocimhbgaablnppajhcfllncfalpa"

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
  echo "Usage: $0 [CHROME_EXTENSION_ID]"
  echo "Defaults to fixed Extension ID: $DEFAULT_EXT_ID"
  exit 0
fi

EXT_ID="${1:-$DEFAULT_EXT_ID}"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERVER_DIR="$REPO_DIR/server"

if [ "$(uname -s)" = "Darwin" ]; then
  RUNTIME_DIR="$HOME/Library/Application Support/AntigravityBrowserBridge/runtime"
  NM_DIRS=(
    "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
    "$HOME/Library/Application Support/Chromium/NativeMessagingHosts"
    "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts"
    "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  )
else
  RUNTIME_DIR="$HOME/.local/share/antigravity-browser-bridge/runtime"
  NM_DIRS=(
    "$HOME/.config/google-chrome/NativeMessagingHosts"
    "$HOME/.config/chromium/NativeMessagingHosts"
    "$HOME/.config/microsoft-edge/NativeMessagingHosts"
    "$HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  )
fi

mkdir -p "$RUNTIME_DIR"
cp "$SERVER_DIR/bridge_server.py" "$RUNTIME_DIR/bridge_server.py"
cp "$SERVER_DIR/mcp_server.py" "$RUNTIME_DIR/mcp_server.py"
chmod +x "$RUNTIME_DIR/bridge_server.py" "$RUNTIME_DIR/mcp_server.py"

TOKEN_FILE="$RUNTIME_DIR/token"
if [ ! -f "$TOKEN_FILE" ]; then
  python3 -c "import secrets; print(secrets.token_urlsafe(32), end='')" > "$TOKEN_FILE"
  chmod 600 "$TOKEN_FILE"
fi

HOST_WRAPPER="$RUNTIME_DIR/antigravity_browser_bridge_host.sh"
cat > "$HOST_WRAPPER" <<EOF
#!/usr/bin/env bash
exec python3 "$RUNTIME_DIR/bridge_server.py" --mode native-host --token-file "$TOKEN_FILE"
EOF
chmod +x "$HOST_WRAPPER"

for NM_DIR in "${NM_DIRS[@]}"; do
  mkdir -p "$NM_DIR"
  cat > "$NM_DIR/com.antigravity.browser_bridge.json" <<EOF
{
  "name": "com.antigravity.browser_bridge",
  "description": "Antigravity Browser Bridge Native Messaging Host",
  "path": "$HOST_WRAPPER",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://$EXT_ID/"
  ]
}
EOF
done

echo "✅ Native Messaging Host installed for extension: $EXT_ID"
echo "✅ Token file: $TOKEN_FILE"
echo ""
echo "📋 Add this to your MCP client config (Antigravity / Claude / Cursor / Codex):"
cat <<EOF
{
  "mcpServers": {
    "antigravity-browser-bridge": {
      "command": "python3",
      "args": ["$RUNTIME_DIR/mcp_server.py"],
      "env": {
        "ANTIGRAVITY_BRIDGE_URL": "http://127.0.0.1:8765",
        "ANTIGRAVITY_BRIDGE_TOKEN_FILE": "$TOKEN_FILE"
      }
    }
  }
}
EOF
