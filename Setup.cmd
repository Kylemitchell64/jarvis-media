@echo off
rem Jarvis Media setup: double-click this file. It installs what is missing,
rem sets everything up, and opens a page with the link for your phone and TV.
rem To restore a PC, put your jarvis-config.json next to this file first
rem (or keep it in Videos\JARVIS-MEDIA) and it is used automatically.
title Jarvis Media setup
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install.ps1" %*
set "code=%errorlevel%"
echo.
pause
exit /b %code%
