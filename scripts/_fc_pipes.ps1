$ErrorActionPreference = 'Continue'
Write-Output "=== pipes matching fan/lhm/hwinfo ==="
try {
    $pipes = [System.IO.Directory]::GetFiles('\\.\pipe\')
    foreach ($p in $pipes) {
        $n = $p.Substring($p.LastIndexOf('\') + 1)
        if ($n -match 'fan|Fan|LHM|hwinfo|HWiNFO|afterburner|FanControl') { Write-Output $n }
    }
} catch { Write-Output ("pipe enum failed: " + $_.Exception.Message) }

Write-Output "=== total pipes ==="
try { Write-Output ([System.IO.Directory]::GetFiles('\\.\pipe\')).Count } catch {}

Write-Output "=== fancontrol exe path / cmdline ==="
Get-CimInstance Win32_Process -Filter "ProcessId=26172" | Select-Object ProcessId,Name,ExecutablePath,CommandLine | Format-List
