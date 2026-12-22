@echo off
pwsh.exe -NoProfile -ExecutionPolicy Bypass -File "C:\Nexus\scripts\start.ps1" -Root "C:\Nexus"
start "" "%~dp0gui\bridge-tray.exe" --tray-only
pause
