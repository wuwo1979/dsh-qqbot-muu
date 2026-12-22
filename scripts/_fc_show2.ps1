# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
$ErrorActionPreference='Continue'
$out = "$QQBOT_ROOT\logs\fc-show.log"
function L($m){ Add-Content -LiteralPath $out -Value ("[" + (Get-Date -Format 'HH:mm:ss') + "] " + $m) -Encoding UTF8 }
$p = Get-Process FanControl -ErrorAction SilentlyContinue
Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class W2 {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  public struct RECT { public int L, T, R, B; }
  public static List<string> List(uint target) {
    var res = new List<string>();
    EnumWindows((h,l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid == target) {
        var t = new StringBuilder(512); GetWindowTextW(h, t, 512);
        var c = new StringBuilder(512); GetClassNameW(h, c, 512);
        RECT r; GetWindowRect(h, out r);
        res.Add(h.ToInt64() + "|" + (IsWindowVisible(h)?1:0) + "|" + c + "|" + t + "|" + r.L + "," + r.T + "," + (r.R-r.L) + "x" + (r.B-r.T));
      }
      return true;
    }, IntPtr.Zero);
    return res;
  }
}
"@
$wins = [W2]::List([uint32]$p.Id)
foreach ($w in $wins) { L "WIN $w" }
$best = $null
foreach ($w in $wins) { $parts=$w.Split('|'); if ($parts[2] -like 'HwndWrapper*') { $best = [IntPtr]::new([int64]$parts[0]) } }
if ($best) {
  L "restoring $($best.ToInt64())"
  [W2]::ShowWindow($best, 9) | Out-Null
  [W2]::ShowWindow($best, 5) | Out-Null
  [W2]::SetWindowPos($best, [IntPtr]::Zero, 60, 60, 1400, 900, 0x0040) | Out-Null
  [W2]::SetForegroundWindow($best) | Out-Null
  Start-Sleep -Seconds 1
  $r = New-Object W2+RECT
  [W2]::GetWindowRect($best, [ref]$r) | Out-Null
  L "after: visible=$([W2]::IsWindowVisible($best)) rect=$($r.L),$($r.T) $($r.R-$r.L)x$($r.B-$r.T)"
} else { L "no HwndWrapper window found" }
L "=== END ==="
