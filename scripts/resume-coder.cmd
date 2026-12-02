@echo off
setlocal EnableExtensions
chcp 936 >nul

REM ############################################################################
REM #  resume-coder.cmd  ——  断点续传 Coder 模型（strata / modelscope）
REM #
REM #  谁调用：boot-tasks.cmd 的 [4.6] 分区（开机/唤醒时，发现 .part 才调）
REM #  也可以手动跑：F:\qqbot\scripts\resume-coder.cmd
REM #
REM #  为什么单独一个 .cmd：strata.cmd 自己会重新解析 Python，
REM #  直接 Start-Process 它拿不到「追加日志」的行为，这里用 cmd 重定向 >> 追加。
REM #
REM #  日志：F:\qqbot\logs\coder-download.log（追加，不覆盖）
REM ############################################################################

set "STRATA=C:\Users\Administrator\AppData\Local\Strata\components\control\0.1.68\bin\strata.cmd"
set "MODELDIR=F:\qqbot\.models\llm\strata\models\coder-IQ1_M"
set "CLOG=F:\qqbot\logs\coder-download.log"

if not exist "%STRATA%" (
    >>"%CLOG%" echo [%date% %time%] resume-coder: ERROR strata.cmd not found: %STRATA%
    exit /b 2
)

>>"%CLOG%" echo.
>>"%CLOG%" echo ================ resume-coder START %date% %time% ================
>>"%CLOG%" echo model dir: %MODELDIR%

if exist "%MODELDIR%\*.part" >>"%CLOG%" echo found .part: yes
if exist "%MODELDIR%\*.part.chunks" >>"%CLOG%" echo found .part.chunks: yes

call "%STRATA%" install --family coder --model IQ1_M --source modelscope --yes >>"%CLOG%" 2>&1
set "RC=%errorlevel%"

>>"%CLOG%" echo ================ resume-coder END   %date% %time% rc=%RC% ================
chcp 936 >nul
exit /b %RC%
