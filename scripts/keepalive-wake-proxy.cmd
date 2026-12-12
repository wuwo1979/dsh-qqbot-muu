@echo off
setlocal
rem Supervisor: restart the wake proxy whenever it exits.
rem Keep this file ASCII-only: cmd reads it in the OEM codepage and UTF-8 text breaks parsing.
rem node exit code 3 means "another instance already running" -> retry slowly, avoid log spam.
set "NODE=F:\nodejs\node.exe"
set "PROXY=F:\qqbot\scripts\llm-wake-proxy.mjs"
set "OUT=F:\qqbot\logs\wake-proxy-console.log"
:loop
"%NODE%" "%PROXY%" >> "%OUT%" 2>&1
if errorlevel 3 goto slow
timeout /t 5 /nobreak >nul
goto loop
:slow
timeout /t 30 /nobreak >nul
goto loop
