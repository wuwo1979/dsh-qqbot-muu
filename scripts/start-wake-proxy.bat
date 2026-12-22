@echo off
rem Local LLM wake proxy (0 VRAM; unloads Strata when idle). Double click to run.
rem Proxy endpoint: http://127.0.0.1:8081/v1   (point dsh / qqbot here)
rem ASCII ONLY: cmd.exe parses .bat in the OEM codepage (GBK on this box), so a
rem UTF-8 Chinese line can be split into bytes that leak into the next command.
chcp 65001 >nul
setlocal
REM 2026-12-19: repo root derived from this file's location (no author-machine drive letter)
if not defined QQBOT_ROOT for %%I in ("%~dp0..") do set "QQBOT_ROOT=%%~fI"

start "" /min node "%QQBOT_ROOT%\scripts\llm-wake-proxy.mjs"
