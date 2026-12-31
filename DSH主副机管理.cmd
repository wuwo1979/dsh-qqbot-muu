@echo off
setlocal
cd /d "%~dp0"
chcp 65001 >nul
title DSH 主副机管理（电脑主机 / X21A 备用 / TB132FU 可选辅助）

:MENU
echo.
echo ============================================================
echo   DSH 主副机管理  主服务器=电脑  备用服务器=X21A  辅助=TB132FU
echo   电脑正常时由电脑工作；电脑故障时手机仅临时接续；恢复后自动归并交还
echo ============================================================
echo   1. 查看全部设备状态
echo   2. 初始化主副机配对（显示新部署步骤，不覆盖现有身份）
echo   3. 启动主副机服务（持续双工心跳与自动交还）
echo   4. 检查数据库同步
echo   5. 手动切换备用机（受控临时接管，需明确释放凭证）
echo   6. 恢复电脑主机（拉回手机数据、释放手机发信权）
echo   7. 故障接管演练（隔离模拟，不碰真实设备）
echo   8. 检查微信与抖音
echo   9. 修复异常状态（先核对手机授权，禁止直接删锁）
echo  10. 安全停止服务（仅停本管理守护，不动 DSH 与主业务）
echo   0. 退出
echo ============================================================
set "choice="
set /p "choice=请选择 [0-10]: "
if "%choice%"=="1" goto STATUS
if "%choice%"=="2" goto PAIR
if "%choice%"=="3" goto START
if "%choice%"=="4" goto SYNC
if "%choice%"=="5" goto TAKEOVER
if "%choice%"=="6" goto RETURN
if "%choice%"=="7" goto DRILL
if "%choice%"=="8" goto WECHAT_DOUYIN
if "%choice%"=="9" goto REPAIR
if "%choice%"=="10" goto STOP
if "%choice%"=="0" exit /b 0
echo 无效选项，请重新选择。
goto MENU

:STATUS
echo.
echo --- 电脑侧统一主副机状态 ---
node scripts\dsh-ha.mjs status
echo.
echo --- 手机端与配对日志只读检查 ---
node scripts\x21a.mjs status
pause
goto MENU

:PAIR
echo.
echo 新部署必须使用独立身份与独立数据目录（星星等部署不得复用 MuU 身份/凭据）：
echo   1) node scripts\dsh-pair-setup.mjs identity secrets\muu-pc pc
echo   2) 在手机 Termux 生成 x21a 身份并经带外核对证书指纹
echo   3) node scripts\dsh-pair-setup.mjs pair secrets\muu-pc <手机.pem> <手机指纹> muu pc <appId> <真实dataRoot>
echo 已有 secrets\muu-pc\pair.json 时请勿重建身份。
pause
goto MENU

:START
echo.
echo 启动电脑侧主副机守护（每 5 秒双工心跳、业务增量同步、自动交还）。
start "DSH-HA 主副机守护" cmd /c "node scripts\dsh-ha-service.mjs >> logs\dsh-ha.log 2>&1"
echo 已启动。也可在 DSH 首页「MuU 主副机管理」点「启动主副机守护」。
pause
goto MENU

:SYNC
echo.
node scripts\dsh-ha.mjs sync
pause
goto MENU

:TAKEOVER
echo.
echo [警告] 仅在电脑已停机并完成释放确认后，才可由手机临时接管。
echo 手机不得长期持有正式业务发信权，电脑恢复后会自动追平并交还。
set /p "confirm=确认电脑已停机且持有明确释放凭证？输入 YES 继续: "
if /I not "%confirm%"=="YES" echo 已取消，未做任何切换。& pause & goto MENU
call X21A-takeover.cmd --confirmed-primary-down
pause
goto MENU

:RETURN
echo.
call X21A-return.cmd
echo 交还完成后请确认桌面 DSH 的 QQ 网关已重新启动（选项 1 查看状态）。
pause
goto MENU

:DRILL
echo.
node scripts\selftest-dsh-ha.mjs
echo.
node scripts\selftest-x21a-return.mjs
pause
goto MENU

:WECHAT_DOUYIN
echo.
node scripts\x21a.mjs resume
pause
goto MENU

:REPAIR
echo.
echo 修复原则：先查手机 qq.enabled 与 epoch，禁止在手机仍持有效发信权时删锁。
node scripts\x21a.mjs status
echo.
if exist "dshqqbot\.dsh-pair-required" (
  echo 检测到 dshqqbot\.dsh-pair-required，先执行选项 6 走正式交还流程。
) else (
  echo 电脑数据目录无遗留独占锁。若桌面仍显示 QQ 异常，请重启桌面 DSH 或检查 IP 白名单。
)
pause
goto MENU

:STOP
echo.
node scripts\dsh-ha.mjs daemon-stop
if not errorlevel 1 echo 已请求停止守护，自动恢复保持停止，不影响 DSH 与手机服务。
pause
goto MENU
