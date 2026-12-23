@echo off
setlocal
rem 2026-12-08: this file must stay ASCII-only -- cmd reads it in the OEM codepage
rem and UTF-8 Chinese comments break parsing (the serve line then never runs).
rem STRATA_* below are read by the ENGINE (strata serve does not own them):
rem   PREFILL_AUTO_MAX : auto only borrows up to 8192; 16384 means fewer prompt rounds
rem   AUX_CPUS         : park helper threads on the host core's SMT siblings
rem Both only move threads / resize chunks; they never change an answer.

REM 2026-12-19: python is discovered, not hardcoded to the author's Anaconda env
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
if not defined QQBOT_NODE if exist "C:\Program Files\nodejs\node.exe" set "QQBOT_NODE=C:\Program Files\nodejs\node.exe"
if not defined QQBOT_NODE set "QQBOT_NODE=node"
REM python: env var, then the bundled venv, then PATH
if not defined QQBOT_PY if exist "%QQBOT_ROOT%\.venv-draw\Scripts\python.exe" set "QQBOT_PY=%QQBOT_ROOT%\.venv-draw\Scripts\python.exe"
if not defined QQBOT_PY set "QQBOT_PY=python"
if not defined QQBOT_PYW if exist "%QQBOT_ROOT%\.venv-draw\Scripts\pythonw.exe" set "QQBOT_PYW=%QQBOT_ROOT%\.venv-draw\Scripts\pythonw.exe"
if not defined QQBOT_PYW set "QQBOT_PYW=pythonw"
rem 2026-12-19: strata upgrades delete old version dirs; a hardcoded version path
rem makes this script exit code=1 instantly and the model can never warm up.
set "S="
set "_SB=%LOCALAPPDATA%\Strata\components\control"
for /f "delims=" %%D in ('dir /b /ad /o-n "%_SB%" 2^>nul') do if not defined S if exist "%_SB%\%%D\bin\strata.cmd" set "S=%_SB%\%%D\bin\strata.cmd"
if not defined S set "S=strata"
set "P_SRC=%QQBOT_ROOT%\services\compute\strata-qwen4-ud-fast.json"
set "RUNTIME_DIR=%LOCALAPPDATA%\qqbot\strata-runtime"
set "P=%RUNTIME_DIR%\strata-qwen4-ud-fast.json"
if not exist "%RUNTIME_DIR%" mkdir "%RUNTIME_DIR%" >nul 2>&1
copy /Y "%P_SRC%" "%P%" >nul 2>&1
if not exist "%P%" set "P=%P_SRC%"
rem P1-d: the packaged profile carries <STRATA:control>/<REPO> placeholders (it must stay
rem portable for other machines). strata reads cwd straight out of it and passes cwd to
rem subprocess -- a placeholder or a missing dir there is WinError 267 with no useful text.
rem Resolve placeholders on a runtime copy; never write the packaged profile. Failure is non-fatal on purpose.
if exist "%QQBOT_ROOT%\services\portable-profile.py" "%QQBOT_PY%" "%QQBOT_ROOT%\services\portable-profile.py" "%P%"
set "STRATA_PREFILL_AUTO_MAX=16384"
set "STRATA_AUX_CPUS=auto"
start "" /min "%QQBOT_PY%" "%QQBOT_ROOT%\scripts\fan-mode.py" --task --minutes 30
call "%S%" serve --profile "%P%" --host 127.0.0.1 --port 8180
