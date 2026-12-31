@echo off
setlocal EnableExtensions EnableDelayedExpansion
chcp 936 >nul

REM ############################################################################
REM #  boot-tasks.cmd    one-shot boot routine for this machine (the only place that decides it)
REM #
REM #  Callers
REM #    - scheduled task QQBootWake: daily 07:30, WakeToRun=true, wakes the box from S4
REM #    - the same task with AtLogOn, so a manual logon also runs it once
REM #    - manual: cmd /c %QQBOT_ROOT%\scripts\boot-tasks.cmd
REM #
REM #  Hard requirement: steps [3.5] and [4.5] run in strict order, see notes there
REM #    [1]  start marker / begin log
REM #    [2]  network: wait for a usable IPv4 -> logs\boot.log + data\net\last-ip.txt
REM #    [3]  services: localai(8188) / gateway(8090) / draw(8199)
REM #         all three use the platform probe and append their own log lines
REM #    [3.5] << set up the SSH tunnel >>
REM #    [4]  qq-whitelist.cmd (QQ whitelist login); writes "skipped" if it already ran
REM #    [4.5] << download the required model files >>
REM #    [4.6] resume the Coder model download: drops .part files, strata install each
REM #    [5]  finish marker + total elapsed time
REM #
REM #  Conventions
REM #    - one log file: %QQBOT_ROOT%\logs\boot.log; use only %date% for the date, no
REM #      non-ASCII in log lines. cmd writes GBK, PowerShell writes UTF-8; do not mix.
REM #    - never call pause or anything that waits for a key
REM #    - every step that can fail must still add one line to the log
REM #    - this file is saved as GBK (cp936); qq-whitelist.cmd is UTF-8 + chcp 65001,
REM #      so do not chcp 936 here or it breaks
REM #
REM #  qq-whitelist exit codes (pass-through)
REM #      0 ok / 10 need login / 20 network down / 30 credential missing / 40 fetch failed
REM ############################################################################

REM 2026-12-19: repo root derived from this file's location (no author-machine drive letter)
if not defined QQBOT_ROOT for %%I in ("%~dp0..") do set "QQBOT_ROOT=%%~fI"

REM 2026-12-19: python is discovered, not hardcoded to the author's Anaconda env
if not defined QQBOT_PY if exist "%QQBOT_ROOT%\.venv-draw\Scripts\python.exe" set "QQBOT_PY=%QQBOT_ROOT%\.venv-draw\Scripts\python.exe"
if not defined QQBOT_PY set "QQBOT_PY=python"

if not defined QQBOT_PYW if exist "%QQBOT_ROOT%\.venv-draw\Scripts\pythonw.exe" set "QQBOT_PYW=%QQBOT_ROOT%\.venv-draw\Scripts\pythonw.exe"
REM 2026-12-19: repo root = walk up from this script dir until config\ and scripts\ exist
if defined QQBOT_ROOT goto :qqbot_root_ok
set "_QQR=0"
pushd "%~dp0" >nul 2>&1
:qqbot_find_root
if exist "config\" if exist "scripts\" goto :qqbot_root_ok_cd
set /a _QQR+=1
if %_QQR% GEQ 5 goto :qqbot_root_ok_cd
pushd ".." >nul 2>&1
goto :qqbot_find_root
:qqbot_root_ok_cd
set "QQBOT_ROOT=%CD%"
popd >nul 2>&1
if exist "%QQBOT_ROOT%\config" goto :qqbot_root_ok
set "QQBOT_ROOT=%~dp0."
for %%I in ("%QQBOT_ROOT%") do set "QQBOT_ROOT=%%~fI"
:qqbot_root_ok
REM node: PATH first, then the usual install roots
if not defined QQBOT_NODE where node >nul 2>&1 && set "QQBOT_NODE=node"
if not defined QQBOT_NODE for %%N in ("%ProgramFiles%\nodejs\node.exe" "%ProgramFiles(x86)%\nodejs\node.exe" "%LOCALAPPDATA%\Programs\nodejs\node.exe") do if not defined QQBOT_NODE if exist "%%~N" set "QQBOT_NODE=%%~N"
if not defined QQBOT_NODE if exist "C:\Program Files\nodejs\node.exe" set "QQBOT_NODE=C:\Program Files\nodejs\node.exe"
if not defined QQBOT_NODE set "QQBOT_NODE=node"
REM python: env var, then the bundled venv, then PATH
if not defined QQBOT_PY if exist "%QQBOT_ROOT%\.venv-draw\Scripts\python.exe" set "QQBOT_PY=%QQBOT_ROOT%\.venv-draw\Scripts\python.exe"
if not defined QQBOT_PY set "QQBOT_PY=python"
if not defined QQBOT_PYW if exist "%QQBOT_ROOT%\.venv-draw\Scripts\pythonw.exe" set "QQBOT_PYW=%QQBOT_ROOT%\.venv-draw\Scripts\pythonw.exe"
if not defined QQBOT_PYW set "QQBOT_PYW=pythonw"
set "QROOT=%QQBOT_ROOT%"
set "LOG=%QQBOT_ROOT%\logs\boot.log"
set "NETDIR=%QQBOT_ROOT%\data\net"
set "PYW=%QQBOT_PYW%"
if not defined PY set "PY=%QQBOT_PY%"

