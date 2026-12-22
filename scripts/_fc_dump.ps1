# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
$ErrorActionPreference = 'Continue'
$log = "$QQBOT_ROOT\logs\fc-dump.log"
function L($m) { Add-Content -LiteralPath $log -Value ((Get-Date).ToString('HH:mm:ss') + " " + $m) -Encoding UTF8 }
trap { L ("TRAP: " + $_.Exception.Message); exit 1 }
L "===== DUMP START ====="
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @"
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public class WC {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  public static void Size(IntPtr h, int w, int ht) { ShowWindow(h,9); SetWindowPos(h,(IntPtr)(-1),0,0,w,ht,0x0040); SetWindowPos(h,(IntPtr)(-1),40,20,w,ht,0x0010); }
  public static List<string> Ls(uint pid) { var r=new List<string>(); EnumWindows((h,l)=>{ uint q; GetWindowThreadProcessId(h,out q); if(q==pid){ var t=new StringBuilder(256); GetWindowTextW(h,t,256); r.Add(h.ToInt64()+"|"+t);} return true;}, IntPtr.Zero); return r; }
}
"@
$p = (Get-Process FanControl -ErrorAction SilentlyContinue)[0]
if (-not $p) { L "not running"; exit 1 }
$main = $null
foreach ($w in [WC]::Ls([uint32]$p.Id)) { $parts = $w.Split('|'); if ($parts[1] -like 'Fan Control V*') { $main = [IntPtr]::new([int64]$parts[0]) } }
if (-not $main) { L "no main"; exit 1 }
[WC]::Size($main, 1900, 1030)
Start-Sleep -Milliseconds 1500
$AE = [System.Windows.Automation.AutomationElement]
$root = $AE::FromHandle($main)
$root.SetFocus()
Start-Sleep -Milliseconds 400
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
L ("desc " + $all.Count)
foreach ($e in $all) {
  try {
    $c = $e.Current
    $ct = $c.ControlType.ProgrammaticName.Replace('ControlType.','')
    if ($c.Name.Length -eq 0) { continue }
    $r = $c.BoundingRectangle
    L ($ct + " | '" + $c.Name + "' | " + $c.ClassName + " | " + [int]$r.X + "," + [int]$r.Y + " " + [int]$r.Width + "x" + [int]$r.Height)
  } catch {}
}
L "===== DUMP END ====="
