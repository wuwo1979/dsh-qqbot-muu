# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
$ErrorActionPreference = 'Continue'
$log = "$QQBOT_ROOT\logs\fc-curve.log"
function L($m) { $n = (Get-Date).ToString('HH:mm:ss'); Add-Content -LiteralPath $log -Value ("[$n] " + $m) -Encoding UTF8 }
trap { L ("TRAP: " + $_.Exception.Message); exit 1 }
L "===== CURVECHECK START ====="
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System; using System.Text; using System.Runtime.InteropServices;
public class W9 {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  public static void Front(IntPtr h) { if (IsIconic(h)) ShowWindow(h,9); ShowWindow(h,5); SetWindowPos(h, (IntPtr)(-1), 0,0,0,0, 0x0001|0x0002); SetForegroundWindow(h); }
}
"@
$AE = [System.Windows.Automation.AutomationElement]
$exe = 'C:\Program Files (x86)\FanControl\FanControl.exe'
$p = Get-Process FanControl -ErrorAction SilentlyContinue
if (-not $p) { L "start fancontrol"; Start-Process -FilePath $exe -WindowStyle Minimized; Start-Sleep -Seconds 10 }
else { L ("already running " + $p.Id) }
Start-Process -FilePath $exe -WindowStyle Minimized
Start-Sleep -Seconds 5
$cond = New-Object System.Windows.Automation.PropertyCondition($AE::ProcessIdProperty, (Get-Process FanControl)[0].Id)
$wins = $AE::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)
L ("windows: " + $wins.Count)
$main = $null
foreach ($w in $wins) { try { L ("  win: '" + $w.Current.Name + "' cls=" + $w.Current.ClassName + " rect=" + $w.Current.BoundingRectangle); if ($w.Current.Name -like 'Fan Control V*') { $main = $w } } catch {} }
if (-not $main) { L "no main window"; exit }
[W9]::Front([IntPtr]::new([int64]$main.Current.NativeWindowHandle))
Start-Sleep -Milliseconds 800
$main = $AE::FromHandle([IntPtr]::new([int64]$main.Current.NativeWindowHandle))
$curves = $main.FindFirst([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition($AE::AutomationIdProperty,'FanCurves')))
if (-not $curves) { L "no FanCurves area"; }
else {
  L "--- curves area ---"
  $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
  function Walk($el, $d) {
    if ($d -gt 14) { return }
    $c = $el.Current
    $nm = $c.Name; $ct = $c.ControlType.ProgrammaticName.Replace('ControlType.','')
    if ($ct -match 'Text|Edit|Button|Slider|DataItem|Custom|Pane|Image|Group' -or $nm.Length -gt 0) {
      L ((' ' * ($d*2)) + $ct + " | '" + $nm + "' | aid='" + $c.AutomationId + "' | cls=" + $c.ClassName + " | " + [int]$c.BoundingRectangle.X + "," + [int]$c.BoundingRectangle.Y + " " + [int]$c.BoundingRectangle.Width + "x" + [int]$c.BoundingRectangle.Height)
    }
    $ch = $walker.GetFirstChild($el)
    while ($ch -ne $null) { Walk $ch ($d+1); $ch = $walker.GetNextSibling($ch) }
  }
  Walk $curves 0
}
try {
  $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
  $g = [System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.X, $b.Y, 0, 0, $bmp.Size)
  $fn = "$QQBOT_ROOT\logs\shots\curveck-" + (Get-Date -Format 'HHmmss') + ".png"
  $bmp.Save($fn, [System.Drawing.Imaging.ImageFormat]::Png); $g.Dispose(); $bmp.Dispose(); L ("shot -> " + $fn)
} catch { L "shot fail: $($_.Exception.Message)" }
L "===== CURVECHECK END ====="
