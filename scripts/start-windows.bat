@echo off
setlocal

cd /d "%~dp0.."

if not exist "dist\server\index.js" (
  echo [Messenger Anti-Unsend] Building production bundle...
  call npm run build
  if errorlevel 1 (
    echo [Messenger Anti-Unsend] Build failed with exit code %errorlevel%.
    exit /b %errorlevel%
  )
)

node dist/server/index.js %*
endlocal
