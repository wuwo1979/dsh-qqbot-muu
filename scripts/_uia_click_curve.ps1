# Elevated: click the "+" button in the Curves section, dump dialog tree + screenshot
# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
$ErrorActionPreference = 'Continue'
$log = "$QQBOT_ROOT\logs\fc-uia.log"
function L($m) { $n = (Get-Date).ToString('HH:mm:ss'); Add-Content -LiteralPath $log -Value ("[$n] " + $m) -Encoding UTF8 }
trap { L ("TRAP: " + $_.Exception.Message); exit 1 }
L "===== CLICK CURVE START ====="
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
$p = Get-Process FanControl -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $p) { L "no main window"; exit }
$AE = [System.Windows.Automation.AutomationElement]
$root = $AE::FromHandle([IntPtr]$p.MainWindowHandle)
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$btns = New-Object System.Collections.ArrayList
foreach ($e in $all) {
  try { $c = $e.Current
    if ($c.ControlType.ProgrammaticName -eq 'ControlType.Button' -and [int]$c.BoundingRectangle.Width -eq 24 -and [int]$c.BoundingRectangle.Height -eq 24) {
      [void]$btns.Add([pscustomobject]@{ Y = [int]$c.BoundingRectangle.Y; X = [int]$c.BoundingRectangle.X; El = $e })
    }
  } catch {}
}
$sorted = $btns | Sort-Object Y
L ("24x24 buttons: " + (($sorted | ForEach-Object { "$($_.X),$($_.Y)" }) -join ' / '))
if ($sorted.Count -eq 0) { L "no add button"; exit }
$target = $sorted[-1].El
L ("clicking " + $sorted[-1].X + "," + $sorted[-1].Y)
try { $target.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke() } catch { L "invoke fail: $($_.Exception.Message)"; exit }
Start-Sleep -Milliseconds 1800
try {
  $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($b.X, $b.Y, 0, 0, $bmp.Size)
  New-Item -ItemType Directory -Force -Path "$QQBOT_ROOT\logs\shots" | Out-Null
  $fn = "$QQBOT_ROOT\logs\shots\curve-add-" + (Get-Date -Format 'HHmmss') + ".png"
  $bmp.Save($fn, [System.Drawing.Imaging.ImageFormat]::Png); $g.Dispose(); $bmp.Dispose()
  L ("shot -> " + $fn)
} catch { L "shot fail: $($_.Exception.Message)" }
Add-Type @"
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public class UW {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  public static List<string> Ls(uint pid) { var r=new List<string>(); EnumWindows((h,l)=>{ uint q; GetWindowThreadProcessId(h,out q); if(q==pid){ var c=new StringBuilder(256); GetClassNameW(h,c,256); var t=new StringBuilder(256); GetWindowTextW(h,t,256); r.Add(h.ToInt64()+"|"+(IsWindowVisible(h)?1:0)+"|"+c+"|"+t);} return true;}, IntPtr.Zero); return r; }
}
"@
foreach ($w in [UW]::Ls([uint32]$p.Id)) { L "WIN $w" }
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
foreach ($w in [UW]::Ls([uint32]$p.Id)) {
  $parts = $w.Split('|')
  if ($parts[1] -eq '1' -and $parts[2] -like 'HwndWrapper*' -and $parts[3] -ne $p.MainWindowTitle) {
    L ("=== TREE of: " + $parts[3] + " ===")
    $d = $AE::FromHandle([IntPtr]::new([int64]$parts[0]))
    DumpTree $d 0
  }
}
L "===== CLICK CURVE END ====="
