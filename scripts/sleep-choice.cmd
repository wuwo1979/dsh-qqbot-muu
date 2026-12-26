@echo off
REM ===========================================================================
REM  sleep-choice.cmd  --  one-night sleep choice (double-click safe)
REM
REM  Subcommands (pass through to scripts\sleep-choice.ps1):
REM    sleep-choice.cmd                 -> status (read-only)
REM    sleep-choice.cmd status          -> status (read-only, JSON)
REM    sleep-choice.cmd skip-tonight    -> do not hibernate tonight
REM    sleep-choice.cmd undo            -> cancel tonight's skip
REM
REM  The state file is data\sleep-skip-tonight.flag and holds one date
REM  (yyyy-MM-dd). The flag is never deleted by the consumer; it simply stops
REM  matching tomorrow. The 23:25 task asks sleep-choice.ps1 for a decision and
REM  only then decides whether to hibernate, so there is exactly one source of
REM  truth for "should we sleep tonight".
REM
REM  NOTE: ASCII only. cmd.exe reads .cmd as ANSI; a non-ASCII byte inside a REM
REM  line can swallow the next line and break the whole script.
REM ===========================================================================
setlocal EnableExtensions
chcp 936 >nul 2>&1

if not defined QQBOT_ROOT for %%I in ("%~dp0..") do set "QQBOT_ROOT=%%~fI"

set "ACTION=%~1"
if "%ACTION%"=="" set "ACTION=status"
set "ROOTARG=%QQBOT_ROOT%"

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%QQBOT_ROOT%\scripts\sleep-choice.ps1" -Action "%ACTION%" -Root "%ROOTARG%" %2 %3 %4 %5
set "RC=%ERRORLEVEL%"

if not "%ACTION%"=="status" (
    echo.
    echo   exit code = %RC%
    echo.
    pause
)
endlocal & exit /b %RC%
