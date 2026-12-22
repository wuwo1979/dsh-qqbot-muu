# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
$ErrorActionPreference = 'Continue'
$log = "$QQBOT_ROOT\logs\fc-probe.log"
function L($m) { $n = (Get-Date).ToString('HH:mm:ss'); Add-Content -LiteralPath $log -Value ("[$n] " + $m) -Encoding UTF8 }
trap { L ("TRAP: " + $_.Exception.Message); exit 1 }
L "===== PROBE2 START ====="
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System; using System.Text; using System.Runtime.InteropServices;
public class W10 {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public static System.Collections.Generic.List<string> Ls(uint pid) { var r=new System.Collections.Generic.List<string>(); EnumWindows((h,l)=>{ uint q; GetWindowThreadProcessId(h,out q); if(q==pid){ var c=new StringBuilder(256); GetClassNameW(h,c,256); var t=new StringBuilder(256); GetWindowTextW(h,t,256); RECT rr; GetWindowRect(h, out rr); r.Add(h.ToInt64()+"|"+(IsWindowVisible(h)?1:0)+"|"+c+"|"+t+"|"+rr.Left+","+rr.Top+","+rr.Right+","+rr.Bottom);} return true;}, IntPtr.Zero); return r; }
  public static void Shot(IntPtr h, string path) {
    RECT r; GetWindowRect(h, out r); int w = r.Right-r.Left, ht = r.Bottom-r.Top;
    if (w <= 0 || ht <= 0) { return; }
    var bmp = new System.Drawing.Bitmap(w, ht);
    var g = System.Drawing.Graphics.FromImage(bmp);
    var hdc = g.GetHdc();
    PrintWindow(h, hdc, 2);
    g.ReleaseHdc(hdc); g.Dispose();
    bmp.Save(path, System.Drawing.Imaging.ImageFormat.Png); bmp.Dispose();
  }
}
"@ -ReferencedAssemblies System.Drawing
$AE = [System.Windows.Automation.AutomationElement]
$p = (Get-Process FanControl -ErrorAction SilentlyContinue)[0]
if (-not $p) { L "not running"; exit }
L ("pid " + $p.Id)
$main = $null
foreach ($w in [W10]::Ls([uint32]$p.Id)) { L ("  win: " + $w); $parts = $w.Split('|'); if ($parts[3] -like 'Fan Control V*') { $main = [IntPtr]::new([int64]$parts[0]) } }
if (-not $main) { L "no main"; exit }
try { [W10]::Shot($main, "$QQBOT_ROOT\logs\shots\pw-" + (Get-Date -Format 'HHmmss') + ".png"); L "printwindow ok" } catch { L ("shot fail " + $_.Exception.Message) }
$root = $AE::FromHandle($main)
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
L ("descendants: " + $all.Count)
$i = 0
foreach ($e in $all) {
  $i++
  if ($i -gt 700) { break }
  try {
    $c = $e.Current
    $ct = $c.ControlType.ProgrammaticName.Replace('ControlType.','')
    if ($ct -eq 'Pane' -or $ct -eq 'Group' -or $ct -eq 'Custom') { if ($c.Name.Length -eq 0 -and $c.AutomationId.Length -eq 0) { continue } }
    $r = $c.BoundingRectangle
    L ($ct + " | n='" + $c.Name + "' | aid='" + $c.AutomationId + "' | cls=" + $c.ClassName + " | " + [int]$r.X + "," + [int]$r.Y + " " + [int]$r.Width + "x" + [int]$r.Height)
  } catch {}
}
L "===== PROBE2 END ====="
