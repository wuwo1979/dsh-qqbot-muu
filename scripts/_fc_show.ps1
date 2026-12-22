# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
$ErrorActionPreference='Continue'
$out = "$QQBOT_ROOT\logs\fc-show.log"
function L($m){ Add-Content -LiteralPath $out -Value ("[" + (Get-Date -Format 'HH:mm:ss') + "] " + $m) -Encoding UTF8 }
$p = Get-Process FanControl -ErrorAction SilentlyContinue
if (-not $p) { L "no FanControl"; exit }
L "pid=$($p.Id) elevated=$((([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)))"
Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class W {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  public static List<string> List(uint target) {
    var res = new List<string>();
    EnumWindows((h,l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid == target) {
        var t = new StringBuilder(512); GetWindowTextW(h, t, 512);
        var c = new StringBuilder(512); GetClassNameW(h, c, 512);
        res.Add(h.ToInt64() + "|" + IsWindowVisible(h) + "|" + c + "|" + t);
      }
      return true;
    }, IntPtr.Zero);
    return res;
  }
}
"@
$wins = [W]::List([uint32]$p.Id)
foreach ($w in $wins) {
  L "WIN $w"
  $parts = $w.Split('|')
  $h = [IntPtr]::new([int64]$parts[0])
  [W]::ShowWindow($h, 9) | Out-Null   # SW_RESTORE
  [W]::ShowWindow($h, 5) | Out-Null   # SW_SHOW
  [W]::SetForegroundWindow($h) | Out-Null
}
Start-Sleep -Milliseconds 800
foreach ($w in $wins) { }
$p2 = Get-Process FanControl
L "title now='$($p2.MainWindowTitle)' handle=$($p2.MainWindowHandle)"
L "=== END ==="
