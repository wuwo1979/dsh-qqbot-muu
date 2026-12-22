# Elevated: in the open FAB menu, click "Linear" (linear curve), then dump result
# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
$ErrorActionPreference = 'Continue'
$log = "$QQBOT_ROOT\logs\fc-uia.log"
function L($m) { $n = (Get-Date).ToString('HH:mm:ss'); Add-Content -LiteralPath $log -Value ("[$n] " + $m) -Encoding UTF8 }
trap { L ("TRAP: " + $_.Exception.Message); exit 1 }
L "===== CLICK LINEAR START ====="
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public class W6 {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  public static void Click(int x, int y) { SetCursorPos(x,y); System.Threading.Thread.Sleep(150); mouse_event(0x0002,0,0,0,IntPtr.Zero); System.Threading.Thread.Sleep(70); mouse_event(0x0004,0,0,0,IntPtr.Zero); }
  public static List<string> Ls(uint pid) { var r=new List<string>(); EnumWindows((h,l)=>{ uint q; GetWindowThreadProcessId(h,out q); if(q==pid){ var c=new StringBuilder(256); GetClassNameW(h,c,256); var t=new StringBuilder(256); GetWindowTextW(h,t,256); r.Add(h.ToInt64()+"|"+(IsWindowVisible(h)?1:0)+"|"+c+"|"+t);} return true;}, IntPtr.Zero); return r; }
}
"@
$AE = [System.Windows.Automation.AutomationElement]
$mainH = [IntPtr]::new(524750)
# ensure main window up front
[W6]::ShowWindow($mainH, 5) | Out-Null
[W6]::SetForegroundWindow($mainH) | Out-Null
Start-Sleep -Milliseconds 400
$found = $null
foreach ($w in [W6]::Ls([uint32]24176)) {
  $parts = $w.Split('|')
  if ($parts[1] -ne '1' -or $parts[2] -notlike 'HwndWrapper*' -or $parts[3] -eq 'Fan Control V286 (userConfig.json)') { continue }
  $d = $AE::FromHandle([IntPtr]::new([int64]$parts[0]))
  $kids = $d.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  foreach ($k in $kids) {
    try { $c = $k.Current; if ($c.Name -eq [string]([char]0x7EBF + [char]0x6027)) { $found = $c.BoundingRectangle; L ("found linear text at " + [int]$c.BoundingRectangle.X + "," + [int]$c.BoundingRectangle.Y) } } catch {}
  }
}
if (-not $found) { L "linear item not found (menu closed?)"; exit }
$cx = [int]($found.X + $found.Width/2); $cy = [int]($found.Y + $found.Height/2)
[W6]::Click($cx, $cy)
Start-Sleep -Milliseconds 1500
try {
  $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
  $g = [System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.X, $b.Y, 0, 0, $bmp.Size)
  $fn = "$QQBOT_ROOT\logs\shots\linear-" + (Get-Date -Format 'HHmmss') + ".png"
  $bmp.Save($fn, [System.Drawing.Imaging.ImageFormat]::Png); $g.Dispose(); $bmp.Dispose(); L ("shot -> " + $fn)
} catch { L "shot fail: $($_.Exception.Message)" }
# dump all windows trees (short)
function DumpTree($el, $depth) {
  if ($depth -gt 10) { return }
  $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
  $child = $walker.GetFirstChild($el)
  while ($child -ne $null) {
    try { $c = $child.Current
      if ($c.ControlType.ProgrammaticName -match 'Button|Edit|Text|ComboBox|DataItem|Group|Custom|List|Slider|CheckBox') {
        L ((' ' * ($depth*2)) + $c.ControlType.ProgrammaticName.Replace('ControlType.','') + " | name='" + $c.Name + "' | aid='" + $c.AutomationId + "' | cls='" + $c.ClassName + "' | " + [int]$c.BoundingRectangle.X + "," + [int]$c.BoundingRectangle.Y + " " + [int]$c.BoundingRectangle.Width + "x" + [int]$c.BoundingRectangle.Height)
      }
    } catch {}
    DumpTree $child ($depth+1)
    $child = $walker.GetNextSibling($child)
  }
}
foreach ($w in [W6]::Ls([uint32]24176)) {
  $parts = $w.Split('|')
  if ($parts[1] -eq '1' -and $parts[2] -like 'HwndWrapper*') {
    L ("=== WIN (" + $parts[0] + ") title='" + $parts[3] + "' ===")
    $d = $AE::FromHandle([IntPtr]::new([int64]$parts[0]))
    DumpTree $d 0
  }
}
L "===== CLICK LINEAR END ====="
