@echo off
chcp 65001 >nul
cd /d "%~dp0"
node "collector\daemon.cjs" stop
if "%~1"=="" timeout /t 3 >nul
