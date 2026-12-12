@echo off
rem 本地大模型叫醒代理（0 显存，空闲卸载 Strata）。双击运行即可，窗口最小化。
rem 代理地址：http://127.0.0.1:8081/v1   （dsh / qqbot 填这个）
setlocal
start "" /min node "F:\qqbot\scripts\llm-wake-proxy.mjs"