if not exist "%QQBOT_ROOT%\logs" mkdir "%QQBOT_ROOT%\logs" >nul 2>&1
if not exist "%NETDIR%" mkdir "%NETDIR%" >nul 2>&1

REM ==========================================================================
REM [1] 
REM ==========================================================================
set "TS="
set "T0="
for /f "delims=" %%t in ('powershell -NoProfile -Command "(Get-Date).ToString('yyyy-MM-dd HH:mm:ss')"') do set "TS=%%t"
for /f "delims=" %%e in ('powershell -NoProfile -Command "[int][double]::Parse((Get-Date -UFormat %%s))"') do set "T0=%%e"
if "%TS%"=="" set "TS=%date% %time%"

call :log "================ BOOT START ================"
call :log "HOST=%COMPUTERNAME% USER=%USERNAME% TS=%TS%"

REM ==========================================================================
REM [2] network: wait for stu-xdwlan (campus wifi) or the default route
REM ==========================================================================
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0boot-net-qq.ps1"
set "IP=none"
set "IPSRC=none"
for /f "tokens=1,2 delims=|" %%a in ('powershell -NoProfile -ExecutionPolicy Bypass -File "%QQBOT_ROOT%\scripts\get-ipv4.ps1"') do (
    set "IP=%%a"
    set "IPSRC=%%b"
)
if "%IP%"=="" set "IP=none"
if "%IPSRC%"=="" set "IPSRC=none"
>"%NETDIR%\last-ip.txt" echo %IP%
call :log "NET ip=%IP% src=%IPSRC%"

REM ==========================================================================
REM [3] services: start + probe
REM     localai : http://127.0.0.1:8188/health
REM     gateway : http://127.0.0.1:8090/healthz
REM     compute : http://127.0.0.1:8199/
REM ==========================================================================
call :log "--- [3] services ---"

REM ---- 3.1 localai ----
call :portup 8188
if "!PORTUP!"=="1" (
    call :log "SVC localai: already listening on 8188, skip start"
) else (
    call :log "SVC localai: start services\localai\start_localai.bat (hidden)"
    powershell -NoProfile -Command "Start-Process -FilePath 'cmd.exe' -ArgumentList '/c','%QQBOT_ROOT%\services\localai\start_localai.bat' -WorkingDirectory '%QQBOT_ROOT%\services\localai' -WindowStyle Hidden -RedirectStandardOutput '%QQBOT_ROOT%\logs\localai.boot.out.log' -RedirectStandardError '%QQBOT_ROOT%\logs\localai.boot.err.log'"
)
call :probe "http://127.0.0.1:8188/health" localai 15

REM ---- 3.2  ----
call :portup 8090
if "!PORTUP!"=="1" (
    call :log "SVC gateway: already listening on 8090, skip start"
) else (
    call :log "SVC gateway: start %PYW% services\gateway\app.py (hidden)"
    powershell -NoProfile -Command "Start-Process -FilePath '%PYW%' -ArgumentList '%QQBOT_ROOT%\services\gateway\app.py' -WorkingDirectory '%QQBOT_ROOT%\services\gateway' -WindowStyle Hidden -RedirectStandardOutput '%QQBOT_ROOT%\logs\gateway.boot.out.log' -RedirectStandardError '%QQBOT_ROOT%\logs\gateway.boot.err.log'"
)
call :probe "http://127.0.0.1:8090/healthz" gateway 12

REM ---- 3.3  ----
call :portup 8199
if "!PORTUP!"=="1" (
    call :log "SVC compute: already listening on 8199, skip start"
) else (
    call :log "SVC compute: start %PYW% services\compute\panel.py (hidden)"
    powershell -NoProfile -Command "Start-Process -FilePath '%PYW%' -ArgumentList '%QQBOT_ROOT%\services\compute\panel.py' -WorkingDirectory '%QQBOT_ROOT%\services\compute' -WindowStyle Hidden -RedirectStandardOutput '%QQBOT_ROOT%\logs\compute.boot.out.log' -RedirectStandardError '%QQBOT_ROOT%\logs\compute.boot.err.log'"
)
call :probe "http://127.0.0.1:8199/" compute 12

