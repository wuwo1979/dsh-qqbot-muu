# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot

# 2026-12-19: python is discovered, not hardcoded to the author's Anaconda env
$QQBOT_PY = if ($env:QQBOT_PY) { $env:QQBOT_PY }
    elseif (Test-Path "$QQBOT_ROOT\.venv-draw\Scripts\python.exe") { "$QQBOT_ROOT\.venv-draw\Scripts\python.exe" }
    else { "python" }

$ErrorActionPreference = 'Continue'
$log = "$QQBOT_ROOT\logs\fc-probe-cfg.log"
function L($m) { $n = (Get-Date).ToString('HH:mm:ss'); Add-Content -LiteralPath $log -Value ("[$n] " + $m) -Encoding UTF8 }
trap { L ("TRAP: " + $_.Exception.Message); exit 1 }
L "===== APPLY START ====="
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public class WA {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public static List<string> Ls(uint pid) { var r=new List<string>(); EnumWindows((h,l)=>{ uint q; GetWindowThreadProcessId(h,out q); if(q==pid){ var c=new StringBuilder(256); GetClassNameW(h,c,256); var t=new StringBuilder(256); GetWindowTextW(h,t,256); RECT rr; GetWindowRect(h, out rr); r.Add(h.ToInt64()+"|"+(IsWindowVisible(h)?1:0)+"|"+c+"|"+t+"|"+rr.Left+","+rr.Top+","+rr.Right+","+rr.Bottom);} return true;}, IntPtr.Zero); return r; }
  public static void Front(IntPtr h) { if (IsIconic(h)) ShowWindow(h,9); ShowWindow(h,5); SetWindowPos(h,(IntPtr)(-1),0,0,0,0,0x0001|0x0002); SetForegroundWindow(h); }
  public static void Shot(IntPtr h, string path) {
    RECT r; GetWindowRect(h, out r); int w = r.Right-r.Left, ht = r.Bottom-r.Top;
    if (w <= 0 || ht <= 0) { return; }
    var bmp = new System.Drawing.Bitmap(w, ht);
    var g = System.Drawing.Graphics.FromImage(bmp);
    var hdc = g.GetHdc(); PrintWindow(h, hdc, 2); g.ReleaseHdc(hdc); g.Dispose();
    bmp.Save(path, System.Drawing.Imaging.ImageFormat.Png); bmp.Dispose();
  }
}
"@ -ReferencedAssemblies System.Drawing
$py = '$QQBOT_PY'
$args2 = ''
if ($env:FC_PY_ARGS) { $args2 = $env:FC_PY_ARGS }
L ("--- python fc_curves.py " + $args2 + " ---")
$out = & $py "$QQBOT_ROOT\scripts\fc_curves.py" probe 2>&1
foreach ($l in $out) { L ("  " + $l) }
$exe = 'C:\Program Files (x86)\FanControl\FanControl.exe'
L "--- restart fancontrol ---"
Get-Process FanControl -ErrorAction SilentlyContinue | ForEach-Object { L ("  kill " + $_.Id); $_.Kill() }
Start-Sleep -Seconds 3
Start-Process -FilePath $exe -WindowStyle Minimized
Start-Sleep -Seconds 12
Start-Process -FilePath $exe -WindowStyle Minimized
Start-Sleep -Seconds 5
$p = (Get-Process FanControl -ErrorAction SilentlyContinue)[0]
if (-not $p) { L "NOT RUNNING (config load failure?)"; exit 1 }
L ("pid " + $p.Id)
$main = $null
foreach ($w in [WA]::Ls([uint32]$p.Id)) { L ("  win: " + $w); $parts = $w.Split('|'); if ($parts[3] -like 'Fan Control V*') { $main = [IntPtr]::new([int64]$parts[0]) } }
if (-not $main) { L "no main window"; exit 1 }
[WA]::Front($main)
Start-Sleep -Milliseconds 900
try { [WA]::Shot($main, "$QQBOT_ROOT\logs\shots\apply-" + (Get-Date -Format 'HHmmss') + ".png"); L "printwindow ok" } catch { L ("shot fail " + $_.Exception.Message) }
$AE = [System.Windows.Automation.AutomationElement]
$root = $AE::FromHandle($main)
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
L ("descendants: " + $all.Count)
foreach ($e in $all) {
  try {
    $c = $e.Current
    $ct = $c.ControlType.ProgrammaticName.Replace('ControlType.','')
    if ($ct -eq 'Text' -or $ct -eq 'Edit' -or $ct -eq 'DataItem') {
      if ($c.Name.Length -gt 0) {
        $r = $c.BoundingRectangle
        L ($ct + " | '" + $c.Name + "' | " + [int]$r.X + "," + [int]$r.Y + " " + [int]$r.Width + "x" + [int]$r.Height)
      }
    }
  } catch {}
}
L "===== APPLY END ====="
