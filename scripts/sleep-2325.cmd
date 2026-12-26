@echo off
REM ============================================================
REM  23:25 hibernate into S4.
REM  Scheduled task: QQSleep2325, daily 23:25, runs as the logged-on
REM  user (InteractiveToken) so shutdown /h sees the user session.
REM
REM  Why hibernate instead of shutdown:
REM    /s -> S5. In S5 only 5VSB survives, and a WakeToRun timer that
REM    fires a few seconds before the box reaches S5 never runs.
REM    A BIOS RTC alarm is the only way out of S5 and most dorm boards
REM    have no such alarm wired. S4 writes RAM to hiberfil.sys, so the
REM    ACPI wake timer survives and 07:30 QQBootWake still fires.
REM
REM  Prerequisites (install-schedule-tasks.ps1 sets both):
REM    powercfg /hibernate on      -> creates hiberfil.sys
REM    powercfg RTCWAKE = 1        -> wake timers enabled
REM
REM  All decisions live in scripts\sleep-choice.ps1 (single source of
REM  truth). This file only runs it and acts on the answer, so the
REM  23:20 reminder, the skip button and this script cannot disagree.
REM
REM  ASCII only on purpose: log lines used to be garbled under cp936.
REM ============================================================
setlocal DisableDelayedExpansion
REM 2026-12-19: repo root derived from this file's location (no author-machine drive letter)
if not defined QQBOT_ROOT for %%I in ("%~dp0..") do set "QQBOT_ROOT=%%~fI"

set "LOG=%QQBOT_ROOT%\logs\sleep.log"
if not exist "%QQBOT_ROOT%\logs" mkdir "%QQBOT_ROOT%\logs" >nul 2>&1

set "TMPBASE=%TEMP%\qqbot-sleep-%RANDOM%%RANDOM%"
set "RAWJSON=%TMPBASE%.json"
set "FLAT=%TMPBASE%.kv"

>>"%LOG%" echo [%date% %time%] ================ SLEEP 23:25 begin ================
>>"%LOG%" echo [%date% %time%] host=%COMPUTERNAME% user=%USERNAME%

REM ---- stage 1: ask sleep-choice.ps1 for the decision ------------------
REM  Its stdout is one line of JSON, redirected by cmd into UTF-16LE.
REM  Never parse that here: cmd sees NUL bytes. Stage 2 converts it.
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%QQBOT_ROOT%\scripts\sleep-choice.ps1" -Action decide -Root "%QQBOT_ROOT%" >"%RAWJSON%" 2>&1
set "RC=%errorlevel%"
if not "%RC%"=="0" goto :decide_failed

REM ---- stage 2: flatten the JSON into KEY=VALUE lines ------------------
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; try { $o = Get-Content -Raw -LiteralPath '%RAWJSON%' | ConvertFrom-Json } catch { exit 9 }; $o.PSObject.Properties | ForEach-Object { if ($_.Name -eq 'decision' -or $_.Name -eq 'reason') { $_.Name.ToUpper() + '=' + $_.Value } }; 'DEBUG=hour=' + $o.hour + ' dow=' + $o.dow + ' today=' + $o.today + ' skipDate=[' + $o.skipDate + '] stale=' + $o.staleFlag" >"%FLAT%" 2>&1
set "PRC=%errorlevel%"
if not "%PRC%"=="0" goto :parse_failed

set "DECISION="
set "REASON="
set "DEBUG="
REM  Delayed expansion stays off: :setfield matches keys literally, so a
REM  value containing ! or % survives. `call` is required because :setfield
REM  runs in this same cmd instance and must be able to set variables.
for /f "usebackq tokens=1,* delims==" %%a in ("%FLAT%") do call :setfield "%%a" "%%b"
if exist "%RAWJSON%" del "%RAWJSON%" >nul 2>&1
if exist "%FLAT%" del "%FLAT%" >nul 2>&1

if not defined DECISION goto :parse_failed

>>"%LOG%" echo [%date% %time%] decision=%DECISION% %DEBUG%