REM ---- 3.4 ComfyUI (8191) ----
call :portup 8191
if "!PORTUP!"=="1" (
    call :log "SVC comfyui: already listening on 8191, skip start"
) else (
    call :log "SVC comfyui: launch services\comfyui\start_comfyui_8191.vbs (hidden)"
    wscript.exe //nologo "%QQBOT_ROOT%\services\comfyui\start_comfyui_8191.vbs"
)
call :probe "http://127.0.0.1:8191/system_stats" comfyui 30

REM ---- 3.45 Strata local LLM (8080) ----
REM      On-demand only: the 35B holds ~20 GB of VRAM, which would evict ComfyUI
REM      (image/video). Create an empty config\autostart-strata.flag to opt in.
call :portup 8080
if "!PORTUP!"=="1" (
    call :log "SVC strata: already listening on 8080, skip start"
) else (
    if exist "%QQBOT_ROOT%\config\autostart-strata.flag" (
        call :log "SVC strata: opt-in flag found, launch scripts\start-strata.vbs"
        wscript.exe //nologo "%QQBOT_ROOT%\scripts\start-strata.vbs"
    ) else (
        call :log "SVC strata: on-demand only, skipped (no config\autostart-strata.flag)"
    )
)
call :probe "http://127.0.0.1:8080/v1/models" strata 5

REM ---- 3.5 Control panel (8197) ----
call :portup 8197
if "!PORTUP!"=="1" (
    call :log "SVC panel: already listening on 8197"
) else (
    call :log "SVC panel: launch services\control\start_panel.vbs (hidden)"
    wscript.exe //nologo "%QQBOT_ROOT%\services\control\start_panel.vbs"
)
call :probe "http://127.0.0.1:8197/api/status" panel 10

REM ==========================================================================
REM [3.5] << set up the SSH tunnel; reads the tunnel config >>
REM         call :portup 8000
REM         if "!PORTUP!"=="1" (call :log "SVC xxx: already up") else (
REM             powershell -NoProfile -Command "Start-Process -FilePath '<program path>' -WindowStyle Hidden"
REM         )
REM         call :probe "http://127.0.0.1:8000/health" xxx 10
REM     a failed probe only writes PROBE ... code=ERR to the log and moves on >>
REM ==========================================================================

REM ==========================================================================
REM [4] qq-whitelist.cmd; if it already ran this boot, log =skipped
REM     its own log: %QQBOT_ROOT%\logs\qq-whitelist.log
REM     its stdout goes to logs\qq-whitelist.stdout.log so it cannot pollute boot.log
REM ==========================================================================
call :log "--- [4] qq-whitelist ---"
if exist "%QQBOT_ROOT%\scripts\qq-whitelist.cmd" (
    call :log "qq-whitelist: running (--headless)"
    call "%QQBOT_ROOT%\scripts\qq-whitelist.cmd" --headless >>"%QQBOT_ROOT%\logs\qq-whitelist.stdout.log" 2>&1
    set "WRC=!errorlevel!"
    chcp 936 >nul
    call :log "qq-whitelist: rc=!WRC!"
    if not "!WRC!"=="0" call :log "qq-whitelist: NONZERO rc=!WRC! :: see logs\qq-whitelist.log (10=need login, 20=element missing, 30=readback fail, 40=network)"
) else (
    call :log "qq-whitelist: skipped (not found: %QQBOT_ROOT%\scripts\qq-whitelist.cmd)"
)

REM ==========================================================================
REM [4.5] << download the required model files (same-named dir check) >>
REM ==========================================================================

