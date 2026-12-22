# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
Add-Content -LiteralPath "$QQBOT_ROOT\logs\ping.log" -Value ("ping " + (Get-Date -Format 'HHmmss')) -Encoding UTF8
