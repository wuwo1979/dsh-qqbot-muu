@echo off
rem Caller supplies QQBOT_ROOT, QQBOT_PY and the profile basename.
rem Leave the selected CLI and runtime path in the caller's setlocal scope.
set "STRATA_BASE=%LOCALAPPDATA%\Strata\components\control"
set "STRATA_PROFILE=%LOCALAPPDATA%\qqbot\strata-runtime\%~1"
set "STRATA_VER="
set "PREP_PY=%QQBOT_PY%"
rem Prefer the self-contained Python even if DSH has a broken PATH or PYTHONHOME.
for /d %%D in ("%STRATA_BASE%\*") do if exist "%%~fD\bin\strata.cmd" if exist "%%~fD\python\python.exe" set "PREP_PY=%%~fD\python\python.exe"
if not exist "%QQBOT_ROOT%\logs" mkdir "%QQBOT_ROOT%\logs" >nul 2>&1
for /f "delims=" %%V in ('""%PREP_PY%" -I -B "%QQBOT_ROOT%\services\portable-profile.py" --prepare "%QQBOT_ROOT%\services\compute\%~1" "%STRATA_PROFILE%" 2>>"%QQBOT_ROOT%\logs\strata-profile.log""') do set "STRATA_VER=%%V"
if not defined STRATA_VER exit /b 6
set "STRATA_CLI=%STRATA_BASE%\%STRATA_VER%\bin\strata.cmd"
if not exist "%STRATA_CLI%" exit /b 6
exit /b 0
