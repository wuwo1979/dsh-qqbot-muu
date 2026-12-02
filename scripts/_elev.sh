#!/usr/bin/env bash
# usage: _elev.sh <ps1 path>   -- launches the ps1 elevated, auto-approving the UAC prompt
PS="$1"
powershell -NoProfile -ExecutionPolicy Bypass -File 'F:\qqbot\scripts\_uac_yes2.ps1' >/dev/null 2>&1 &
sleep 0.4
MSYS_NO_PATHCONV=1 powershell -NoProfile -Command "Start-Process -Verb RunAs -FilePath powershell -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','$PS' -WindowStyle Hidden" 2>&1 | head -3
