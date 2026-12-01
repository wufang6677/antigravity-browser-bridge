param(
    [Parameter(Mandatory = $false)]
    [string]$ExtensionId = "nbliocimhbgaablnppajhcfllncfalpa"
)

$ErrorActionPreference = "Stop"

$RepoDir = Split-Path -Parent $PSScriptRoot
$ServerDir = Join-Path $RepoDir "server"
$RuntimeDir = Join-Path $env:LOCALAPPDATA "AntigravityBrowserBridge\runtime"
New-Item -ItemType Directory -Force -Path $RuntimeDir | Out-Null

Copy-Item (Join-Path $ServerDir "bridge_server.py") (Join-Path $RuntimeDir "bridge_server.py") -Force
Copy-Item (Join-Path $ServerDir "mcp_server.py") (Join-Path $RuntimeDir "mcp_server.py") -Force

$TokenFile = Join-Path $RuntimeDir "token"
if (-not (Test-Path $TokenFile)) {
    $token = python -c "import secrets; print(secrets.token_urlsafe(32), end='')"
    [System.IO.File]::WriteAllText($TokenFile, $token)
}

$HostBat = Join-Path $RuntimeDir "antigravity_browser_bridge_host.bat"
$BridgePy = Join-Path $RuntimeDir "bridge_server.py"
$BatContent = @"
@echo off
python "$BridgePy" --mode native-host --token-file "$TokenFile"
"@
[System.IO.File]::WriteAllText($HostBat, $BatContent, [System.Text.Encoding]::ASCII)

$ManifestJson = Join-Path $RuntimeDir "com.antigravity.browser_bridge.json"
$ManifestObj = @{
    name = "com.antigravity.browser_bridge"
    description = "Antigravity Browser Bridge Native Messaging Host"
    path = $HostBat
    type = "stdio"
    allowed_origins = @("chrome-extension://$ExtensionId/")
}
$ManifestObj | ConvertTo-Json -Depth 4 | Set-Content -Path $ManifestJson -Encoding UTF8

$RegPaths = @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.antigravity.browser_bridge",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.antigravity.browser_bridge",
    "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.antigravity.browser_bridge"
)

foreach ($RegPath in $RegPaths) {
    New-Item -Path $RegPath -Force | Out-Null
    Set-ItemProperty -Path $RegPath -Name "(Default)" -Value $ManifestJson
}

$McpPy = (Join-Path $RuntimeDir "mcp_server.py").Replace("\", "\\")
$EscapedToken = $TokenFile.Replace("\", "\\")

Write-Host "✅ Native Messaging Host installed for extension: $ExtensionId" -ForegroundColor Green
Write-Host "✅ Token file: $TokenFile" -ForegroundColor Green
Write-Host ""
Write-Host "📋 Add this to your MCP client config (Antigravity / Claude / Cursor / Codex):"
Write-Host @"
{
  "mcpServers": {
    "antigravity-browser-bridge": {
      "command": "python",
      "args": ["$McpPy"],
      "env": {
        "ANTIGRAVITY_BRIDGE_URL": "http://127.0.0.1:8765",
        "ANTIGRAVITY_BRIDGE_TOKEN_FILE": "$EscapedToken"
      }
    }
  }
}
"@
