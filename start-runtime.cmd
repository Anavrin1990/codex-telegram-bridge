@echo off
setlocal
cd /d "%~dp0"
title Codex Telegram Bridge

if not exist ".env" (
  echo .env not found.
  echo Copy .env.example to .env and fill in your own values first.
  pause
  exit /b 1
)

if not exist "dist\index.js" (
  echo dist\index.js not found.
  echo This runtime package is incomplete. Download the full release or run start-bot.cmd from the source checkout.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo Installing runtime dependencies...
  call npm install --omit=dev
  if errorlevel 1 goto :fail
)

if not exist "logs" mkdir "logs"

:run
echo [%date% %time%] Launching runtime bridge...>>logs\bot.log
node dist\index.js >>logs\bot.log 2>&1
set "EXIT_CODE=%errorlevel%"

if "%EXIT_CODE%"=="0" exit /b 0

echo.
echo Bridge exited with code %EXIT_CODE%.
echo Restarting in 3 seconds... Press Ctrl+C to stop.
timeout /t 3 /nobreak >nul
goto run

:fail
echo Runtime startup failed.
pause
exit /b 1
