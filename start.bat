@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
title WhatsApp LM Studio Auto-Reply Bot

cd /d "%~dp0"

echo ========================================================
echo   WhatsApp LM Studio Auto-Reply Bot
echo ========================================================
echo.

where node >nul 2>&1
if %errorlevel% neq 0 (
    echo [ERROR] Node.js is not installed on this PC.
    echo.
    echo Please download and install Node.js 20 LTS or newer from:
    echo   https://nodejs.org/
    echo.
    echo After installing Node.js, close this window and double-click start.bat again.
    echo.
    pause
    exit /b 1
)

for /f "tokens=1 delims=." %%v in ('node -v') do set "NODE_MAJOR=%%v"
set "NODE_MAJOR=%NODE_MAJOR:v=%"
if %NODE_MAJOR% LSS 20 (
    echo [ERROR] Node.js v20 or newer is required. Current version:
    node -v
    echo Download the latest LTS from: https://nodejs.org/
    echo.
    pause
    exit /b 1
)

if not exist "node_modules\qrcode" (
    echo [SETUP] Installing / updating packages...
    echo [SETUP] This may take 1-3 minutes depending on your internet speed.
    echo.
    call npm install
    if %errorlevel% neq 0 (
        echo.
        echo [ERROR] npm install failed. Check your internet connection and try again.
        echo.
        pause
        exit /b 1
    )
    echo.
    echo [SETUP] Installation complete!
    echo.
)

echo [INFO] Starting bot and local web dashboard... (Press Ctrl+C to stop)
echo [INFO] The dashboard will open automatically in your browser.
echo.
node src/index.js
set "EXIT_CODE=%errorlevel%"

if %EXIT_CODE% neq 0 (
    echo.
    echo [ERROR] Bot exited with error code %EXIT_CODE%.
    echo Check data\logs\ for detailed error logs.
    echo.
    pause
) else (
    echo.
    echo [INFO] Bot stopped cleanly.
    pause
)

exit /b %EXIT_CODE%
