$ErrorActionPreference = 'SilentlyContinue'
$set = Get-Counter -ListSet 'Thermal Zone Information'
"paths:"
$set.Paths | Select-Object -First 12
"instances:"
$set.Instances
"--- direct ---"
$set.Paths | Select-Object -First 4 | ForEach-Object {
  $s = Get-Counter $_ -MaxSamples 1
  foreach ($c in $s.CounterSamples) { "{0} = {1}" -f $c.Path, $c.CookedValue }
}
