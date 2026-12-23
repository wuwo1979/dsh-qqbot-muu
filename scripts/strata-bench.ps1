# strata-bench.ps1 -- measure prefill / decode of a Strata profile on this box.
# ASCII only: PowerShell 5 reads .ps1 in the OEM codepage, non-ASCII literals break parsing.
# Usage: powershell -NoProfile -File F:\qqbot\scripts\strata-bench.ps1 -Profile <json> -Tag A
param(
  [string]$Profile = "",
  [string]$Tag = "A",
  [int[]]$Tokens = @(4000, 32000, 120000),
  [switch]$SkipPrefill
)
# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
# param() 里拿不到 $QQBOT_ROOT，默认值在这里补
$pkgProfile = "$QQBOT_ROOT\services\compute\strata-qwen4-ud-fast.json"
if (-not $Profile) { $Profile = $pkgProfile }
# Never hand the packaged profile to the engine: it resolves <STRATA:control>/<REPO>
# in place. Work on a runtime copy under LOCALAPPDATA instead.
if ([IO.Path]::GetFullPath($Profile) -eq [IO.Path]::GetFullPath($pkgProfile)) {
  $runtimeDir = Join-Path $env:LOCALAPPDATA "qqbot\strata-runtime"
  $runtimeFile = Join-Path $runtimeDir "strata-qwen4-ud-fast.json"
  New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null
  Copy-Item -LiteralPath $pkgProfile -Destination $runtimeFile -Force
  $py = if ($env:QQBOT_PY) { $env:QQBOT_PY } elseif (Test-Path "$QQBOT_ROOT\.venv-draw\Scripts\python.exe") { "$QQBOT_ROOT\.venv-draw\Scripts\python.exe" } else { "python" }
  if (Test-Path "$QQBOT_ROOT\services\portable-profile.py") { & $py "$QQBOT_ROOT\services\portable-profile.py" $runtimeFile | Out-Null }
  $Profile = $runtimeFile
}
$ErrorActionPreference = "Stop"
$Root = "C:\Users\Administrator\AppData\Local\Strata\components\control\0.1.74.4"
$Py   = Join-Path $Root "python\python.exe"
$Sp   = Join-Path $Root "strata.py"
$Log  = "$QQBOT_ROOT\logs\strata-qwen4-ud.log"
$Out  = "$QQBOT_ROOT\logs\bench-$Tag.json"
$Tmp  = Join-Path $env:TEMP "strata-bench-prompt.json"
$Unit = "The quick brown fox jumps over the lazy dog while the benchmark reads a long prompt. "

function Stop-Engine {
  $c = Get-NetTCPConnection -State Listen -LocalPort 8180 -ErrorAction SilentlyContinue
  if ($c) {
    taskkill /f /t /pid $c.OwningProcess 2>&1 | Out-Null
    Start-Sleep -Seconds 6
  }
}

function Start-Engine {
  Stop-Engine
  $argv = @($Sp, "serve", "--profile", $Profile, "--host", "127.0.0.1", "--port", "8180")
  $quoted = ($argv | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }) -join ' '
  $cmdline = '"' + $Py + '" ' + $quoted
  Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmdline } | Out-Null
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Seconds 5
    if (Get-NetTCPConnection -State Listen -LocalPort 8180 -ErrorAction SilentlyContinue) { return $true }
  }
  return $false
}

function Last-PromptStat {
  $tail = Get-Content $Log -Tail 40 -ErrorAction SilentlyContinue
  $line = $tail | Where-Object { $_ -match 'prompt (\d+) tokens = (\d+) reused \+ (\d+) read in (\d+) ms \(([\d.]+) tok/s\)' } | Select-Object -Last 1
  if (-not $line) { return $null }
  $null = $line -match 'prompt (\d+) tokens = (\d+) reused \+ (\d+) read in (\d+) ms \(([\d.]+) tok/s\)'
  return [pscustomobject]@{
    prompt_tokens = [int]$Matches[1]
    reused        = [int]$Matches[2]
    prefill_ms    = [int]$Matches[4]
    prefill_tps   = [double]$Matches[5]
  }
}

