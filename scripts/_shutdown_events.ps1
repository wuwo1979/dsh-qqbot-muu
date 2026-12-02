$rows = Get-WinEvent -FilterHashtable @{LogName='System'; Id=1074,109,42,107,6008} -MaxEvents 15 -ErrorAction SilentlyContinue
foreach ($e in $rows) {
    $first = ($e.Message -split "`r?`n")[0]
    Write-Output ("{0} | {1} | {2}" -f $e.TimeCreated.ToString('MM-dd HH:mm:ss'), $e.Id, $first)
}