REM ==========================================================================
REM [4.6] resume the Coder model download: strata / modelscope
REM
REM   model dir placeholder, do not create it:
REM       <model dir>\models\coder-IQ1_M\*.part
REM       <model dir>\models\coder-IQ1_M\*.part.chunks
REM   check: a running strata.py install owns the same .part
REM   if there is no .part left, nothing to do
REM   do not start resume-coder.cmd here (it writes logs\coder-download.log)
REM   the platform already runs it at boot; this step only reports status
REM ==========================================================================
call :log "--- [4.6] coder model resume ---"
set "CODERDIR=%QQBOT_ROOT%\.models\llm\strata\models\coder-IQ1_M"
set "RESUMER=%QQBOT_ROOT%\scripts\resume-coder.cmd"
set "CODERLOG=%QQBOT_ROOT%\logs\coder-download.log"
set "HASPART=0"
if exist "!CODERDIR!\*.part" set "HASPART=1"
if exist "!CODERDIR!\*.part.chunks" set "HASPART=1"
if "!HASPART!"=="0" (
    call :log "coder: no .part under !CODERDIR! :: skip (complete or never started)"
) else if not exist "!RESUMER!" (
    call :log "coder: .part exists but resume-coder.cmd missing :: skip"
) else (
    set "CDLTMP=%QQBOT_ROOT%\logs\_cdlrun.txt"
    powershell -NoProfile -Command "if (Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*strata.py*install*' }) { '1' } else { '0' }" > "!CDLTMP!" 2>nul
    set "CDLRUN=0"
    if exist "!CDLTMP!" set /p CDLRUN=<"!CDLTMP!"
    if "!CDLRUN!"=="" set "CDLRUN=0"
    if "!CDLRUN!"=="1" (
        call :log "coder: strata install already running :: skip"
    ) else (
        call :log "coder: found .part :: launch resume (hidden)"
        powershell -NoProfile -Command "Start-Process -FilePath 'cmd.exe' -ArgumentList '/c','%QQBOT_ROOT%\scripts\resume-coder.cmd' -WindowStyle Hidden"
        call :log "coder: resume launched, log=%QQBOT_ROOT%\logs\coder-download.log"
    )
)

REM ==========================================================================
REM Optional paired X21A audit after network startup. Never acquire QQ ownership.
if exist "%QROOT%\secrets\muu-pc\pair.json" if exist "%QROOT%\scripts\x21a.mjs" (
    powershell -NoProfile -Command "Start-Process -WindowStyle Hidden -WorkingDirectory $env:QROOT -FilePath $env:QQBOT_NODE -ArgumentList 'scripts/x21a.mjs resume' -RedirectStandardOutput (Join-Path $env:QROOT 'logs/x21a-resume.log') -RedirectStandardError (Join-Path $env:QROOT 'logs/x21a-resume.err')"
    call :log "X21A audit launch rc=!errorlevel!"
)
REM [5] finish marker + total elapsed time
REM ==========================================================================
set "T1="
set "TS1="
for /f "delims=" %%e in ('powershell -NoProfile -Command "[int][double]::Parse((Get-Date -UFormat %%s))"') do set "T1=%%e"
for /f "delims=" %%t in ('powershell -NoProfile -Command "(Get-Date).ToString('yyyy-MM-dd HH:mm:ss')"') do set "TS1=%%t"
set "ELAPSED=?"
if not "%T0%"=="" if not "%T1%"=="" set /a ELAPSED=T1-T0
if "%TS1%"=="" set "TS1=%date% %time%"
call :log "--- [5] summary ---"
call :log "BOOT END ts=%TS1% elapsed=%ELAPSED%s"
call :log "================ BOOT END ================"
endlocal & exit /b 0


REM ############################################################################
REM #  cleanup: delete the temp file
REM ############################################################################

:log
set "DT="
set "D1="
set "D2="
for /f "tokens=1,2" %%a in ("%date%") do (
    set "D1=%%a"
    set "D2=%%b"
)
REM %date% on a zh system looks like 2026/11/25 -> containing '/' (format varies)
if defined D1 if not "%D1:/=%"=="%D1%" set "DT=%D1%"
if not defined DT if defined D2 set "DT=%D2%"
>>"%LOG%" echo [%DT% %time%] %~1
exit /b 0

:nap
REM %1 = seconds to wait; if no timeout.exe, fall back to Start-Sleep
if "%~1"=="" (
    powershell -NoProfile -Command "Start-Sleep -Seconds 2" >nul 2>&1
) else (
    powershell -NoProfile -Command "Start-Sleep -Seconds %~1" >nul 2>&1
)
exit /b 0

:portup
REM %1 = port -> PORTUP=1 if listening / 0 if not
set "PORTUP=0"
for /f "delims=" %%p in ('powershell -NoProfile -Command "if (Get-NetTCPConnection -LocalPort %~1 -State Listen -ErrorAction SilentlyContinue) { '1' } else { '0' }"') do set "PORTUP=%%p"
exit /b 0

:probe
REM %1=url  %2=name  %3=log path; retry 3s per attempt
set "PURL=%~1"
set "PNAME=%~2"
set "PTRY=%~3"
if "%PTRY%"=="" set "PTRY=10"
set "PCODE=ERR"
for /l %%n in (1,1,%PTRY%) do (
    if "!PCODE!"=="ERR" (
        for /f "delims=" %%S in ('powershell -NoProfile -Command "try{(Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 -Uri '%PURL%').StatusCode}catch{'ERR'}"') do set "PCODE=%%S"
        if "!PCODE!"=="ERR" call :nap 2
    )
)
call :log "PROBE %PNAME% url=%PURL% code=!PCODE! tries=%PTRY%"
exit /b 0
