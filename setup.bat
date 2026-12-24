@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
where py >nul 2>nul
if errorlevel 1 (
  echo Python 3.14 is required to run the on-demand installer. Install it from https://www.python.org/downloads/ and run setup.bat again.
  pause
  exit /b 1
)
py -3.14 -X utf8 sidecar\bootstrap.py %*
if errorlevel 1 (
  echo.
  echo Setup did not finish. Run setup.bat again to resume; already downloaded files are reused.
  pause
  exit /b 1
)
echo.
echo dsh-free-tts runtime and model are ready.
pause
