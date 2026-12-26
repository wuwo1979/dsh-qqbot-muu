@echo off
REM ============================================================
REM  OPTIONAL manual full shutdown (shutdown /s). Off by default.
REM
REM  Why /s is not the default
REM  /s is an S5 shutdown. In S5 Windows has fully unmounted its power
REM    manager, so a WakeToRun timer (powercfg /waketimers) cannot fire.
REM    The 07:30 wake we depend on would silently not happen; in S5 the
REM    only wake sources left are BIOS alarm / RTC and Wake-on-LAN.
REM    Some boards need F2 -> enable RTC alarm before that works at all.
REM
REM  Compare: the daily path is sleep-2325.cmd, which does S4 hibernate
REM    and keeps the wake timer armed.
REM  Only run this file by hand, and only when:
REM    - you are sitting at the machine and want a real power-off
REM    - you need to cut power for hardware maintenance
REM
REM  Do NOT put this file into a scheduled task. The 07:30 wake will be
REM    gone and everything downstream of it stops.
REM
REM  ASCII only: cmd.exe reads this file in the console codepage, so a
REM  non-ASCII byte in a REM line can swallow the line after it.
REM ============================================================
REM 2026-12-19: repo root derived from this file's location (no author-machine drive letter)
if not defined QQBOT_ROOT for %%I in ("%~dp0..") do set "QQBOT_ROOT=%%~fI"

set "LOG=%QQBOT_ROOT%\logs\sleep.log"
if not exist "%QQBOT_ROOT%\logs" mkdir "%QQBOT_ROOT%\logs" >nul 2>&1
>>"%LOG%" echo [%date% %time%] MANUAL shutdown /s /f /t 0 (S5, will NOT auto-wake)
shutdown /s /f /t 0
