$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class W {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr h, int x, int y, int w, int ht, bool repaint);
}
"@
$proc = Get-Process -Name 'FanControl' | Select-Object -First 1
$h = $proc.MainWindowHandle
$r = New-Object W+RECT
[void][W]::GetWindowRect($h, [ref]$r)
Write-Output ("hwnd=$h iconic=" + [W]::IsIconic($h) + " visible=" + [W]::IsWindowVisible($h))
Write-Output ("rect L={0} T={1} R={2} B={3}  W={4} H={5}" -f $r.Left,$r.Top,$r.Right,$r.Bottom,($r.Right-$r.Left),($r.Bottom-$r.Top))

# normalise: restore + place on screen
[void][W]::ShowWindow($h, 9)     # SW_RESTORE
[void][W]::MoveWindow($h, 100, 100, 1440, 750, $true)
[void][W]::SetForegroundWindow($h)
Start-Sleep -Milliseconds 1200

[void][W]::GetWindowRect($h, [ref]$r)
Write-Output ("after rect L={0} T={1} R={2} B={3}" -f $r.Left,$r.Top,$r.Right,$r.Bottom)

$root = [System.Windows.Automation.AutomationElement]::FromHandle($h)
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
Write-Output ("descendants now: " + $all.Count)
for ($i = 0; $i -lt [Math]::Min($all.Count, 40); $i++) {
    $e = $all.Item($i)
    Write-Output (($e.Current.ControlType.ProgrammaticName -replace 'ControlType\.','') + ' | ' + $e.Current.Name)
}
