@echo off
setlocal EnableExtensions EnableDelayedExpansion
chcp 936 >nul

REM ############################################################################
REM #  boot-tasks.cmd  ——  开机 / 唤醒后的总入口（唯一入口，别人往里加步骤）
REM #
REM #  谁调用它：
REM #    - 计划任务 QQBootWake：每天 07:30（WakeToRun=true，会把机器从 S4 叫醒）
REM #    - 同一任务的 AtLogOn 触发：手动开机 / 重启登录后也跑一遍
REM #    - 手工：cmd /c F:\qqbot\scripts\boot-tasks.cmd
REM #
REM #  分区（加步骤就找 [3.5] / [4.5] 这种编号，按编号顺序插，别改前面的）：
REM #    [1]   开场：开始时间、机器名
REM #    [2]   网络：取 IPv4 -> logs\boot.log + data\net\last-ip.txt
REM #    [3]   本地服务：localai(8188) / 网关(8090) / 算力面板(8199)
REM #          全部隐藏后台，起完各探一次健康写日志
REM #    [3.5] << 新服务 / 新步骤插这里 >>
REM #    [4]   qq-whitelist.cmd（另一个代理在写；不存在就 skipped，不报错）
REM #    [4.5] << 需要网络/服务已就绪的步骤插这里 >>
REM #    [4.6] 断点续传 Coder 模型（有 .part 才起 strata install，后台长跑）
REM #    [5]   收尾：结束时间 + 总耗时
REM #
REM #  约定：
REM #    - 日志一律 F:\qqbot\logs\boot.log（时间戳只取 %date% 的数字段），内容只用 ASCII 关键词
REM #      （cmd 写 GBK、PowerShell 写 UTF-8，混在一个文件里会花；英文最稳）
REM #    - 不许 pause / 任何交互：计划任务里没人按键盘
REM #    - 每一步都要容错：失败只记一行，别让整条链断掉
REM #    - 本文件用 GBK(cp936) 存盘；qq-whitelist.cmd 是 UTF-8+chcp 65001，
REM #      调完必须 chcp 936 回来，否则下面的中文注释会被读花
REM #
REM #  qq-whitelist 退出码（由它自己定义）：
REM #      0 成功/已最新  10 需人工登录  20 元素没找到  30 回读失败  40 网络失败
REM ############################################################################

set "QROOT=F:\qqbot"
set "LOG=F:\qqbot\logs\boot.log"
set "NETDIR=F:\qqbot\data\net"
set "PYW=E:\Anaconda\envs\ai25\pythonw.exe"
set "PY=E:\Anaconda\envs\ai25\python.exe"

if not exist "F:\qqbot\logs" mkdir "F:\qqbot\logs" >nul 2>&1
if not exist "%NETDIR%" mkdir "%NETDIR%" >nul 2>&1

REM ==========================================================================
REM [1] 开场
REM ==========================================================================
set "TS="
set "T0="
for /f "delims=" %%t in ('powershell -NoProfile -Command "(Get-Date).ToString('yyyy-MM-dd HH:mm:ss')"') do set "TS=%%t"
for /f "delims=" %%e in ('powershell -NoProfile -Command "[int][double]::Parse((Get-Date -UFormat %%s))"') do set "T0=%%e"
if "%TS%"=="" set "TS=%date% %time%"

call :log "================ BOOT START ================"
call :log "HOST=%COMPUTERNAME% USER=%USERNAME% TS=%TS%"

REM ==========================================================================
REM [2] 网络：IPv4（stu-xdwlan 优先，取不到用默认路由网卡）
REM ==========================================================================
set "IP=none"
set "IPSRC=none"
for /f "tokens=1,2 delims=|" %%a in ('powershell -NoProfile -ExecutionPolicy Bypass -File "F:\qqbot\scripts\get-ipv4.ps1"') do (
    set "IP=%%a"
    set "IPSRC=%%b"
)
if "%IP%"=="" set "IP=none"
if "%IPSRC%"=="" set "IPSRC=none"
>"%NETDIR%\last-ip.txt" echo %IP%
call :log "NET ip=%IP% src=%IPSRC%"