if (-not (Start-Engine)) { Write-Output "ENGINE FAILED TO START"; exit 1 }

$warm = '{"model":"qwen4-35b-a3b-ud-fast","messages":[{"role":"user","content":"hi"}],"max_tokens":1,"stream":false}'
[IO.File]::WriteAllText($Tmp, $warm, [Text.UTF8Encoding]::new($false))
& curl.exe -s -m 300 -H "content-type: application/json" --data-binary "@$Tmp" http://127.0.0.1:8180/v1/chat/completions | Out-Null

$results = @()

# decode check: 128 tokens from a tiny prompt; the engine log prints "128 generated in X ms (Y tok/s)"
if ($true) {
  $dec = '{"model":"qwen4-35b-a3b-ud-fast","messages":[{"role":"user","content":"Write numbers 1 to 60 separated by commas."}],"max_tokens":128,"stream":false,"enable_thinking":false}'
  [IO.File]::WriteAllText($Tmp, $dec, [Text.UTF8Encoding]::new($false))
  & curl.exe -s -m 600 -H "content-type: application/json" --data-binary "@$Tmp" http://127.0.0.1:8180/v1/chat/completions | Out-Null
  Start-Sleep -Seconds 1
  $dl = Get-Content $Log -Tail 20 | Where-Object { $_ -match '\d+ generated in \d+ ms \(([\d.]+) tok/s\)' } | Select-Object -Last 1
  if ($dl) {
    $null = $dl -match '(\d+) generated in (\d+) ms \(([\d.]+) tok/s\)'
    $results += [pscustomobject]@{ profile = $Tag; kind = "decode"; tokens = [int]$Matches[1]; wall_s = 0; prompt_tokens = 0; prefill_ms = [int]$Matches[2]; prefill_tps = [double]$Matches[3] }
    Write-Output ("{0,-4} decode {1} tok in {2} ms = {3} tok/s" -f $Tag, $Matches[1], $Matches[2], $Matches[3])
  }
}

if ($SkipPrefill) {
  $results | ConvertTo-Json -Depth 4 | Set-Content -Path $Out -Encoding UTF8
  Stop-Engine
  Write-Output "written: $Out"
  exit 0
}
foreach ($n in $Tokens) {
  $repeat = [int]([math]::Ceiling(($n * 4.0) / $Unit.Length))
  $body = $Unit * $repeat
  $payload = @{ model = "qwen4-35b-a3b-ud-fast"; messages = @(@{ role = "user"; content = $body + "Reply OK only." }); max_tokens = 1; stream = $false; enable_thinking = $false }
  $json = $payload | ConvertTo-Json -Depth 6 -Compress
  [IO.File]::WriteAllText($Tmp, $json, [Text.UTF8Encoding]::new($false))
  $t = (Measure-Command { & curl.exe -s -m 1200 -H "content-type: application/json" --data-binary "@$Tmp" http://127.0.0.1:8180/v1/chat/completions | Out-Null }).TotalSeconds
  Start-Sleep -Seconds 1
  $st = Last-PromptStat
  $row = [pscustomobject]@{
    profile       = $Tag
    chars         = $body.Length
    wall_s        = [math]::Round($t, 2)
    prompt_tokens = if ($st) { $st.prompt_tokens } else { 0 }
    prefill_ms    = if ($st) { $st.prefill_ms } else { 0 }
    prefill_tps   = if ($st) { $st.prefill_tps } else { 0 }
  }
  $results += $row
  Write-Output ("{0,-4} chars={1,7} wall={2,7}s tokens={3,7} prefill={4,8}ms {5,7} tok/s" -f $row.profile, $row.chars, $row.wall_s, $row.prompt_tokens, $row.prefill_ms, $row.prefill_tps)
}

$results | ConvertTo-Json -Depth 4 | Set-Content -Path $Out -Encoding UTF8
Stop-Engine
Write-Output "written: $Out"
