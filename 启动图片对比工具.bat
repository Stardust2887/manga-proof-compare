@echo off
setlocal
cd /d "%~dp0"

where pythonw.exe >nul 2>nul
if not errorlevel 1 (
  start "" pythonw.exe "%~dp0image_compare.py"
  exit /b 0
)

where python.exe >nul 2>nul
if errorlevel 1 (
  echo Python 3 was not found. Please install Python 3.10 or newer and try again.
  pause
  exit /b 1
)

start "" python.exe "%~dp0image_compare.py"
exit /b 0
