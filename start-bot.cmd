@echo off
setlocal
cd /d "%~dp0"
title tg-codex bridge

if not exist "logs" mkdir "logs"

if not exist ".env" (
  echo .env not found.
  echo Create .env from .env.example and set BOT_TOKEN before starting the bot.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo Installing dependencies...
  call npm install
  if errorlevel 1 goto :fail
)

echo Building project...
call npm run build
if errorlevel 1 goto :fail

echo Starting Telegram bot...
echo [%date% %time%] Launching bridge...>>logs\bot.log
node "%~dp0dist\index.js" --codex-telegram-bridge >>logs\bot.log 2>&1
exit /b %errorlevel%

:fail
echo Startup failed.
pause
exit /b 1
