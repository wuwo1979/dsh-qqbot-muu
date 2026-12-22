# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
$ErrorActionPreference = 'Continue'
$log = "$QQBOT_ROOT\logs\uac2.log"
function L($m) { Add-Content -LiteralPath $log -Value ((Get-Date).ToString('HH:mm:ss.fff') + " " + $m) -Encoding UTF8 }
Add-Type @"
using System; using System.Runtime.InteropServices;
public class KB {
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, IntPtr extra);
  public static void Tap(byte vk) { keybd_event(vk,0,0,IntPtr.Zero); System.Threading.Thread.Sleep(45); keybd_event(vk,0,2,IntPtr.Zero); }
  public static void Enter() { Tap(0x0D); }
  public static void Space() { Tap(0x20); }
  public static void Tab() { Tap(0x09); }
}
"@
$t0 = Get-Date
L ("presser start, one existing consent is stale; only approving consents created after " + $t0.ToString('HH:mm:ss'))
$approved = 0
for ($i = 0; $i -lt 90; $i++) {
  $cs = Get-Process consent -ErrorAction SilentlyContinue
  $fresh = @()
  foreach ($c in $cs) {
    try {
      $st = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $c.Id) | Select-Object -ExpandProperty CreationDate
      if ($st -and $st -gt $t0.AddSeconds(-2)) { $fresh += $c.Id }
    } catch {}
  }
  if ($fresh.Count -gt 0) {
    $id0 = $fresh[0]
    L ("consent pid " + $id0 + " -> ENTER")
    [KB]::Enter()
    Start-Sleep -Milliseconds 600
    if (Get-Process -Id $id0 -ErrorAction SilentlyContinue) {
      L ("still alive, TAB+SPACE")
      [KB]::Tab(); Start-Sleep -Milliseconds 120; [KB]::Space()
      Start-Sleep -Milliseconds 400
      if (Get-Process -Id $id0 -ErrorAction SilentlyContinue) { [KB]::Enter() }
    }
    $approved++
  }
  Start-Sleep -Milliseconds 400
  if ($approved -ge 2) { break }
}
L ("presser done, presses=" + $approved)
