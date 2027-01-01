@echo off
chcp 65001 >nul
cd /d "%~dp0"
if "%~1"=="" (
  node "collector\daemon.cjs" start --open
  if errorlevel 1 pause
) else (
  node "collector\daemon.cjs" %*
)
