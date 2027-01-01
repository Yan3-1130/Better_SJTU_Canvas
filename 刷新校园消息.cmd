@echo off
chcp 65001 >nul
cd /d "%~dp0"
node "collector\refresh.cjs" %*
if "%~1"=="" if errorlevel 1 pause
