@echo off
REM 本文件含中文提示。cmd.exe 默认按 GBK 读 .bat，UTF-8 中文会被拆成乱字节，
REM 把后面的命令咬断（实测：没有这行时 `echo ... & exit /b 1` 会整条失效）。
REM 所以在任何中文出现之前切到 65001；chcp 的输出吞掉，别刷屏。
chcp 65001 >nul 2>&1
setlocal
REM P1-d（2026-12-21）：不再写死顶层用户的 Strata 版本目录，
REM 只在 %LOCALAPPDATA%\Strata\components\control 下找版本号最大的那份；
REM 一个都没有就退回 PATH 上的 strata（装了全局命令的机器走这条）。
set "STRATA="
if exist "%LOCALAPPDATA%\Strata\components\control" (
  for /f "delims=" %%D in ('dir /b /ad /o-n "%LOCALAPPDATA%\Strata\components\control" 2^>nul') do (
    if not defined STRATA if exist "%LOCALAPPDATA%\Strata\components\control\%%D\bin\strata.cmd" (
      set "STRATA=%LOCALAPPDATA%\Strata\components\control\%%D\bin\strata.cmd"
    )
  )
)
if not defined STRATA (
  for %%C in (strata.cmd strata) do if not defined STRATA if not "%%~$PATH:C"=="" set "STRATA=%%~$PATH:C"
)
if not defined STRATA echo [strata] 没找到 strata.cmd，请设 STRATA=<strata.cmd 的完整路径> 再跑 & exit /b 1
call "%STRATA%" launch --status >nul 2>&1
if not errorlevel 1 (
  echo [strata] already running on 8080
  call "%STRATA%" launch --status
  exit /b 0
)
echo [strata] starting Qwen3.6-35B-A3B UD-Q4_K_XL, 128k ctx, parallel 1, vision off
call "%STRATA%" launch --family qwen36 --model UD-Q4_K_XL --data-dir="%QQBOT_ROOT%\.models\llm\strata" --context 128k --parallel 1 --vision off --port 8080 --no-tui --yes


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
REM node: PATH first, then the usual install roots
if not defined QQBOT_NODE where node >nul 2>&1 && set "QQBOT_NODE=node"
if not defined QQBOT_NODE if exist "C:\Program Files\nodejs\node.exe" set "QQBOT_NODE=C:\Program Files\nodejs\node.exe"
if not defined QQBOT_NODE set "QQBOT_NODE=node"