REM ==========================================================================
REM [3] 本地服务（隐藏后台 + 健康探测）
REM     localai : http://127.0.0.1:8188/health
REM     gateway : http://127.0.0.1:8090/healthz
REM     compute : http://127.0.0.1:8199/
REM ==========================================================================
call :log "--- [3] services ---"

REM ---- 3.1 localai ----
call :portup 8188
if "!PORTUP!"=="1" (
    call :log "SVC localai: already listening on 8188, skip start"
) else (
    call :log "SVC localai: start services\localai\start_localai.bat (hidden)"
    powershell -NoProfile -Command "Start-Process -FilePath 'cmd.exe' -ArgumentList '/c','F:\qqbot\services\localai\start_localai.bat' -WorkingDirectory 'F:\qqbot\services\localai' -WindowStyle Hidden -RedirectStandardOutput 'F:\qqbot\logs\localai.boot.out.log' -RedirectStandardError 'F:\qqbot\logs\localai.boot.err.log'"
)
call :probe "http://127.0.0.1:8188/health" localai 15

REM ---- 3.2 网关 ----
call :portup 8090
if "!PORTUP!"=="1" (
    call :log "SVC gateway: already listening on 8090, skip start"
) else (
    call :log "SVC gateway: start %PYW% services\gateway\app.py (hidden)"
    powershell -NoProfile -Command "Start-Process -FilePath '%PYW%' -ArgumentList 'F:\qqbot\services\gateway\app.py' -WorkingDirectory 'F:\qqbot\services\gateway' -WindowStyle Hidden -RedirectStandardOutput 'F:\qqbot\logs\gateway.boot.out.log' -RedirectStandardError 'F:\qqbot\logs\gateway.boot.err.log'"
)
call :probe "http://127.0.0.1:8090/healthz" gateway 12

REM ---- 3.3 算力面板 ----
call :portup 8199
if "!PORTUP!"=="1" (
    call :log "SVC compute: already listening on 8199, skip start"
) else (
    call :log "SVC compute: start %PYW% services\compute\panel.py (hidden)"
    powershell -NoProfile -Command "Start-Process -FilePath '%PYW%' -ArgumentList 'F:\qqbot\services\compute\panel.py' -WorkingDirectory 'F:\qqbot\services\compute' -WindowStyle Hidden -RedirectStandardOutput 'F:\qqbot\logs\compute.boot.out.log' -RedirectStandardError 'F:\qqbot\logs\compute.boot.err.log'"
)
call :probe "http://127.0.0.1:8199/" compute 12

REM ---- 3.4 ComfyUI (8191) ----
call :portup 8191
if "!PORTUP!"=="1" (
    call :log "SVC comfyui: already listening on 8191, skip start"
) else (
    call :log "SVC comfyui: launch services\comfyui\start_comfyui_8191.vbs (hidden)"
    wscript.exe //nologo "F:\qqbot\services\comfyui\start_comfyui_8191.vbs"
)
call :probe "http://127.0.0.1:8191/system_stats" comfyui 30

REM ---- 3.45 Strata local LLM (8080) ----
REM      On-demand only: the 35B holds ~20 GB of VRAM, which would evict ComfyUI
REM      (image/video). Create an empty config\autostart-strata.flag to opt in.
call :portup 8080
if "!PORTUP!"=="1" (
    call :log "SVC strata: already listening on 8080, skip start"
) else (
    if exist "F:\qqbot\config\autostart-strata.flag" (
        call :log "SVC strata: opt-in flag found, launch scripts\start-strata.vbs"
        wscript.exe //nologo "F:\qqbot\scripts\start-strata.vbs"
    ) else (
        call :log "SVC strata: on-demand only, skipped (no config\autostart-strata.flag)"
    )
)
call :probe "http://127.0.0.1:8080/v1/models" strata 5

