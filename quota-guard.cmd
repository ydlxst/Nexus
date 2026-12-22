@echo off
setlocal
set "NODE=%~dp0runtime\node.exe"
if not exist "%NODE%" set "NODE=node"
if "%~1"=="" (
  "%NODE%" "%~dp0bridge\src\quota-guard.js" toggle
  echo.
  pause
  exit /b %errorlevel%
)
"%NODE%" "%~dp0bridge\src\quota-guard.js" %*
exit /b %errorlevel%
