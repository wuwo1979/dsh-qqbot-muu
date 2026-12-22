# strata-serve.ps1 -- start the Strata engine in the foreground and capture all output.
# ASCII only: PowerShell 5 reads .ps1 in the OEM codepage, non-ASCII literals break parsing.
# Why this wrapper exists: the engine needs STRATA_* environment variables, and a process
# created through WMI Win32_Process.Create does not inherit the caller's environment.
# Redirecting stdout/stderr here also means a failed start leaves evidence in a log file
# instead of dying silently.
param(
  [string]$Profile = "",
  [int]$Port = 8180,
  [string]$PrefillAutoMax = "16384",
  [string]$AuxCpus = "auto"
)
# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
# param() 里拿不到 $QQBOT_ROOT，默认值在这里补
if (-not $Profile) { $Profile = "$QQBOT_ROOT\services\compute\strata-qwen4-ud-fast.json" }
$root = "C:\Users\Administrator\AppData\Local\Strata\components\control\0.1.74.4"
$log  = "$QQBOT_ROOT\logs\strata-serve-$Port.wrapper.log"
$env:STRATA_PREFILL_AUTO_MAX = $PrefillAutoMax
$env:STRATA_AUX_CPUS = $AuxCpus
$env:PYTHONUTF8 = "1"
$stamp = (Get-Date -Format "yyyy-MM-dd HH:mm:ss")
Add-Content -LiteralPath $log -Value "===== $stamp serve profile=$Profile port=$Port ====="
& "$root\python\python.exe" "$root\strata.py" serve --profile $Profile --host 127.0.0.1 --port $Port *>&1 |
  ForEach-Object { Add-Content -LiteralPath $log -Value $_ }
Add-Content -LiteralPath $log -Value "===== exit code $LASTEXITCODE ====="
