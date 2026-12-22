# Elevated: open FAB menu then use SelectionItem/Invoke on the "linear" DataItem
# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
$ErrorActionPreference = 'Continue'
$log = "$QQBOT_ROOT\logs\fc-uia.log"
function L($m) { $n = (Get-Date).ToString('HH:mm:ss'); Add-Content -LiteralPath $log -Value ("[$n] " + $m) -Encoding UTF8 }
trap { L ("TRAP: " + $_.Exception.Message); exit 1 }
L "===== SELECT LINEAR START ====="
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public class W8 {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, IntPtr extra);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  public static void Space() { keybd_event(0x20,0,0,IntPtr.Zero); System.Threading.Thread.Sleep(60); keybd_event(0x20,0,2,IntPtr.Zero); }
  public static void Restore(IntPtr h) { if (IsIconic(h)) ShowWindow(h,9); ShowWindow(h,5); SetForegroundWindow(h); }
  public static List<string> Ls(uint pid) { var r=new List<string>(); EnumWindows((h,l)=>{ uint q; GetWindowThreadProcessId(h,out q); if(q==pid){ var c=new StringBuilder(256); GetClassNameW(h,c,256); var t=new StringBuilder(256); GetWindowTextW(h,t,256); r.Add(h.ToInt64()+"|"+(IsWindowVisible(h)?1:0)+"|"+c+"|"+t);} return true;}, IntPtr.Zero); return r; }
}
"@
$AE = [System.Windows.Automation.AutomationElement]
$mainH = [IntPtr]::new(524750)
[W8]::Restore($mainH); Start-Sleep -Milliseconds 500
$root = $AE::FromHandle($mainH)
$fab = $null
foreach ($e in $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)) { try { $c = $e.Current; if ($c.AutomationId -eq 'PART_Toggle' -and [int]$c.BoundingRectangle.Width -eq 56) { $fab = $e } } catch {} }
if (-not $fab) { L "no fab"; exit }
$fab.SetFocus(); Start-Sleep -Milliseconds 250
[W8]::Space(); Start-Sleep -Milliseconds 1200
$item = $null; $txt = $null
foreach ($w in [W8]::Ls([uint32]24176)) {
  $parts = $w.Split('|')
  if ($parts[1] -ne '1' -or $parts[2] -notlike 'HwndWrapper*' -or $parts[3] -eq 'Fan Control V286 (userConfig.json)') { continue }
  $d = $AE::FromHandle([IntPtr]::new([int64]$parts[0]))
  foreach ($k in $d.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)) {
    try { $c = $k.Current
      if ($c.Name -eq [string]([char]0x7EBF + [char]0x6027)) {
        if ($c.ControlType.ProgrammaticName -eq 'ControlType.Text') { $txt = $k }
        if ($c.ControlType.ProgrammaticName -eq 'ControlType.DataItem') { $item = $k }
      }
    } catch {}
  }
}
if (-not $item) { L "no item"; exit }
$pats = ($item.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName }) -join ','
L ("item patterns: " + $pats)
$ok = $false
foreach ($pn in $item.GetSupportedPatterns()) {
  try {
    if ($pn -eq [System.Windows.Automation.SelectionItemPattern]::Pattern) { $item.GetCurrentPattern($pn).Select(); L "Select() ok"; $ok = $true; break }
    if ($pn -eq [System.Windows.Automation.InvokePattern]::Pattern) { $item.GetCurrentPattern($pn).Invoke(); L "Invoke() ok"; $ok = $true; break }
    if ($pn -eq [System.Windows.Automation.LegacyIAccessiblePattern]::Pattern) { $item.GetCurrentPattern($pn).DoDefaultAction(); L "Legacy DoDefaultAction ok"; $ok = $true; break }
  } catch { L ("pattern " + $pn + " fail: " + $_.Exception.Message) }
}
Start-Sleep -Milliseconds 1500
try {
  $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
  $g = [System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.X, $b.Y, 0, 0, $bmp.Size)
  $fn = "$QQBOT_ROOT\logs\shots\sellin-" + (Get-Date -Format 'HHmmss') + ".png"
  $bmp.Save($fn, [System.Drawing.Imaging.ImageFormat]::Png); $g.Dispose(); $bmp.Dispose(); L ("shot -> " + $fn)
} catch { L "shot fail: $($_.Exception.Message)" }
Copy-Item -LiteralPath 'C:\Program Files (x86)\FanControl\Configurations\userConfig.json' -Destination "$QQBOT_ROOT\logs\cfg-after-linear.json" -Force
L "===== SELECT LINEAR END ====="
