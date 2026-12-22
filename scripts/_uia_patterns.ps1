# Elevated: list supported UIA patterns of key elements + raise window to front
# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
$ErrorActionPreference = 'Continue'
$log = "$QQBOT_ROOT\logs\fc-uia.log"
function L($m) { $n = (Get-Date).ToString('HH:mm:ss'); Add-Content -LiteralPath $log -Value ("[$n] " + $m) -Encoding UTF8 }
trap { L ("TRAP: " + $_.Exception.Message); exit 1 }
L "===== PATTERN PROBE START ====="
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @"
using System; using System.Runtime.InteropServices;
public class Z {
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint f);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  public static void Front(IntPtr h) { ShowWindow(h, 5); SetWindowPos(h, new IntPtr(-1), 0,0,0,0, 0x0001|0x0002|0x0040); SetForegroundWindow(h); }
}
"@
$AE = [System.Windows.Automation.AutomationElement]
$p = Get-Process FanControl -ErrorAction SilentlyContinue | Select-Object -First 1
$h = [IntPtr]::new(524750)
[Z]::Front($h)
Start-Sleep -Milliseconds 500
$root = $AE::FromHandle($h)
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
foreach ($e in $all) {
  try {
    $c = $e.Current
    $isFab = ($c.ControlType.ProgrammaticName -eq 'ControlType.Button' -and [int]$c.BoundingRectangle.Width -eq 56)
    $isAdd = ($c.ControlType.ProgrammaticName -eq 'ControlType.Button' -and [int]$c.BoundingRectangle.Width -eq 24 -and [int]$c.BoundingRectangle.Height -eq 24)
    if ($isFab -or $isAdd) {
      $pats = ($e.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName.Replace('PatternIdentifiers.Pattern','') }) -join ','
      L ("EL " + $c.ControlType.ProgrammaticName + " " + [int]$c.BoundingRectangle.X + "," + [int]$c.BoundingRectangle.Y + " name='" + $c.Name + "' aid='" + $c.AutomationId + "' patterns=" + $pats)
    }
  } catch {}
}
L "===== PATTERN PROBE END ====="