REM ---- 3.5 Control panel (8197) ----
call :portup 8197
if "!PORTUP!"=="1" (
    call :log "SVC panel: already listening on 8197"
) else (
    call :log "SVC panel: launch services\control\start_panel.vbs (hidden)"
    wscript.exe //nologo "F:\qqbot\services\control\start_panel.vbs"
)
call :probe "http://127.0.0.1:8197/api/status" panel 10

REM ==========================================================================
REM [3.5] << 加新服务就插这里。模板：
REM         call :portup 8000
REM         if "!PORTUP!"=="1" (call :log "SVC xxx: already up") else (
REM             powershell -NoProfile -Command "Start-Process -FilePath 'X:\xxx.exe' -WindowStyle Hidden"
REM         )
REM         call :probe "http://127.0.0.1:8000/health" xxx 10
REM     探活失败只会记 PROBE ... code=ERR，不影响后面的步骤。 >>
REM ==========================================================================

REM ==========================================================================
REM [4] qq-whitelist.cmd（另一个代理写的，可能还不存在；不存在=skipped 继续）
REM     它自己的日志在 F:\qqbot\logs\qq-whitelist.log，
REM     这里的 stdout 另外落到 logs\qq-whitelist.stdout.log，别污染 boot.log
REM ==========================================================================
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0boot-net-qq.ps1"
call :log "--- [4] qq-whitelist ---"
if exist "F:\qqbot\scripts\qq-whitelist.cmd" (
    call :log "qq-whitelist: running (--headless)"
    call "F:\qqbot\scripts\qq-whitelist.cmd" --headless >>"F:\qqbot\logs\qq-whitelist.stdout.log" 2>&1
    set "WRC=!errorlevel!"
    chcp 936 >nul
    call :log "qq-whitelist: rc=!WRC!"
    if not "!WRC!"=="0" call :log "qq-whitelist: NONZERO rc=!WRC! :: see logs\qq-whitelist.log (10=need login, 20=element missing, 30=readback fail, 40=network)"
) else (
    call :log "qq-whitelist: skipped (not found: F:\qqbot\scripts\qq-whitelist.cmd)"
)

REM ==========================================================================
REM [4.5] << 需要网络/服务已就绪的步骤插这里（同步、上报、清缓存……） >>
REM ==========================================================================

REM ==========================================================================
REM [4.6] 断点续传 Coder 模型（strata / modelscope）
REM
REM   触发条件：模型目录里还有没下完的分片
REM       F:\Ollama\strata-model\models\coder-IQ1_M\*.part
REM       F:\Ollama\strata-model\models\coder-IQ1_M\*.part.chunks
REM   已经在跑（同一个 strata.py install 进程在）就跳过，避免两个进程抢同一个 .part
REM   下完了（没有 .part）就什么都不做
REM   真正的下载逻辑在 resume-coder.cmd 里（它负责把输出追加到 logs\coder-download.log）
REM   ！！这是后台长跑任务：boot-tasks 只负责「点火」，不等它下完
REM ==========================================================================
call :log "--- [4.6] coder model resume ---"
set "CODERDIR=F:\qqbot\.models\llm\strata\models\coder-IQ1_M"
set "RESUMER=F:\qqbot\scripts\resume-coder.cmd"
set "CODERLOG=F:\qqbot\logs\coder-download.log"
set "HASPART=0"
if exist "!CODERDIR!\*.part" set "HASPART=1"
if exist "!CODERDIR!\*.part.chunks" set "HASPART=1"
if "!HASPART!"=="0" (
    call :log "coder: no .part under !CODERDIR! :: skip (complete or never started)"
) else if not exist "!RESUMER!" (
    call :log "coder: .part exists but resume-coder.cmd missing :: skip"
) else (
    set "CDLTMP=F:\qqbot\logs\_cdlrun.txt"
    powershell -NoProfile -Command "if (Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*strata.py*install*' }) { '1' } else { '0' }" > "!CDLTMP!" 2>nul
    set "CDLRUN=0"
    if exist "!CDLTMP!" set /p CDLRUN=<"!CDLTMP!"
    if "!CDLRUN!"=="" set "CDLRUN=0"
    if "!CDLRUN!"=="1" (
        call :log "coder: strata install already running :: skip"
    ) else (
        call :log "coder: found .part :: launch resume (hidden)"
        powershell -NoProfile -Command "Start-Process -FilePath 'cmd.exe' -ArgumentList '/c','F:\qqbot\scripts\resume-coder.cmd' -WindowStyle Hidden"
        call :log "coder: resume launched, log=F:\qqbot\logs\coder-download.log"
    )
)

