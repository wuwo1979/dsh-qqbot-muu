# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
$ErrorActionPreference='Continue'
$out = "$QQBOT_ROOT\logs\fc-show.log"
function L($m){ Add-Content -LiteralPath $out -Value ("[" + (Get-Date -Format 'HH:mm:ss') + "] " + $m) -Encoding UTF8 }
Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class T {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  public static List<string> Windows(uint pid) {
    var res = new List<string>();
    EnumWindows((h,l) => { uint p; GetWindowThreadProcessId(h, out p); if (p==pid) { var c=new StringBuilder(256); GetClassNameW(h,c,256); var t=new StringBuilder(256); GetWindowTextW(h,t,256); res.Add(h.ToInt64()+"|"+(IsWindowVisible(h)?1:0)+"|"+c+"|"+t); } return true; }, IntPtr.Zero);
    return res;
  }
  public static string Dump(uint pid) { return string.Join("\n", Windows(pid).ToArray()); }
}
"@
$p = Get-Process FanControl -ErrorAction SilentlyContinue
if (-not $p) { L "no proc"; exit }
$tray = [IntPtr]::Zero
foreach ($w in [T]::Windows([uint32]$p.Id)) { $pp=$w.Split('|'); if ($pp[3] -like '*FanControlTrayIcon*') { $tray=[IntPtr]::new([int64]$pp[0]) } }
L "tray hwnd=$($tray.ToInt64())"
$lp = [IntPtr]::new( (8 -band 0xFFFF) -bor (8 -shl 16) )
# WM_LBUTTONDOWN=0x0201 UP=0x0202 DBLCLK=0x0203, MK_LBUTTON=1
[T]::PostMessage($tray, 0x0201, [IntPtr]1, $lp) | Out-Null
Start-Sleep -Milliseconds 60
[T]::PostMessage($tray, 0x0202, [IntPtr]0, $lp) | Out-Null
Start-Sleep -Milliseconds 300
[T]::PostMessage($tray, 0x0203, [IntPtr]1, $lp) | Out-Null
Start-Sleep -Milliseconds 60
[T]::PostMessage($tray, 0x0202, [IntPtr]0, $lp) | Out-Null
Start-Sleep -Seconds 2
L "--- windows after ---"
L ([T]::Dump([uint32]$p.Id))
L "=== END ==="
