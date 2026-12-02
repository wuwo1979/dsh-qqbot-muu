$ErrorActionPreference='Stop'
$dir='C:\Users\Public\_lhm'
$handler=[System.ResolveEventHandler]{ param($s,$e); $n=(New-Object System.Reflection.AssemblyName($e.Name)).Name; $c=Join-Path $dir ($n+'.dll'); if(Test-Path $c){return [System.Reflection.Assembly]::Load([System.IO.File]::ReadAllBytes($c))}; return $null }
[System.AppDomain]::CurrentDomain.add_AssemblyResolve($handler)
$a=[System.Reflection.Assembly]::Load([System.IO.File]::ReadAllBytes((Join-Path $dir 'LibreHardwareMonitorLib.dll')))
$ct=$a.GetType('LibreHardwareMonitor.Hardware.Computer')
$comp=[Activator]::CreateInstance($ct)
foreach($p in 'IsCpuEnabled','IsGpuEnabled','IsMotherboardEnabled'){ $pp=$ct.GetProperty($p); if($pp){$pp.SetValue($comp,$true)} }
$ct.GetMethod('Open').Invoke($comp,$null)
Start-Sleep -Seconds 3
$list=$ct.GetProperty('Hardware').GetValue($comp)
Write-Host ("hardware count = " + $list.Count)
foreach($hw in $list){
  $t=$hw.GetType()
  $ht=$t.GetProperty('HardwareType').GetValue($hw)
  Write-Host ("  raw=[" + $ht + "] str=[" + [string]$ht + "] name=" + $t.GetProperty('Name').GetValue($hw))
}
