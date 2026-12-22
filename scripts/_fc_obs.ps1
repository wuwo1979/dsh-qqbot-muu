# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
$ErrorActionPreference = 'Continue'
$log = "$QQBOT_ROOT\logs\fc-obs.log"
function L($m) { $n = (Get-Date).ToString('HH:mm:ss'); Add-Content -LiteralPath $log -Value ("[$n] " + $m) -Encoding UTF8 }
trap { L ("TRAP: " + $_.Exception.Message); exit 1 }
L "===== OBS START ====="
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public class WB {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  public static List<string> Ls(uint pid) { var r=new List<string>(); EnumWindows((h,l)=>{ uint q; GetWindowThreadProcessId(h,out q); if(q==pid){ var t=new StringBuilder(256); GetWindowTextW(h,t,256); r.Add(h.ToInt64()+"|"+(IsWindowVisible(h)?1:0)+"|"+t);} return true;}, IntPtr.Zero); return r; }
  public static void Front(IntPtr h) { if (IsIconic(h)) ShowWindow(h,9); ShowWindow(h,5); SetWindowPos(h,(IntPtr)(-1),0,0,0,0,0x0001|0x0002); SetForegroundWindow(h); }
}
"@
$p = (Get-Process FanControl -ErrorAction SilentlyContinue)[0]
if (-not $p) { L "not running"; exit 1 }
$main = $null
foreach ($w in [WB]::Ls([uint32]$p.Id)) { $parts = $w.Split('|'); if ($parts[2] -like 'Fan Control V*') { $main = [IntPtr]::new([int64]$parts[0]) } }
if (-not $main) { L "no main"; exit 1 }
[WB]::Front($main)
Start-Sleep -Milliseconds 1200
function Shot($tag) {
  try {
    $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
    $g = [System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.X, $b.Y, 0, 0, $bmp.Size)
    $fn = "$QQBOT_ROOT\logs\shots\" + $tag + "-" + (Get-Date -Format 'HHmmss') + ".png"
    $bmp.Save($fn, [System.Drawing.Imaging.ImageFormat]::Png); $g.Dispose(); $bmp.Dispose(); L ("shot -> " + $fn)
  } catch { L ("shot fail " + $_.Exception.Message) }
}
Shot "obs"
$AE = [System.Windows.Automation.AutomationElement]
$root = $AE::FromHandle($main)
# scroll the page down to reveal the curve cards
$sv = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$scrolled = $false
foreach ($e in $sv) {
  try {
    $sp = $e.GetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern)
    if ($sp -and $sp.Current.VerticallyScrollable) {
      L ("scrollable: " + $e.Current.ClassName + " aid=" + $e.Current.AutomationId)
      $sp.Scroll([System.Windows.Automation.ScrollAmount]::NoAmount, [System.Windows.Automation.ScrollAmount]::LargeIncrement)
      Start-Sleep -Milliseconds 700
      $sp.Scroll([System.Windows.Automation.ScrollAmount]::NoAmount, [System.Windows.Automation.ScrollAmount]::LargeIncrement)
      Start-Sleep -Milliseconds 700
      $sp.Scroll([System.Windows.Automation.ScrollAmount]::NoAmount, [System.Windows.Automation.ScrollAmount]::LargeIncrement)
      Start-Sleep -Milliseconds 900
      $scrolled = $true
      break
    }
  } catch {}
}
L ("scrolled=" + $scrolled)
Shot "obs2"
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
foreach ($e in $all) {
  try {
    $c = $e.Current
    $ct = $c.ControlType.ProgrammaticName.Replace('ControlType.','')
    if (($ct -eq 'Text' -or $ct -eq 'Edit' -or $ct -eq 'DataItem') -and $c.Name.Length -gt 0) {
      $r = $c.BoundingRectangle
      L ($ct + " | '" + $c.Name + "' | " + [int]$r.X + "," + [int]$r.Y)
    }
  } catch {}
}
L "===== OBS END ====="
