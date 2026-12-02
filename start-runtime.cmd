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

echo [%date% %time%] Launching runtime bridge...>>logs\bot.log
node "%~dp0dist\index.js" --codex-telegram-bridge >>logs\bot.log 2>&1
exit /b %errorlevel%

:fail
echo Runtime startup failed.
pause
exit /b 1