if "%DECISION%"=="act-hibernate" goto :do_sleep
REM  Every skip keeps the machine awake. An unrecognised value is logged
REM  loudly: it means this file and sleep-choice.ps1 drifted apart.
if "%DECISION%"=="skip-user" goto :report_skip
if "%DECISION%"=="skip-weekend" goto :report_skip
if "%DECISION%"=="skip-out-of-window" goto :report_skip
if "%DECISION%"=="skip-allow-anytime-off" goto :report_skip
if "%DECISION%"=="skip-clock-error" goto :report_skip
>>"%LOG%" echo [%date% %time%] UNKNOWN decision=%DECISION% -- keeping the machine awake
>>"%LOG%" echo [%date% %time%] ================ SLEEP 23:25 unknown ================
endlocal & exit /b 1

:report_skip
>>"%LOG%" echo [%date% %time%] SKIP: %REASON%
>>"%LOG%" echo [%date% %time%] ================ SLEEP 23:25 skip ================
endlocal & exit /b 0

:decide_failed
>>"%LOG%" echo [%date% %time%] decision-failed rc=%RC% -- refusing to hibernate blindly
if exist "%RAWJSON%" type "%RAWJSON%" >>"%LOG%" 2>nul
if exist "%RAWJSON%" del "%RAWJSON%" >nul 2>&1
>>"%LOG%" echo [%date% %time%] ================ SLEEP 23:25 error rc=%RC% ================
endlocal & exit /b %RC%

:parse_failed
>>"%LOG%" echo [%date% %time%] parse-error rc=%PRC% -- no usable decision, keeping the machine awake
if exist "%FLAT%" type "%FLAT%" >>"%LOG%" 2>nul
if exist "%RAWJSON%" del "%RAWJSON%" >nul 2>&1
if exist "%FLAT%" del "%FLAT%" >nul 2>&1
>>"%LOG%" echo [%date% %time%] ================ SLEEP 23:25 error rc=1 ================
endlocal & exit /b 1

:do_sleep
>>"%LOG%" echo [%date% %time%] action=shutdown /h /f (S4 hibernate; wake timer QQBootWake 07:30)
>>"%LOG%" echo [%date% %time%] requesting hibernate now
REM  `call` is mandatory: an external command run without it makes cmd
REM  abandon the rest of the batch file once the process exits, which is
REM  how rc used to vanish and hibernate failures went unlogged.
call shutdown /h /f
set "RC=%errorlevel%"
>>"%LOG%" echo [%date% %time%] shutdown /h returned rc=%RC%
if not "%RC%"=="0" >>"%LOG%" echo [%date% %time%] hibernate FAILED rc=%RC% -- machine stays awake
if not "%RC%"=="0" goto :sleep_failed
>>"%LOG%" echo [%date% %time%] ================ SLEEP 23:25 end ================
endlocal & exit /b 0

:sleep_failed
>>"%LOG%" echo [%date% %time%] ================ SLEEP 23:25 error rc=%RC% ================
endlocal & exit /b %RC%

REM ---- helpers ---------------------------------------------------------
REM  for /f already split the line on the first "=" via "tokens=1,* delims==",
REM  so %~1 is the key and %~2 is the value verbatim. Do NOT re-join them with
REM  "%~1=%~2": that reintroduces the "=" into %KV%, and the ":*KEY=" substring
REM  trim then yields "=skip-user" (leading '='), which never matches the
REM  decision names below -- every run fell through to UNKNOWN and never slept.
REM  %~2 does strip surrounding quotes; the decide output quotes every value
REM  precisely so this is safe.
:setfield
if /I "%~1"=="DECISION" goto :sf_decision
if /I "%~1"=="REASON" goto :sf_reason
if /I "%~1"=="DEBUG" goto :sf_debug
exit /b 0
:sf_decision
set "DECISION=%~2"
exit /b 0
:sf_reason
set "REASON=%~2"
exit /b 0
:sf_debug
set "DEBUG=%~2"
exit /b 0