REM ==========================================================================
REM [5] 收尾：结束时间 + 总耗时
REM ==========================================================================
set "T1="
set "TS1="
for /f "delims=" %%e in ('powershell -NoProfile -Command "[int][double]::Parse((Get-Date -UFormat %%s))"') do set "T1=%%e"
for /f "delims=" %%t in ('powershell -NoProfile -Command "(Get-Date).ToString('yyyy-MM-dd HH:mm:ss')"') do set "TS1=%%t"
set "ELAPSED=?"
if not "%T0%"=="" if not "%T1%"=="" set /a ELAPSED=T1-T0
if "%TS1%"=="" set "TS1=%date% %time%"
call :log "--- [5] summary ---"
call :log "BOOT END ts=%TS1% elapsed=%ELAPSED%s"
call :log "================ BOOT END ================"
endlocal & exit /b 0


REM ############################################################################
REM #  子过程（别删）
REM ############################################################################

:log
set "DT="
set "D1="
set "D2="
for /f "tokens=1,2" %%a in ("%date%") do (
    set "D1=%%a"
    set "D2=%%b"
)
REM %date% 在中文系统是「2026/11/25 周三」：containing '/' 的那个才是日期
if defined D1 if not "%D1:/=%"=="%D1%" set "DT=%D1%"
if not defined DT if defined D2 set "DT=%D2%"
>>"%LOG%" echo [%DT% %time%] %~1
exit /b 0

:nap
REM %1 = 秒；计划任务里没有控制台，timeout 会报“输入重定向不支持”，用 Start-Sleep
if "%~1"=="" (
    powershell -NoProfile -Command "Start-Sleep -Seconds 2" >nul 2>&1
) else (
    powershell -NoProfile -Command "Start-Sleep -Seconds %~1" >nul 2>&1
)
exit /b 0

:portup
REM %1=端口 -> PORTUP=1 已监听 / 0 没监听
set "PORTUP=0"
for /f "delims=" %%p in ('powershell -NoProfile -Command "if (Get-NetTCPConnection -LocalPort %~1 -State Listen -ErrorAction SilentlyContinue) { '1' } else { '0' }"') do set "PORTUP=%%p"
exit /b 0

:probe
REM %1=url %2=名字 %3=最多试几次（每次失败间隔 3s）
set "PURL=%~1"
set "PNAME=%~2"
set "PTRY=%~3"
if "%PTRY%"=="" set "PTRY=10"
set "PCODE=ERR"
for /l %%n in (1,1,%PTRY%) do (
    if "!PCODE!"=="ERR" (
        for /f "delims=" %%S in ('powershell -NoProfile -Command "try{(Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 -Uri '%PURL%').StatusCode}catch{'ERR'}"') do set "PCODE=%%S"
        if "!PCODE!"=="ERR" call :nap 2
    )
)
call :log "PROBE %PNAME% url=%PURL% code=!PCODE! tries=%PTRY%"
exit /b 0
