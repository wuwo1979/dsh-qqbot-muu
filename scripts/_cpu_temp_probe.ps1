$ErrorActionPreference = 'SilentlyContinue'
"--- Get-Counter thermal zone ---"
try {
  $s = Get-Counter '\Thermal Zone Information(*)\Temperature' -MaxSamples 1
  foreach ($c in $s.CounterSamples) {
    $c -join ''
    "{0} = {1}" -f $c.Path, $c.CookedValue
  }
} catch { "Get-Counter failed: $($_.Exception.Message)" }

"--- High Precision Temperature ---"
try {
  $s2 = Get-Counter '\Thermal Zone Information(*)\High Precision Temperature' -MaxSamples 1
  foreach ($c in $s2.CounterSamples) { "{0} = {1}" -f $c.Path, $c.CookedValue }
} catch { "HPT failed: $($_.Exception.Message)" }

"--- WMI MSAcpi ---"
try {
  Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature |
    ForEach-Object { "zone {0} = {1} K" -f $_.InstanceName, ($_.CurrentTemperature / 10.0) }
} catch { "MSAcpi failed: $($_.Exception.Message)" }

"--- perf counter categories ---"
(Get-Counter -ListSet * | Where-Object { $_.CounterSetName -match 'Thermal|Processor Information' }) |
  ForEach-Object { $_.CounterSetName }
