@echo off
setlocal
pushd "%~dp0" || exit /b 1
python -X utf8 scripts\episode_library.py --manage
if errorlevel 1 pause
popd
