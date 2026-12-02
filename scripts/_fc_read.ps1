$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$proc = Get-Process -Name 'FanControl' -ErrorAction Stop | Select-Object -First 1
$hwnd = $proc.MainWindowHandle
if ($hwnd -eq 0) { Write-Output 'NO_MAIN_WINDOW'; exit 2 }

$root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
Write-Output ("window: " + $root.Current.Name)

$cond = [System.Windows.Automation.Condition]::TrueCondition
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
Write-Output ("descendants: " + $all.Count)

$out = New-Object System.Collections.ArrayList
for ($i = 0; $i -lt $all.Count; $i++) {
    $e = $all.Item($i)
    $n = $e.Current.Name
    if ([string]::IsNullOrWhiteSpace($n)) { continue }
    $t = $e.Current.ControlType.ProgrammaticName
    # capture anything resembling a fan reading or a nick name
    if ($n -match 'RPM|rpm|%') {
        [void]$out.Add(($t -replace 'ControlType\.','') + ' :: ' + $n)
    }
}
Write-Output '--- readings ---'
$out | ForEach-Object { Write-Output $_ }
