@echo off
setlocal EnableExtensions
chcp 936 >nul

REM ############################################################################
REM #  resume-coder.cmd -- resume an interrupted Coder model download
REM #                       (strata / modelscope)
REM #
REM #  Who calls it: the [4.6] section of boot-tasks.cmd, on boot/wake and only
REM #  when a .part file is present. Safe to run by hand too:
REM #      scripts\resume-coder.cmd
REM #
REM #  Why this is a separate .cmd instead of Start-Process on strata.cmd:
REM #  strata.cmd re-resolves Python on its own, and Start-Process gives us no
REM #  way to append its output -- this file just uses cmd >> redirection.
REM #
REM #  Log: <repo root>\logs\coder-download.log (appended, never truncated)
REM #
REM #  2026-12-19: every path is derived from this file's own location (%~dp0..)
REM #  instead of the author machine's drive letter and user name, so another
REM #  machine or another user needs no edit here.
REM #
REM #  ASCII only: cmd.exe reads this file in the console codepage, so a
REM #  non-ASCII byte in a REM line can swallow the line after it.
REM ############################################################################

set "REPO=%~dp0.."
for %%I in ("%REPO%") do set "REPO=%%~fI"

REM strata.cmd: STRATA env var first, then the usual per-user install, then PATH
if not defined STRATA (
    for /d %%V in ("%LOCALAPPDATA%\Strata\components\control\*") do set "STRATA=%%~fV\bin\strata.cmd"
)
if not defined STRATA (
    for /f "delims=" %%P in ('where strata.cmd 2^>nul') do set "STRATA=%%P"
)
if not defined STRATA set "STRATA=%LOCALAPPDATA%\Strata\components\control\strata.cmd"

set "MODELDIR=%REPO%\.models\llm\strata\models\coder-IQ1_M"
set "CLOG=%REPO%\logs\coder-download.log"

if not exist "%REPO%\logs" mkdir "%REPO%\logs" >nul 2>&1

if not exist "%STRATA%" (
    >>"%CLOG%" echo [%date% %time%] resume-coder: ERROR strata.cmd not found: %STRATA%
    exit /b 2
)

>>"%CLOG%" echo.
>>"%CLOG%" echo ================ resume-coder START %date% %time% ================
>>"%CLOG%" echo repo root:  %REPO%
>>"%CLOG%" echo strata:     %STRATA%
>>"%CLOG%" echo model dir:  %MODELDIR%

if exist "%MODELDIR%\*.part" >>"%CLOG%" echo found .part: yes
if exist "%MODELDIR%\*.part.chunks" >>"%CLOG%" echo found .part.chunks: yes

call "%STRATA%" install --family coder --model IQ1_M --source modelscope --yes >>"%CLOG%" 2>&1
set "RC=%errorlevel%"

>>"%CLOG%" echo ================ resume-coder END   %date% %time% rc=%RC% ================
chcp 936 >nul
exit /b %RC%
