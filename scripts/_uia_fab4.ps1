# Elevated: restore window, focus FAB, send SPACE, screenshot + dump popups
# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
$ErrorActionPreference = 'Continue'
$log = "$QQBOT_ROOT\logs\fc-uia.log"
function L($m) { $n = (Get-Date).ToString('HH:mm:ss'); Add-Content -LiteralPath $log -Value ("[$n] " + $m) -Encoding UTF8 }
trap { L ("TRAP: " + $_.Exception.Message); exit 1 }
L "===== FAB SPACE START ====="
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System; using System.Runtime.InteropServices;
public class K {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, IntPtr extra);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  public static void Restore(IntPtr h) { if (IsIconic(h)) ShowWindow(h, 9); ShowWindow(h, 5); SetForegroundWindow(h); }
  public static void Space() { keybd_event(0x20, 0, 0, IntPtr.Zero); System.Threading.Thread.Sleep(60); keybd_event(0x20, 0, 2, IntPtr.Zero); }
}
"@
$AE = [System.Windows.Automation.AutomationElement]
$h = [IntPtr]::new(524750)
[K]::Restore($h); Start-Sleep -Milliseconds 700
L ("iconic=" + [K]::IsIconic($h) + " fg=" + [K]::GetForegroundWindow().ToInt64())
$root = $AE::FromHandle($h)
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$fab = $null
foreach ($e in $all) { try { $c = $e.Current; if ($c.AutomationId -eq 'PART_Toggle' -and [int]$c.BoundingRectangle.Width -eq 56) { $fab = $e } } catch {} }
if (-not $fab) { L "no fab"; exit }
$r = $fab.Current.BoundingRectangle
L ("fab rect " + [int]$r.X + "," + [int]$r.Y + " " + [int]$r.Width + "x" + [int]$r.Height)
try { $fab.SetFocus(); L "focused" } catch { L ("focus fail: " + $_.Exception.Message) }
Start-Sleep -Milliseconds 300
[K]::Space()
Start-Sleep -Milliseconds 1200
try {
  $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
  $g = [System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.X, $b.Y, 0, 0, $bmp.Size)
  $fn = "$QQBOT_ROOT\logs\shots\fab4-" + (Get-Date -Format 'HHmmss') + ".png"
  $bmp.Save($fn, [System.Drawing.Imaging.ImageFormat]::Png); $g.Dispose(); $bmp.Dispose(); L ("shot -> " + $fn)
} catch { L "shot fail: $($_.Exception.Message)" }
Add-Type @"
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public class UW6 {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  public static List<string> Ls(uint pid) { var r=new List<string>(); EnumWindows((h,l)=>{ uint q; GetWindowThreadProcessId(h,out q); if(q==pid){ var c=new StringBuilder(256); GetClassNameW(h,c,256); var t=new StringBuilder(256); GetWindowTextW(h,t,256); r.Add(h.ToInt64()+"|"+(IsWindowVisible(h)?1:0)+"|"+c+"|"+t);} return true;}, IntPtr.Zero); return r; }
}
"@
function DumpTree($el, $depth) {
  if ($depth -gt 12) { return }
  $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
  $child = $walker.GetFirstChild($el)
  while ($child -ne $null) {
    try { $c = $child.Current
      L ((' ' * ($depth*2)) + $c.ControlType.ProgrammaticName.Replace('ControlType.','') + " | name='" + $c.Name + "' | aid='" + $c.AutomationId + "' | cls='" + $c.ClassName + "' | " + [int]$c.BoundingRectangle.X + "," + [int]$c.BoundingRectangle.Y + " " + [int]$c.BoundingRectangle.Width + "x" + [int]$c.BoundingRectangle.Height)
    } catch {}
    DumpTree $child ($depth+1)
    $child = $walker.GetNextSibling($child)
  }
}
foreach ($w in [UW6]::Ls([uint32]24176)) {
  $parts = $w.Split('|')
  if ($parts[1] -eq '1' -and $parts[2] -like 'HwndWrapper*' -and $parts[3] -ne 'Fan Control V286 (userConfig.json)') {
    L ("=== POPUP (" + $parts[0] + ") ===")
    $d = $AE::FromHandle([IntPtr]::new([int64]$parts[0]))
    DumpTree $d 0
  }
}
L "===== FAB SPACE END ====="
