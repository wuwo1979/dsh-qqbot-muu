# strata-serve.ps1 -- start the Strata engine in the foreground and capture all output.
# ASCII only: PowerShell 5 reads .ps1 in the OEM codepage, non-ASCII literals break parsing.
# Why this wrapper exists: the engine needs STRATA_* environment variables, and a process
# created through WMI Win32_Process.Create does not inherit the caller's environment.
# Redirecting stdout/stderr here also means a failed start leaves evidence in a log file
# instead of dying silently.
param(
  [string]$Profile = "F:\qqbot\services\compute\strata-qwen4-ud-fast.json",
  [int]$Port = 8180,
  [string]$PrefillAutoMax = "16384",
  [string]$AuxCpus = "auto"
)
$root = "C:\Users\Administrator\AppData\Local\Strata\components\control\0.1.74.4"
$log  = "F:\qqbot\logs\strata-serve-$Port.wrapper.log"
$env:STRATA_PREFILL_AUTO_MAX = $PrefillAutoMax
$env:STRATA_AUX_CPUS = $AuxCpus
$env:PYTHONUTF8 = "1"
$stamp = (Get-Date -Format "yyyy-MM-dd HH:mm:ss")
Add-Content -LiteralPath $log -Value "===== $stamp serve profile=$Profile port=$Port ====="
& "$root\python\python.exe" "$root\strata.py" serve --profile $Profile --host 127.0.0.1 --port $Port *>&1 |
  ForEach-Object { Add-Content -LiteralPath $log -Value $_ }
Add-Content -LiteralPath $log -Value "===== exit code $LASTEXITCODE ====="
