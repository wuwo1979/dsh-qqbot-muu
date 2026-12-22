# Elevated: open FAB menu (SPACE) then click "Linear", dump result + snapshot config
# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
$ErrorActionPreference = 'Continue'
$log = "$QQBOT_ROOT\logs\fc-uia.log"
function L($m) { $n = (Get-Date).ToString('HH:mm:ss'); Add-Content -LiteralPath $log -Value ("[$n] " + $m) -Encoding UTF8 }
trap { L ("TRAP: " + $_.Exception.Message); exit 1 }
L "===== ADD LINEAR START ====="
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public class W7 {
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
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, IntPtr extra);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  public static void Click(int x, int y) { SetCursorPos(x,y); System.Threading.Thread.Sleep(150); mouse_event(0x0002,0,0,0,IntPtr.Zero); System.Threading.Thread.Sleep(70); mouse_event(0x0004,0,0,0,IntPtr.Zero); }
  public static void Space() { keybd_event(0x20,0,0,IntPtr.Zero); System.Threading.Thread.Sleep(60); keybd_event(0x20,0,2,IntPtr.Zero); }
  public static void Restore(IntPtr h) { if (IsIconic(h)) ShowWindow(h,9); ShowWindow(h,5); SetForegroundWindow(h); }
  public static List<string> Ls(uint pid) { var r=new List<string>(); EnumWindows((h,l)=>{ uint q; GetWindowThreadProcessId(h,out q); if(q==pid){ var c=new StringBuilder(256); GetClassNameW(h,c,256); var t=new StringBuilder(256); GetWindowTextW(h,t,256); r.Add(h.ToInt64()+"|"+(IsWindowVisible(h)?1:0)+"|"+c+"|"+t);} return true;}, IntPtr.Zero); return r; }
}
"@
$AE = [System.Windows.Automation.AutomationElement]
$mainH = [IntPtr]::new(524750)
[W7]::Restore($mainH); Start-Sleep -Milliseconds 500
$root = $AE::FromHandle($mainH)
function FindFab { $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition); foreach ($e in $all) { try { $c = $e.Current; if ($c.AutomationId -eq 'PART_Toggle' -and [int]$c.BoundingRectangle.Width -eq 56) { return $e } } catch {} }; return $null }
$fab = FindFab
if (-not $fab) { L "no fab"; exit }
$fab.SetFocus()
Start-Sleep -Milliseconds 250
[W7]::Space()
Start-Sleep -Milliseconds 900
# locate 线性 in popup
$target = $null
foreach ($w in [W7]::Ls([uint32]24176)) {
  $parts = $w.Split('|')
  if ($parts[1] -ne '1' -or $parts[2] -notlike 'HwndWrapper*' -or $parts[3] -eq 'Fan Control V286 (userConfig.json)') { continue }
  $d = $AE::FromHandle([IntPtr]::new([int64]$parts[0]))
  $kids = $d.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  foreach ($k in $kids) { try { $c = $k.Current; if ($c.Name -eq [string]([char]0x7EBF + [char]0x6027) -and $c.ControlType.ProgrammaticName -eq 'ControlType.Text') { $target = $c.BoundingRectangle } } catch {} }
}
if (-not $target) { L "menu not found after SPACE"; exit }
L ("click 线性 at " + [int]$target.X + "," + [int]$target.Y)
[W7]::Click([int]($target.X + $target.Width/2), [int]($target.Y + $target.Height/2))
Start-Sleep -Milliseconds 1500
try {
  $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
  $g = [System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.X, $b.Y, 0, 0, $bmp.Size)
  $fn = "$QQBOT_ROOT\logs\shots\linear-" + (Get-Date -Format 'HHmmss') + ".png"
  $bmp.Save($fn, [System.Drawing.Imaging.ImageFormat]::Png); $g.Dispose(); $bmp.Dispose(); L ("shot -> " + $fn)
} catch { L "shot fail: $($_.Exception.Message)" }
Copy-Item -LiteralPath 'C:\Program Files (x86)\FanControl\Configurations\userConfig.json' -Destination "$QQBOT_ROOT\logs\cfg-after-linear.json" -Force
L "config snapshot -> F:\qqbot\logs\cfg-after-linear.json"
function DumpTree($el, $depth) {
  if ($depth -gt 10) { return }
  $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
  $child = $walker.GetFirstChild($el)
  while ($child -ne $null) {
    try { $c = $child.Current
      if ($c.ControlType.ProgrammaticName -match 'Button|Edit|Text|ComboBox|DataItem|Group|Custom|CheckBox') {
        L ((' ' * ($depth*2)) + $c.ControlType.ProgrammaticName.Replace('ControlType.','') + " | name='" + $c.Name + "' | aid='" + $c.AutomationId + "' | cls='" + $c.ClassName + "' | " + [int]$c.BoundingRectangle.X + "," + [int]$c.BoundingRectangle.Y + " " + [int]$c.BoundingRectangle.Width + "x" + [int]$c.BoundingRectangle.Height)
      }
    } catch {}
    DumpTree $child ($depth+1)
    $child = $walker.GetNextSibling($child)
  }
}
foreach ($w in [W7]::Ls([uint32]24176)) {
  $parts = $w.Split('|')
  if ($parts[1] -eq '1' -and $parts[2] -like 'HwndWrapper*') {
    L ("=== WIN (" + $parts[0] + ") title='" + $parts[3] + "' ===")
    $d = $AE::FromHandle([IntPtr]::new([int64]$parts[0]))
    DumpTree $d 0
  }
}
L "===== ADD LINEAR END ====="
