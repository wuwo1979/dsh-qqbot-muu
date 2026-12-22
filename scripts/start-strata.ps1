# start-strata.ps1 - start the Strata local LLM on 8080 with a VRAM preflight.
#
# Why the preflight: Strata's own log shows the failure mode
#   "a context of 32768 tokens does not fit on this graphics card:
#    only 0.37 GiB is free after the model"
# i.e. if ComfyUI / Ollama / a browser still hold VRAM, the engine refuses to
# start. So we unload them first and refuse early with a readable reason.
#
# Modes:
#   32k   (default) hybrid: experts split VRAM + pinned host RAM, ~26 tok/s
#   fast  shorter context + q4_0 KV + no MTP draft layer: frees ~2.5 GiB VRAM
#   hq    64k context (only if nothing else uses the card)
param([string]$Mode = '32k', [string]$Family = 'qwen36', [string]$Model = 'UD-Q4_K_XL')
# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot

# 2026-12-19: python is discovered, not hardcoded to the author's Anaconda env
$QQBOT_PY = if ($env:QQBOT_PY) { $env:QQBOT_PY }
    elseif (Test-Path "$QQBOT_ROOT\.venv-draw\Scripts\python.exe") { "$QQBOT_ROOT\.venv-draw\Scripts\python.exe" }
    else { "python" }


$ErrorActionPreference = 'Continue'
$Root = "$QQBOT_ROOT"
$LogPath = Join-Path $Root 'logs\strata-launch.log'
$Cli = 'C:\Users\Administrator\AppData\Local\Strata\components\control\0.1.68\bin\strata.cmd'
$Py = '$QQBOT_PY'

function Write-Log([string]$m) {
    try {
        New-Item -ItemType Directory -Force -Path (Split-Path $LogPath) | Out-Null
        Add-Content -Path $LogPath -Value ("[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m) -Encoding UTF8
    } catch { }
}

if (Get-NetTCPConnection -State Listen -LocalPort 8080 -ErrorAction SilentlyContinue) {
    Write-Log 'already listening on 8080, nothing to do'
    exit 0
}
if (-not (Test-Path $Cli)) {
    Write-Log "strata CLI missing: $Cli"
    exit 3
}

# 1) free whatever else holds the card
Write-Log "mode=$Mode -> freeing VRAM (ComfyUI unload + Ollama unload)"
try {
    & $Py (Join-Path $Root 'scripts\vram-free.py') --all --json 2>&1 | ForEach-Object { Write-Log ("vram-free: " + $_) }
} catch {
    Write-Log ("vram-free failed: " + $_.Exception.Message)
}
Start-Sleep -Seconds 3

# 2) read real free VRAM (ComfyUI's /free is async: poll up to 40s)
function Get-FreeVram {
    try {
        $raw = (& nvidia-smi --query-gpu=memory.free --format=csv,noheader,nounits) -join ''
        return [int]($raw.Trim().Split("`r`n")[0].Trim())
    } catch {
        Write-Log ("nvidia-smi failed: " + $_.Exception.Message)
        return 0
    }
}
$free = Get-FreeVram
$deadline = (Get-Date).AddSeconds(40)
while ($free -lt 13000 -and (Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 2
    $free = Get-FreeVram
}
Write-Log "free VRAM = $free MiB"
if ($free -lt 13000) {
    Write-Log "REFUSED: need >= 13000 MiB free for the 35B; close games/browser GPU or stop ComfyUI, then retry"
    exit 2
}

# 3) build the launch line
#    目录已统一到 F:\qqbot\.models\llm\strata（2026-11-27），显式传 --data-dir，
#    免得 Strata 的 app-settings.json 里旧路径把模型指到 F:\Ollama。
#    注意必须用 --data-dir=PATH 形式：空格分隔时 strata.cmd 会丢掉这个值（实测）。
#    2026-11-27 加 -Family / -Model：仓库里现在有两套权重（qwen36=35B A3B 对话/陪伴；
#    coder=Qwen3.8-Flash-Next 125B MoE，代码侧）。strata 一次只服务一个 family，
#    换模型不用改脚本：start-strata.ps1 -Family <family> -Model <model>
#    （family/model 的合法值以 strata.cmd --help / Strata 桌面端「模型」页显示的为准）。
$StrataData = "$QQBOT_ROOT\.models\llm\strata"
$launch = @('launch', '--family', $Family, '--model', $Model,
            "--data-dir=$StrataData",
            '--parallel', '1', '--vision', 'off', '--port', '8080',
            '--no-tui', '--yes', '--tune', 'skip')
switch ($Mode.ToLower()) {
    'fast' { $launch += @('--context', '8k', '--kv', 'q4_0', '--mtp', 'off') }
    'hq'   { $launch += @('--context', '64k') }
    default { $launch += @('--context', '32k') }
}

Write-Log ("strata " + ($launch -join ' '))
& $Cli @launch *>> $LogPath
Write-Log ("strata exited with code " + $LASTEXITCODE)
exit $LASTEXITCODE
