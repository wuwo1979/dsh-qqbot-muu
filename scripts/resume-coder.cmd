@echo off
setlocal EnableExtensions
chcp 936 >nul

REM ############################################################################
REM #  resume-coder.cmd  ——  断点续传 Coder 模型（strata / modelscope）
REM #
REM #  谁调用：boot-tasks.cmd 的 [4.6] 分区（开机/唤醒时，发现 .part 才调）
REM #  也可以手动跑：scripts\resume-coder.cmd
REM #
REM #  为什么单独一个 .cmd：strata.cmd 自己会重新解析 Python，
REM #  直接 Start-Process 它拿不到「追加日志」的行为，这里用 cmd 重定向 >> 追加。
REM #
REM #  日志：<仓库根>\logs\coder-download.log（追加，不覆盖）
REM #
REM #  2026-12-19：所有路径改成从本文件位置推（%~dp0..），不再写死作者机的盘符和用户名。
REM #  换台机器 / 换用户名都不用改这个文件。
REM ############################################################################

set "REPO=%~dp0.."
for %%I in ("%REPO%") do set "REPO=%%~fI"

REM strata.cmd：优先 STRATA 环境变量，其次本机常见安装位置，最后交给 PATH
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
