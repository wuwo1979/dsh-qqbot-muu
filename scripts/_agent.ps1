# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
$ErrorActionPreference = 'Continue'
$root = "$QQBOT_ROOT\queue"
$alive = "$QQBOT_ROOT\logs\agent-alive.txt"
function L($m) { Add-Content -LiteralPath "$QQBOT_ROOT\logs\agent.log" -Value ((Get-Date).ToString('HH:mm:ss') + " " + $m) -Encoding UTF8 }
L ("agent start pid " + $PID)
$id = (New-Object System.Security.Principal.WindowsIdentity).Name
L ("identity: " + $id + " elevated=" + (New-Object System.Security.Principal.WindowsPrincipal([System.Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator))
Set-Content -LiteralPath $alive -Value ((Get-Date).ToString('s') + " pid=" + $PID) -Encoding UTF8
$n = 0
while ($true) {
  Set-Content -LiteralPath $alive -Value ((Get-Date).ToString('s') + " pid=" + $PID + " beats=" + $n) -Encoding UTF8
  $n++
  $files = @(Get-ChildItem -LiteralPath $root -Filter '*.ps1' -File -ErrorAction SilentlyContinue)
  foreach ($f in $files) {
    $tag = $f.BaseName
    L ("run " + $f.Name)
    $outLog = "$QQBOT_ROOT\logs\queue-" + $tag + '.log'
    try {
      & powershell -NoProfile -ExecutionPolicy Bypass -File $f.FullName *>&1 | ForEach-Object { Add-Content -LiteralPath $outLog -Value $_ -Encoding UTF8 }
      L ("done " + $f.Name)
    } catch { L ("ERR " + $f.Name + ": " + $_.Exception.Message) }
    Move-Item -LiteralPath $f.FullName -Destination ("$QQBOT_ROOT\queue\done\" + $f.Name) -Force
  }
  Start-Sleep -Milliseconds 900
}
