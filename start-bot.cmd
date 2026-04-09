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

:run
echo [%date% %time%] Launching bridge...>>logs\bot.log
node dist\index.js >>logs\bot.log 2>&1
set "EXIT_CODE=%errorlevel%"

if "%EXIT_CODE%"=="0" exit /b 0

echo.
echo Bridge exited with code %EXIT_CODE%.
echo Restarting in 3 seconds... Press Ctrl+C to stop.
timeout /t 3 /nobreak >nul
goto run

:fail
echo Startup failed.
pause
exit /b 1
