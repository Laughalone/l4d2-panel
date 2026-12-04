@echo off
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo Node.js was not found. Install Node.js 24 and reopen the terminal.
  pause
  exit /b 1
)
set PANEL_WINDOW=visible
node src\index.js
set code=%errorlevel%
if not "%code%"=="0" (
  echo.
  echo The panel stopped with exit code %code%.
  pause
)
