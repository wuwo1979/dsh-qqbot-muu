# Shared by the benchmark and foreground server. Does not start/stop any service.
function Resolve-QQBotStrataProfile([string]$Repo, [string]$Requested) {
    $base = Join-Path $env:LOCALAPPDATA 'Strata\components\control'
    $active = Join-Path $base 'active.json'
    $folder = ''
    if (Test-Path -LiteralPath $active) {
        try { $folder = (Get-Content -LiteralPath $active -Raw | ConvertFrom-Json -ErrorAction Stop).folder }
        catch { $folder = '' }
    }
    $dirs = @(Get-ChildItem -LiteralPath $base -Directory -ErrorAction Stop |
        Where-Object { $_.Name -match '^\d+(\.\d+){1,3}$' } |
        Sort-Object @{Expression={ $_.Name -eq $folder };Descending=$true}, @{Expression={ [version]$_.Name };Descending=$true})
    if (!$dirs.Count) { throw 'Strata control is unavailable.' }
    $control = $dirs[0].FullName
    $python = Join-Path $control 'python\python.exe'
    if (!(Test-Path -LiteralPath $python) -or !(Test-Path -LiteralPath "$control\strata.py")) {
        throw 'Strata control is incomplete. Repair the active Strata installation.'
    }
    $package = Join-Path $Repo 'services\compute\strata-qwen4-ud-fast.json'
    if (!$Requested -or [IO.Path]::GetFullPath($Requested) -eq [IO.Path]::GetFullPath($package)) {
        $Requested = Join-Path $env:LOCALAPPDATA 'qqbot\strata-runtime\strata-qwen4-ud-fast.json'
        $version = & $python -I -B "$Repo\services\portable-profile.py" --prepare $package $Requested
        if ($LASTEXITCODE -ne 0 -or $version -ne $dirs[0].Name) { throw 'Strata profile preparation failed.' }
    }
    if (!(Test-Path -LiteralPath $Requested -PathType Leaf)) { throw 'Missing Strata profile.' }
    return @{Control=$control; File=$Requested}
}
