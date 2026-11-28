@echo off
rem Double-click: starts the media helper and opens the mixer at http://127.0.0.1:8173/
cd /d "%~dp0"
py tools\serve.py %*
if errorlevel 9009 python tools\serve.py %*
pause
